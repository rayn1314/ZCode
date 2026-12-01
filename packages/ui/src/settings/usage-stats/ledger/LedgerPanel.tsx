import { useEffect, useMemo, useRef, useState } from "react";
import type { IServiceAccessor } from "@zcode/services";
import { Button } from "@/components/ui/button.js";
import { Spinner } from "@/components/ui/spinner.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSourceServerDisplayNames } from "@/hooks/useSourceServerDisplayNames.js";
import {
  useRemoteDevicePresentationInputs,
  useRemoteDevicePresentationInputsReady,
} from "@/hooks/useSourceServerStatuses.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { UsageEmptyState } from "@/settings/usage-stats/usageStatsUiParts.js";
import {
  ensureSourceSettingsServices,
  getSourceSettingsServices,
  useSourceSettingsServices,
} from "@/store/sourceSettingsServiceStore.js";
import { logger } from "@/logger.js";
import { loadLedgerPrefs, saveLedgerPrefs, type LedgerPrefs } from "./ledgerPrefs.js";
import {
  buildLedgerTargets,
  findLedgerTarget,
  resolveSelectableTargetKey,
  type LedgerTarget,
} from "./ledgerDeviceTargets.js";
import {
  loadLedgerDevicePrefs,
  saveLedgerLastTargetKey,
  type LedgerDevicePrefs,
} from "./ledgerDevicePrefs.js";
import { LedgerTargetView } from "./LedgerTargetView.js";

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message || error.name || String(error) : String(error);
}

type RemoteConnectionPhase = "connecting" | "ready" | "failed" | "unsupported";

interface RemoteAttachState {
  sourceServerId: string;
  phase: "connecting" | "failed";
  error?: string;
}

/**
 * 用量账本默认页：只负责「查看哪台设备 + 解析该设备的账本服务」，数据流程在 LedgerTargetView。
 *
 * 所有远端读取都走该设备的 source-settings attachment；本机走 base host。
 * 组件按目标 key 重挂载内层视图，切换设备时不会带着上一台设备的 snapshot 或错误。
 */
export function LedgerPanel() {
  const { intl } = useZCodeIntl();
  const [prefs, setPrefs] = useState<LedgerPrefs>(loadLedgerPrefs);
  // 设备偏好只在挂载时读一次；来源选择的读写由内层按目标 key 负责。
  const [devicePrefs, setDevicePrefs] = useState<LedgerDevicePrefs>(loadLedgerDevicePrefs);
  const [explicitTargetKey, setExplicitTargetKey] = useState<string | null>(null);
  // 设备列表首次就绪后才确定初始目标，避免列表未到时把上次的远端错误地回落成本机。
  const selectionInitializedRef = useRef(false);

  const baseServices = useBaseWorkspaceServices();
  const localUsageLedgerService = baseServices.usageLedgerService;
  const requestAttachment = useOptionalPlatform()?.requestSourceSettingsAttachment;
  const inputs = useRemoteDevicePresentationInputs();
  const inputsReady = useRemoteDevicePresentationInputsReady();
  const displayNames = useSourceServerDisplayNames();

  const canAttachRemote = Boolean(requestAttachment);
  const targets = useMemo(
    () =>
      buildLedgerTargets({
        inputs,
        displayNames,
        canAttachRemote,
        localLabel: intl.formatMessage({ id: "settings.usage.ledger.device.local" }),
      }),
    [inputs, displayNames, canAttachRemote, intl],
  );

  // 没有显式选择时跟随上次记录；记录指向离线的远端会自然回落本机。
  const selectedKey = resolveSelectableTargetKey(
    explicitTargetKey ?? devicePrefs.lastTargetKey,
    targets,
  );
  const selected = findLedgerTarget(targets, selectedKey) ?? targets[0];
  const selectedRemoteId = selected.kind === "remote" ? selected.sourceServerId : undefined;
  const remoteAccessor = useSourceSettingsServices(selectedRemoteId);

  const [attach, setAttach] = useState<RemoteAttachState | null>(null);
  const [attachAttempt, setAttachAttempt] = useState(0);

  // 恢复上次查看的设备：设备列表就绪后只决定一次；离线远端回落到本机后不再自动跳回。
  useEffect(() => {
    if (selectionInitializedRef.current || !inputsReady) return;
    selectionInitializedRef.current = true;
    if (explicitTargetKey !== null) return;
    setExplicitTargetKey(resolveSelectableTargetKey(devicePrefs.lastTargetKey, targets));
  }, [inputsReady, explicitTargetKey, devicePrefs.lastTargetKey, targets]);

  useEffect(() => {
    if (explicitTargetKey === null || explicitTargetKey === selectedKey) return;
    // 选中的远端离线或被移除：页面已经回到本机，锁定这个结果，避免设备恢复在线时擅自跳走。
    setExplicitTargetKey(selectedKey);
  }, [explicitTargetKey, selectedKey]);

  // 远端首次进入才申请 attachment；注册事件由 store 的订阅送达（macrotask），不做轮询。
  useEffect(() => {
    if (!selectedRemoteId || remoteAccessor || !requestAttachment) {
      return;
    }
    let alive = true;
    setAttach({ sourceServerId: selectedRemoteId, phase: "connecting" });
    void ensureSourceSettingsServices(selectedRemoteId, requestAttachment).catch(
      (error: unknown) => {
        if (!alive) return;
        const message = getErrorMessage(error);
        logger.warn("[ledger] 申请设备账本连接失败", {
          sourceServerId: selectedRemoteId,
          error: message,
        });
        setAttach({ sourceServerId: selectedRemoteId, phase: "failed", error: message });
      },
    );
    return () => {
      alive = false;
    };
  }, [selectedRemoteId, remoteAccessor, requestAttachment, attachAttempt]);

  const remoteService = remoteAccessor?.usageLedgerService;
  const remotePhase: RemoteConnectionPhase | null = selectedRemoteId
    ? remoteAccessor
      ? remoteService
        ? "ready"
        : "unsupported"
      : attach && attach.sourceServerId === selectedRemoteId
        ? attach.phase
        : "connecting"
    : null;
  const remoteError =
    attach && attach.sourceServerId === selectedRemoteId ? (attach.error ?? null) : null;

  const update = (patch: Partial<LedgerPrefs>) => {
    setPrefs((current) => ({ ...current, ...patch }));
    saveLedgerPrefs(patch);
  };

  const selectTarget = (key: string) => {
    setExplicitTargetKey(key);
    setDevicePrefs((current) => ({ ...current, lastTargetKey: key }));
    saveLedgerLastTargetKey(key);
  };

  const retryRemoteAttachment = () => {
    setAttach(null);
    setAttachAttempt((attempt) => attempt + 1);
  };

  const localTarget = targets[0];
  const remoteTargets = targets.filter((target) => target.kind === "remote");
  const showRemoteLoading = canAttachRemote && !inputsReady;
  // 只有本机且设备列表已就绪时不渲染单选项下拉，避免纯本机用户多一层无意义控件。
  const showDeviceRow = remoteTargets.length > 0 || showRemoteLoading;

  // 已选设备的服务身份防护：attachment 换代后旧请求结果不能写进新页面。
  const isCurrentRemote = (accessor: IServiceAccessor | undefined) => () =>
    Boolean(selectedRemoteId) && getSourceSettingsServices(selectedRemoteId) === accessor;

  const deviceStatusText = (target: LedgerTarget): string => {
    if (target.kind === "local") {
      return intl.formatMessage({ id: "settings.usage.ledger.device.online" });
    }
    if (target.disabled) {
      return intl.formatMessage({ id: "settings.usage.ledger.device.offline" });
    }
    if (target.sourceServerId === selectedRemoteId) {
      if (remotePhase === "failed") {
        return intl.formatMessage({ id: "settings.usage.ledger.device.failed" });
      }
      if (remotePhase === "unsupported") {
        return intl.formatMessage({ id: "settings.usage.ledger.device.statusUnsupported" });
      }
    }
    return intl.formatMessage({ id: "settings.usage.ledger.device.online" });
  };

  const renderTargetStatus = () => {
    if (remotePhase === "failed") {
      return (
        <div className="rounded-xl border border-dashed border-border px-4 py-10 text-center">
          <div className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "settings.usage.ledger.device.loadFailed" })}
          </div>
          <div
            className="mt-2 break-words text-ui-sm text-foreground-subtle"
            title={remoteError ?? undefined}
          >
            {intl.formatMessage({ id: "settings.usage.ledger.device.loadFailedDescription" })}
          </div>
          <Button type="button" size="sm" className="mt-4" onClick={retryRemoteAttachment}>
            {intl.formatMessage({ id: "common.retry" })}
          </Button>
        </div>
      );
    }
    if (remotePhase === "unsupported") {
      return (
        <UsageEmptyState
          title={intl.formatMessage({ id: "settings.usage.ledger.device.unsupported" })}
          description={intl.formatMessage({
            id: "settings.usage.ledger.device.unsupportedDescription",
          })}
        />
      );
    }
    return (
      <UsageEmptyState
        title={intl.formatMessage({ id: "settings.usage.ledger.device.connecting" })}
        description={intl.formatMessage({
          id: "settings.usage.ledger.device.connectingDescription",
        })}
      />
    );
  };

  return (
    <div className="space-y-5">
      {showDeviceRow ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "settings.usage.ledger.device.title" })}
            </span>
            <Select value={selected.key} onValueChange={selectTarget}>
              <SelectTrigger size="sm" className="h-8 max-w-64 min-w-32">
                <SelectValue>
                  <span className="truncate">
                    {selected.label}
                    {selected.kind === "remote" ? (
                      <span className="ml-1.5 text-foreground-subtle">
                        · {deviceStatusText(selected)}
                      </span>
                    ) : null}
                  </span>
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={localTarget.key}>{localTarget.label}</SelectItem>
                {remoteTargets.map((target) => (
                  <SelectItem key={target.key} value={target.key} disabled={target.disabled}>
                    <span className="truncate">{target.label}</span>
                    <span className="ml-2 text-ui-sm text-foreground-subtle">
                      {deviceStatusText(target)}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {showRemoteLoading ? (
              <span
                role="status"
                className="flex items-center gap-1.5 text-ui-sm text-foreground-subtle"
              >
                <Spinner className="size-3.5" />
                {intl.formatMessage({ id: "settings.usage.ledger.device.loadingDevices" })}
              </span>
            ) : null}
          </div>
          {selected.kind === "remote" ? (
            <span
              className="rounded-full bg-surface px-2 py-0.5 text-ui-sm text-foreground-subtle"
              title={intl.formatMessage({ id: "settings.usage.ledger.device.readOnlyHint" })}
            >
              {intl.formatMessage({ id: "settings.usage.ledger.device.readOnly" })}
            </span>
          ) : null}
        </div>
      ) : null}

      {selected.kind === "local" ? (
        <LedgerTargetView
          key={localTarget.key}
          targetKey={localTarget.key}
          isRemote={false}
          usageLedgerService={localUsageLedgerService}
          prefs={prefs}
          onPrefs={update}
        />
      ) : remotePhase === "ready" ? (
        <LedgerTargetView
          key={selected.key}
          targetKey={selected.key}
          isRemote
          usageLedgerService={remoteService}
          isCurrent={isCurrentRemote(remoteAccessor)}
          prefs={prefs}
          onPrefs={update}
        />
      ) : (
        renderTargetStatus()
      )}
    </div>
  );
}
