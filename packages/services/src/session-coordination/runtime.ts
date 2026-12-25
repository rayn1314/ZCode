import { randomUUID } from "node:crypto";
import os from "node:os";
import type { SessionSummary } from "@zcode/shared/zcode-protocol-v4";
import { extractCoordinationSignalsFromEvents } from "#src/session-coordination/runtime-signals.js";
import type { ZCodeAgentWorkspaceTarget } from "#src/zcode-agent/zcodeAgent.js";
import {
  classifyCoordination,
  type CoordinationClassifierInput,
  type CoordinationDecision,
  type CoordinationModelRetrySignal,
  type CoordinationStreamRecoveryBlockedSignal,
  type CoordinationSummarySnapshot,
} from "#src/session-coordination/classifier.js";
import type { CoordinationDeliveryEngine } from "#src/session-coordination/delivery.js";
import type { HumanEscalationNotifier } from "#src/session-coordination/escalation.js";
import type {
  CoordinationGroupRow,
  CoordinationMemberRow,
  CoordinationRepo,
} from "#src/session-coordination/repo.js";
import type {
  CoordinationWatcher,
  CoordinationWatcherSummaryChange,
} from "#src/session-coordination/watcher.js";

export { extractCoordinationSignalsFromEvents };

/** 组长终态回调的最小结构形状，避免运行时跨模块直连 zcodeTaskService。 */
export interface CoordinationLeaderTerminalOutcome {
  taskId: string;
  inputId?: string;
  outcome: "succeeded" | "failed" | "stopped";
  error?: string;
}

const LEASE_TTL_MS = 60_000;
const LEASE_RENEW_MS = 15_000;
const DELIVERY_TICK_MS = 5_000;

export interface SessionCoordinationRuntimeLogger {
  debug?(message: string, data?: unknown): void;
  info?(message: string, data?: unknown): void;
  warn?(message: string, data?: unknown): void;
}

export interface SessionCoordinationRuntimeOptions {
  repo: CoordinationRepo;
  watcher: CoordinationWatcher;
  delivery: CoordinationDeliveryEngine;
  human: HumanEscalationNotifier;
  coordinationEnabled: () => boolean;
  setTaskUnread?: (input: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    unread: boolean;
  }) => Promise<void> | void;
  onDynamicTaskTerminalOutcome?: (
    taskId: string,
  ) =>
    | ((listener: (outcome: CoordinationLeaderTerminalOutcome) => void) => { dispose(): void })
    | undefined;
  ownerToken?: string;
  logger?: SessionCoordinationRuntimeLogger;
  now?: () => number;
  leaseTtlMs?: number;
  leaseRenewMs?: number;
  deliveryTickMs?: number;
  /** 测试可关闭自动定时器，只手动调用 tickOnce/renewOnce。 */
  autoTimers?: boolean;
}

interface PendingWaitState {
  permissionSince: number | null;
  userInputSince: number | null;
  reason: string | null;
}

export interface SessionCoordinationRuntime {
  start(): void;
  dispose(): Promise<void>;
  tickOnce(): Promise<void>;
  renewOnce(): Promise<void>;
  /** 供测试直接驱动一次摘要变更。 */
  handleSummaryChange(
    target: ZCodeAgentWorkspaceTarget,
    changes: CoordinationWatcherSummaryChange[],
  ): Promise<void>;
  handleRuntimeExited(input: {
    workspaceKey: string;
    target: ZCodeAgentWorkspaceTarget;
    exitCode: number | null;
    signal: string | null;
    recentCountIn10m: number;
  }): Promise<void>;
}

function summaryToSnapshot(summary: SessionSummary): CoordinationSummarySnapshot {
  return {
    sessionId: summary.sessionId,
    phase: summary.phase,
    ...(summary.lastOutcome ? { lastOutcome: summary.lastOutcome } : {}),
    lastActivityAt: summary.lastActivityAt,
    ...(summary.lastAssistantPreview ? { lastAssistantPreview: summary.lastAssistantPreview } : {}),
    ...(summary.pendingInteractionSummary
      ? {
          pendingInteractionSummary: {
            permissionCount: summary.pendingInteractionSummary.permissionCount,
            userInputCount: summary.pendingInteractionSummary.userInputCount,
          },
        }
      : {}),
  };
}

export function createSessionCoordinationRuntime(
  options: SessionCoordinationRuntimeOptions,
): SessionCoordinationRuntime {
  const now = options.now ?? (() => Date.now());
  const ownerToken = options.ownerToken ?? `${os.hostname()}:${process.pid}:${randomUUID()}`;
  const leaseTtlMs = options.leaseTtlMs ?? LEASE_TTL_MS;
  const logger = options.logger;
  const ownedGroups = new Set<string>();
  const pendingWait = new Map<string, PendingWaitState>();
  const retryByMember = new Map<string, CoordinationModelRetrySignal>();
  const memberByGroup = new Map<string, Map<string, CoordinationMemberRow>>();
  const leaderSubscriptions = new Map<string, { dispose(): void }>();
  let deliveryTimer: ReturnType<typeof setInterval> | null = null;
  let renewTimer: ReturnType<typeof setInterval> | null = null;
  let started = false;
  let disposed = false;

  function memberKey(groupId: string, sessionId: string): string {
    return `${groupId}\u0000${sessionId}`;
  }

  async function getMemberCached(
    group: CoordinationGroupRow,
    sessionId: string,
  ): Promise<CoordinationMemberRow | null> {
    let cache = memberByGroup.get(group.groupId);
    if (!cache) {
      const members = await options.repo.listMembers(group.groupId);
      cache = new Map(members.map((member) => [member.sessionId, member]));
      memberByGroup.set(group.groupId, cache);
    }
    if (cache.has(sessionId)) return cache.get(sessionId) ?? null;
    const fresh = await options.repo.getMember(group.groupId, sessionId);
    if (fresh) cache.set(sessionId, fresh);
    return fresh;
  }

  async function refreshMemberCache(group: CoordinationGroupRow): Promise<void> {
    const members = await options.repo.listMembers(group.groupId);
    memberByGroup.set(group.groupId, new Map(members.map((member) => [member.sessionId, member])));
    for (const member of members) {
      const key = memberKey(group.groupId, member.sessionId);
      if (retryByMember.has(key)) {
        const current = retryByMember.get(key)!;
        retryByMember.set(key, {
          ...current,
          provider: current.provider,
          model: current.model,
        });
      }
    }
  }

  async function applyDecisions(
    group: CoordinationGroupRow,
    decisions: CoordinationDecision[],
  ): Promise<void> {
    if (decisions.length === 0) return;
    if (!(await options.repo.isGroupLeaseHeld(group.groupId, ownerToken, leaseTtlMs, now())))
      return;
    const at = now();
    let criticalCreated = false;
    for (const decision of decisions) {
      switch (decision.type) {
        case "inbox":
          await options.repo.insertInboxCard(group.groupId, {
            kind: decision.kind,
            severity: decision.severity,
            fingerprint: decision.fingerprint,
            sessionId: decision.sessionId ?? null,
            title: decision.title,
            body: decision.body,
            now: at,
          });
          break;
        case "leader_request": {
          const result = await options.repo.insertLeaderRequest(
            group.groupId,
            {
              kind: decision.kind,
              category: decision.category,
              severity: decision.severity,
              fingerprint: decision.fingerprint,
              sessionId: decision.sessionId ?? null,
              title: decision.title,
              payload: decision.payload,
              now: at,
            },
            group.policy,
          );
          if (result.status !== "downgraded_to_inbox" && result.row.severity === "critical") {
            criticalCreated = true;
          }
          break;
        }
        case "human_request":
          await options.human.createRequest(group, {
            kind: decision.kind,
            category: decision.kind,
            severity: decision.severity,
            dedupeOpenKey: decision.dedupeOpenKey,
            fingerprint: decision.fingerprint,
            sessionId: decision.sessionId ?? null,
            title: decision.title,
            payload: decision.payload,
          });
          break;
        case "auto_close_human":
          await options.human.autoCloseWait(group.groupId, decision.kind, decision.sessionId);
          break;
      }
    }
    if (criticalCreated) {
      const criticalBacklog = await options.repo.countOpenCriticalLeaderRequests(group.groupId);
      if (criticalBacklog > group.policy.maxCriticalBacklogForHuman) {
        await options.human.createRequest(group, {
          kind: "leader_backlog",
          category: "leader_backlog",
          severity: "critical",
          dedupeOpenKey: `backlog:${group.groupId}:critical`,
          fingerprint: null,
          sessionId: group.leaderSessionId,
          title: `组长未闭合 critical 处置积压超过 ${group.policy.maxCriticalBacklogForHuman} 条`,
          payload: {
            criticalBacklog,
            threshold: group.policy.maxCriticalBacklogForHuman,
            note: "组长可能处理不过来，请人类检查组长会话或减负。",
          },
        });
      }
    }
  }

  function updatePendingWait(
    groupId: string,
    sessionId: string,
    current: CoordinationSummarySnapshot | null | undefined,
    pendingReason: string | null,
    baseline: boolean,
  ): PendingWaitState {
    const key = memberKey(groupId, sessionId);
    const existing = pendingWait.get(key) ?? {
      permissionSince: null,
      userInputSince: null,
      reason: null,
    };
    const permissionCount = current?.pendingInteractionSummary?.permissionCount ?? 0;
    const userInputCount = current?.pendingInteractionSummary?.userInputCount ?? 0;
    const at = now();
    if (permissionCount > 0 && (existing.permissionSince === null || baseline)) {
      existing.permissionSince = existing.permissionSince ?? at;
    }
    if (userInputCount > 0 && (existing.userInputSince === null || baseline)) {
      existing.userInputSince = existing.userInputSince ?? at;
    }
    existing.reason = pendingReason;
    pendingWait.set(key, existing);
    return existing;
  }

  function clearWaitIfResolved(groupId: string, sessionId: string, decisionApplied: boolean): void {
    const key = memberKey(groupId, sessionId);
    const state = pendingWait.get(key);
    if (!state) return;
    if (decisionApplied) {
      // 保留 permissionSince/userInputSince 直到下一轮分类看到 0 后触发 auto_close；
      // classifer 根据 current count 为 0 且 since 非空产出 auto_close。
    }
  }

  async function handleSummaryChange(
    _target: ZCodeAgentWorkspaceTarget,
    changes: CoordinationWatcherSummaryChange[],
  ): Promise<void> {
    if (disposed) return;
    const groups = await options.repo.listEnabledGroups();
    for (const change of changes) {
      for (const group of groups) {
        const member = await getMemberCached(group, change.sessionId);
        if (!member || !member.enabled) continue;
        const current = change.summary ? summaryToSnapshot(change.summary) : null;
        const previous = change.baseline
          ? current
          : change.previous
            ? summaryToSnapshot(change.previous)
            : null;
        const pendingParsed = parsePendingReason(member.lastPendingSummaryJson);
        const wait = updatePendingWait(
          group.groupId,
          member.sessionId,
          current,
          pendingParsed,
          change.baseline,
        );
        // 无论租约归属，观察缓存都更新；后台写业务行仍由 applyDecisions 再查一次租约。
        await options.repo.updateMemberObservation(
          group.groupId,
          member.sessionId,
          {
            phase: current?.phase ?? null,
            outcome: current?.lastOutcome ?? null,
            pendingSummaryJson: current?.pendingInteractionSummary
              ? JSON.stringify({
                  ...current.pendingInteractionSummary,
                  ...(pendingParsed ? { reason: pendingParsed } : {}),
                })
              : null,
            lastSeenAt: now(),
          },
          now(),
        );
        member.lastPhase = current?.phase ?? null;
        member.lastOutcome = current?.lastOutcome ?? null;
        member.lastPendingSummaryJson = current?.pendingInteractionSummary
          ? JSON.stringify(current.pendingInteractionSummary)
          : null;
        if (change.baseline) continue;

        let blocked: CoordinationStreamRecoveryBlockedSignal | undefined;
        let lastSeq: number | undefined;
        if (current && (current.phase === "error" || current.lastOutcome === "error")) {
          try {
            const events = await options.watcher.readSessionEvents(
              {
                workspacePath: group.workspacePath,
                ...(group.workspaceIdentity ? { workspaceIdentity: group.workspaceIdentity } : {}),
              },
              member.sessionId,
              member.lastEventSequence,
            );
            const extracted = extractCoordinationSignalsFromEvents(events);
            blocked = extracted.streamRecoveryBlocked;
            lastSeq = extracted.lastSeq;
          } catch (error) {
            logger?.debug?.("统筹：读取组成员事件失败（沿用摘要分类）", error);
          }
        }
        const retryState = retryByMember.get(memberKey(group.groupId, member.sessionId));
        const classifierInput: CoordinationClassifierInput = {
          groupId: group.groupId,
          now: now(),
          member: { sessionId: member.sessionId, notifyOnComplete: member.notifyOnComplete },
          previous,
          current,
          pendingWait: {
            permissionSince: wait.permissionSince,
            userInputSince: wait.userInputSince,
            reason: wait.reason,
          },
          ...(blocked ? { streamRecoveryBlocked: blocked } : {}),
          ...(retryState ? { modelRetry: retryState } : {}),
          policy: {
            permissionWaitMs: group.policy.permissionWaitMs,
            userInputWaitMs: group.policy.userInputWaitMs,
            modelRetryStallMs: group.policy.modelRetryStallMs,
          },
        };
        const decisions = classifyCoordination(classifierInput);
        await applyDecisions(group, decisions);
        if (retryState?.recovered) {
          retryByMember.delete(memberKey(group.groupId, member.sessionId));
        }
        if (lastSeq !== undefined) {
          await options.repo.updateMemberObservation(
            group.groupId,
            member.sessionId,
            { lastEventSequence: lastSeq },
            now(),
          );
          member.lastEventSequence = lastSeq;
        }
        const permissionCount = current?.pendingInteractionSummary?.permissionCount ?? 0;
        const userInputCount = current?.pendingInteractionSummary?.userInputCount ?? 0;
        if (permissionCount === 0) wait.permissionSince = null;
        if (userInputCount === 0) wait.userInputSince = null;
        clearWaitIfResolved(group.groupId, member.sessionId, decisions.length > 0);
      }
    }
  }

  function parsePendingReason(raw: string | null): string | null {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      return typeof parsed.reason === "string" ? parsed.reason : null;
    } catch {
      return null;
    }
  }

  async function pollMemberEvents(
    group: CoordinationGroupRow,
    member: CoordinationMemberRow,
  ): Promise<void> {
    if (!member.enabled) return;
    if (
      member.lastPhase !== "running" &&
      member.lastPhase !== "prewarming" &&
      member.lastPhase !== "draft"
    )
      return;
    try {
      const events = await options.watcher.readSessionEvents(
        {
          workspacePath: group.workspacePath,
          ...(group.workspaceIdentity ? { workspaceIdentity: group.workspaceIdentity } : {}),
        },
        member.sessionId,
        member.lastEventSequence,
      );
      if (events.length === 0) return;
      const key = memberKey(group.groupId, member.sessionId);
      const before = retryByMember.get(key);
      const extracted = extractCoordinationSignalsFromEvents(events, before);
      const retry = extracted.modelRetry;
      if (retry) retryByMember.set(key, retry);
      else if (before?.active) retryByMember.set(key, { ...before, active: false });
      if (extracted.lastSeq !== undefined) {
        await options.repo.updateMemberObservation(
          group.groupId,
          member.sessionId,
          { lastEventSequence: extracted.lastSeq },
          now(),
        );
        member.lastEventSequence = extracted.lastSeq;
      }
      if (!retry && !extracted.streamRecoveryBlocked && !extracted.turnError) return;
      const summary =
        options.watcher.getSummary(
          {
            workspacePath: group.workspacePath,
            ...(group.workspaceIdentity ? { workspaceIdentity: group.workspaceIdentity } : {}),
          },
          member.sessionId,
        ) ?? null;
      const snapshot = summary
        ? summaryToSnapshot(summary)
        : {
            sessionId: member.sessionId,
            ...(member.lastPhase ? { phase: member.lastPhase } : {}),
            ...(member.lastOutcome ? { lastOutcome: member.lastOutcome } : {}),
          };
      const wait = pendingWait.get(key) ?? {
        permissionSince: null,
        userInputSince: null,
        reason: null,
      };
      const decisions = classifyCoordination({
        groupId: group.groupId,
        now: now(),
        member: { sessionId: member.sessionId, notifyOnComplete: member.notifyOnComplete },
        previous: snapshot,
        current: snapshot,
        pendingWait: wait,
        ...(retry ? { modelRetry: retry } : {}),
        ...(extracted.streamRecoveryBlocked
          ? { streamRecoveryBlocked: extracted.streamRecoveryBlocked }
          : {}),
        ...(extracted.turnError ? { turnError: extracted.turnError } : {}),
        policy: {
          permissionWaitMs: group.policy.permissionWaitMs,
          userInputWaitMs: group.policy.userInputWaitMs,
          modelRetryStallMs: group.policy.modelRetryStallMs,
        },
      });
      await applyDecisions(group, decisions);
    } catch (error) {
      logger?.debug?.("统筹：轮询成员会话事件失败", error);
    }
  }

  async function syncLeaderTerminalSubscription(group: CoordinationGroupRow): Promise<void> {
    const leader = group.leaderSessionId;
    if (!leader || !options.onDynamicTaskTerminalOutcome) return;
    if (leaderSubscriptions.has(group.groupId)) return;
    const event = options.onDynamicTaskTerminalOutcome(leader);
    if (!event) return;
    const disposable = event((outcome) => {
      if (!outcome.inputId) return;
      void options.delivery
        .noteLeaderTerminalOutcome(leader, outcome.inputId)
        .catch((error) => logger?.debug?.("统筹：回写组长终态观测失败", error));
    });
    leaderSubscriptions.set(group.groupId, disposable);
  }

  async function renewOnce(): Promise<void> {
    if (disposed || !options.coordinationEnabled()) return;
    const at = now();
    for (const groupId of [...ownedGroups]) {
      const held = await options.repo.renewGroupLease(groupId, ownerToken, at);
      if (!held) ownedGroups.delete(groupId);
    }
  }

  async function tickOnce(): Promise<void> {
    if (disposed || !options.coordinationEnabled()) return;
    const at = now();
    const groups = await options.repo.listEnabledGroups();
    for (const group of groups) {
      options.watcher.watchWorkspace({
        workspacePath: group.workspacePath,
        ...(group.workspaceIdentity ? { workspaceIdentity: group.workspaceIdentity } : {}),
      });
      if (!ownedGroups.has(group.groupId)) {
        const acquired = await options.repo.acquireGroupLease(
          group.groupId,
          ownerToken,
          leaseTtlMs,
          at,
        );
        if (acquired) ownedGroups.add(group.groupId);
      }
      if (!ownedGroups.has(group.groupId)) continue;
      await refreshMemberCache(group);
      await syncLeaderTerminalSubscription(group);
      for (const member of memberByGroup.get(group.groupId)?.values() ?? []) {
        await pollMemberEvents(group, member);
        // E2：重试持续的时钟推进不依赖新事件，每 tick 补评一次。
        const retry = retryByMember.get(memberKey(group.groupId, member.sessionId));
        if (retry?.active) {
          const summary = options.watcher.getSummary(
            {
              workspacePath: group.workspacePath,
              ...(group.workspaceIdentity ? { workspaceIdentity: group.workspaceIdentity } : {}),
            },
            member.sessionId,
          );
          const snapshot = summary ? summaryToSnapshot(summary) : null;
          if (snapshot) {
            const decisions = classifyCoordination({
              groupId: group.groupId,
              now: at,
              member: {
                sessionId: member.sessionId,
                notifyOnComplete: member.notifyOnComplete,
              },
              previous: snapshot,
              current: snapshot,
              modelRetry: retry,
              policy: {
                permissionWaitMs: group.policy.permissionWaitMs,
                userInputWaitMs: group.policy.userInputWaitMs,
                modelRetryStallMs: group.policy.modelRetryStallMs,
              },
            });
            await applyDecisions(group, decisions);
          }
        }
      }
      await options.delivery.tickGroup(group, ownerToken);
    }
  }

  async function handleRuntimeExited(input: {
    workspaceKey: string;
    target: ZCodeAgentWorkspaceTarget;
    exitCode: number | null;
    signal: string | null;
    recentCountIn10m: number;
  }): Promise<void> {
    if (disposed || !options.coordinationEnabled()) return;
    const groups = await options.repo.listEnabledGroups();
    for (const group of groups) {
      const key = group.workspaceIdentity?.trim() || group.workspacePath;
      if (key !== input.workspaceKey) continue;
      if (!(await options.repo.isGroupLeaseHeld(group.groupId, ownerToken, leaseTtlMs, now())))
        continue;
      await refreshMemberCache(group);
      const memberCount = memberByGroup.get(group.groupId)?.size ?? 0;
      const decisions = classifyCoordination({
        groupId: group.groupId,
        now: now(),
        member: { sessionId: group.leaderSessionId ?? "workspace", notifyOnComplete: false },
        runtimeExited: {
          workspaceKey: input.workspaceKey,
          exitCode: input.exitCode,
          signal: input.signal,
          recentCountIn10m: input.recentCountIn10m,
          affectedMembers: memberCount,
        },
        policy: {
          permissionWaitMs: group.policy.permissionWaitMs,
          userInputWaitMs: group.policy.userInputWaitMs,
          modelRetryStallMs: group.policy.modelRetryStallMs,
        },
      });
      await applyDecisions(group, decisions);
    }
  }

  return {
    start() {
      if (started || disposed) return;
      started = true;
      if (!options.coordinationEnabled()) return;
      void tickOnce().catch((error) => logger?.warn?.("统筹：首次 tick 失败", error));
      if (options.autoTimers !== false) {
        deliveryTimer = setInterval(() => {
          void tickOnce().catch((error) => logger?.warn?.("统筹：投递 tick 失败", error));
        }, options.deliveryTickMs ?? DELIVERY_TICK_MS);
        deliveryTimer.unref?.();
        renewTimer = setInterval(() => {
          void renewOnce().catch((error) => logger?.warn?.("统筹：租约续租失败", error));
        }, options.leaseRenewMs ?? LEASE_RENEW_MS);
        renewTimer.unref?.();
      }
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      if (deliveryTimer) clearInterval(deliveryTimer);
      if (renewTimer) clearInterval(renewTimer);
      deliveryTimer = null;
      renewTimer = null;
      for (const subscription of leaderSubscriptions.values()) {
        try {
          subscription.dispose();
        } catch {
          // ignore
        }
      }
      leaderSubscriptions.clear();
      for (const groupId of ownedGroups) {
        try {
          await options.repo.releaseGroupLease(groupId, ownerToken);
        } catch (error) {
          logger?.warn?.("统筹：释放组租约失败", error);
        }
      }
      ownedGroups.clear();
      options.watcher.dispose();
      memberByGroup.clear();
    },
    tickOnce,
    renewOnce,
    handleSummaryChange,
    handleRuntimeExited,
  };
}
