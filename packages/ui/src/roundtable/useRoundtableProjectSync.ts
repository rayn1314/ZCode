/**
 * 项目级圆桌同步：能力握手、组列表、逐桌快照轮询与离开工作台后的待办通知。
 * 只在页面可见时按 4s 轮询；断线保留最近快照并标记 disconnected；卸载清理。
 */
import { useEffect, useRef } from "react";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useZCodeStoreWithDefault } from "@/store/StoreProvider.js";
import { logger } from "@/logger.js";
import type {
  CoordinationGroupPublic,
  CoordinationRoundtableSnapshot,
  RoundtableProjectSyncProps,
} from "./contract.js";
import { buildPendingItems, isRoundtableGroupInWorkspace } from "./pure.js";
import {
  ensureRoundtableWorkspace,
  setRoundtableCapability,
  setRoundtableConnectionState,
  setRoundtableGroups,
  setRoundtableLoading,
  setRoundtableSnapshot,
  setRoundtableSnapshotError,
} from "./store.js";

const POLL_INTERVAL_MS = 4_000;

const refreshHandlersByWorkspace = new Map<string, Set<() => void>>();
/** 已通知/已建基线的待办身份；模块级保留，避免切换视图后重复弹窗。 */
const seenNotificationKeysByWorkspace = new Map<string, Set<string>>();

export function requestRoundtableRefresh(workspaceKey: string): void {
  const handlers = refreshHandlersByWorkspace.get(workspaceKey);
  if (!handlers) return;
  for (const handler of handlers) {
    try {
      handler();
    } catch (error) {
      logger.warn("[roundtable] 手动刷新失败", { workspaceKey, error });
    }
  }
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return "unknown";
}

function pendingItemKey(groupId: string, itemId: string): string {
  return `${groupId}:${itemId}`;
}

function describeNotificationType(
  item: ReturnType<typeof buildPendingItems>[number],
  formatMessage: (descriptor: { id: string }) => string,
): string {
  if (item.kind === "humanRequest") {
    return formatMessage({ id: "roundtable.notification.type.humanRequest" });
  }
  return formatMessage({
    id:
      item.interactionKind === "userInput"
        ? "roundtable.notification.type.userInput"
        : "roundtable.notification.type.permission",
  });
}

export function useRoundtableProjectSync(props: RoundtableProjectSyncProps): void {
  const { workspaceKey, workspacePath, workspaceIdentity, services, platform, activeTaskId } =
    props;
  const { intl } = useZCodeIntl();
  const notificationEnabled = useZCodeStoreWithDefault((state) => state.notificationEnabled, true);
  const latestRef = useRef({
    workspacePath,
    workspaceIdentity,
    services,
    platform,
    activeTaskId,
    notificationEnabled,
    formatMessage: intl.formatMessage,
  });
  latestRef.current = {
    workspacePath,
    workspaceIdentity,
    services,
    platform,
    activeTaskId,
    notificationEnabled,
    formatMessage: intl.formatMessage,
  };

  useEffect(() => {
    ensureRoundtableWorkspace(workspaceKey);
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight = false;
    let pendingRefresh = false;
    let baselinePending = !seenNotificationKeysByWorkspace.has(workspaceKey);
    let reconnectBaseline = false;

    const notifyNewItems = (
      groups: CoordinationGroupPublic[],
      freshSnapshots: Record<string, CoordinationRoundtableSnapshot>,
      isBaseline: boolean,
    ) => {
      let seen = seenNotificationKeysByWorkspace.get(workspaceKey);
      if (!seen) {
        seen = new Set<string>();
        seenNotificationKeysByWorkspace.set(workspaceKey, seen);
      }
      const currentKeys: string[] = [];
      const newNotifications: Array<{
        key: string;
        group: CoordinationGroupPublic;
        item: ReturnType<typeof buildPendingItems>[number];
      }> = [];
      for (const group of groups) {
        const snapshot = freshSnapshots[group.groupId];
        if (!snapshot) continue;
        for (const item of buildPendingItems(snapshot)) {
          const key = pendingItemKey(group.groupId, item.id);
          currentKeys.push(key);
          if (!seen.has(key)) {
            newNotifications.push({ key, group, item });
          }
        }
      }
      for (const key of currentKeys) seen.add(key);
      if (isBaseline) return;

      const latest = latestRef.current;
      for (const { group, item } of newNotifications) {
        // 成员会话正打开时，由原会话交互弹窗负责提醒，避免重复弹窗。
        if (item.sessionId && item.sessionId === latest.activeTaskId) continue;
        if (!latest.notificationEnabled || !latest.platform) continue;
        const typeLabel = describeNotificationType(item, latest.formatMessage);
        try {
          latest.platform.showTaskNotification({
            // 与原会话通知共用同一 taskId + requestId 语义，宿主 3 秒去重窗口可挡住重复弹窗。
            taskId: item.sessionId ?? group.leaderSessionId ?? group.groupId,
            status:
              item.kind === "humanRequest"
                ? "feedback_update"
                : item.interactionKind === "userInput"
                  ? "elicitation_request"
                  : "permission_request",
            requestId: item.requestId ?? item.interactionId ?? item.id,
            title: group.title,
            body: latest
              .formatMessage({ id: "roundtable.notification.body" })
              .replace("{type}", typeLabel),
          });
        } catch (error) {
          logger.warn("[roundtable] 发送圆桌待办通知失败", {
            groupId: group.groupId,
            error,
          });
        }
      }
    };

    const poll = async () => {
      if (disposed) return;
      const latest = latestRef.current;
      const service = latest.services?.sessionCoordinationService;
      if (!service) {
        setRoundtableCapability(workspaceKey, {
          state: "unsupported",
          capabilities: null,
          error: null,
        });
        setRoundtableLoading(workspaceKey, false);
        setRoundtableConnectionState(workspaceKey, { disconnected: false, lastError: null });
        return;
      }
      if (typeof service.getCapabilities !== "function") {
        setRoundtableCapability(workspaceKey, {
          state: "unsupported",
          capabilities: null,
          error: null,
        });
        setRoundtableLoading(workspaceKey, false);
        return;
      }

      let capabilityError: string | null = null;
      try {
        const capabilities = await service.getCapabilities({});
        if (disposed) return;
        const state = !capabilities.coordinationEnabled
          ? "disabled"
          : !capabilities.runtimeAvailable
            ? "unavailable"
            : "ready";
        setRoundtableCapability(workspaceKey, { state, capabilities, error: null });
      } catch (error) {
        if (disposed) return;
        capabilityError = errorMessageOf(error);
        setRoundtableCapability(workspaceKey, {
          state: "error",
          capabilities: null,
          error: capabilityError,
        });
      }

      let groups: CoordinationGroupPublic[];
      try {
        const result = await service.listGroups();
        if (disposed) return;
        groups = result.groups.filter((group) =>
          isRoundtableGroupInWorkspace(group, {
            workspaceKey,
            workspacePath: latest.workspacePath,
            workspaceIdentity: latest.workspaceIdentity,
          }),
        );
      } catch (error) {
        if (disposed) return;
        reconnectBaseline = true;
        setRoundtableLoading(workspaceKey, false);
        setRoundtableConnectionState(workspaceKey, {
          disconnected: true,
          lastError: capabilityError ?? errorMessageOf(error),
        });
        return;
      }

      setRoundtableGroups(workspaceKey, groups);
      setRoundtableLoading(workspaceKey, false);
      setRoundtableConnectionState(workspaceKey, {
        disconnected: false,
        lastUpdatedAt: Date.now(),
        lastError: null,
      });

      const freshSnapshots: Record<string, CoordinationRoundtableSnapshot> = {};
      const results = await Promise.all(
        groups.map(async (group) => {
          try {
            const snapshot = await service.getRoundtableSnapshot({ groupId: group.groupId });
            return { groupId: group.groupId, snapshot };
          } catch (error) {
            return { groupId: group.groupId, error };
          }
        }),
      );
      if (disposed) return;
      for (const result of results) {
        if ("snapshot" in result && result.snapshot) {
          freshSnapshots[result.groupId] = result.snapshot;
          setRoundtableSnapshot(workspaceKey, result.groupId, result.snapshot);
        } else if ("error" in result) {
          setRoundtableSnapshotError(workspaceKey, result.groupId, errorMessageOf(result.error));
        }
      }

      const isBaseline = baselinePending || reconnectBaseline;
      notifyNewItems(groups, freshSnapshots, isBaseline);
      baselinePending = false;
      reconnectBaseline = false;
    };

    const runPoll = async () => {
      if (disposed) return;
      if (inFlight) {
        pendingRefresh = true;
        return;
      }
      inFlight = true;
      try {
        await poll();
      } catch (error) {
        logger.warn("[roundtable] 轮询失败", { workspaceKey, error });
        if (!disposed) {
          reconnectBaseline = true;
          setRoundtableLoading(workspaceKey, false);
          setRoundtableConnectionState(workspaceKey, {
            disconnected: true,
            lastError: errorMessageOf(error),
          });
        }
      } finally {
        inFlight = false;
        if (pendingRefresh && !disposed) {
          pendingRefresh = false;
          void runPoll();
        }
      }
    };

    const schedule = () => {
      if (disposed) return;
      timer = setTimeout(() => {
        timer = null;
        if (typeof document !== "undefined" && document.visibilityState !== "visible") {
          schedule();
          return;
        }
        void runPoll().finally(schedule);
      }, POLL_INTERVAL_MS);
    };

    const handleVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        void runPoll();
      }
    };

    const handlers = refreshHandlersByWorkspace.get(workspaceKey) ?? new Set<() => void>();
    const refreshHandler = () => {
      void runPoll();
    };
    handlers.add(refreshHandler);
    refreshHandlersByWorkspace.set(workspaceKey, handlers);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }

    void runPoll().finally(schedule);

    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      const currentHandlers = refreshHandlersByWorkspace.get(workspaceKey);
      currentHandlers?.delete(refreshHandler);
      if (currentHandlers && currentHandlers.size === 0) {
        refreshHandlersByWorkspace.delete(workspaceKey);
      }
    };
  }, [intl, platform, services, workspaceKey]);
}
