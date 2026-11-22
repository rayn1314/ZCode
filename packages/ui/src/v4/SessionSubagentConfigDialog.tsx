// 单会话「子智能体配置」弹窗。
//
// 入口：任务右键菜单 → 「子智能体配置」。写入目标与会话本身同环境（本地任务走 base host，
// 远端任务走该 workspace 的连接），owner 是 CLI runtime 的会话配置；UI 只发 v4 命令、
// 只读投影，不缓存第二份状态（spec: packages/shared/spec/session-subagent-model-overrides.md）。
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ZCODE_AGENT_PROVIDER, type AgentSummary, type ModelSelection } from "@zcode/shared";
import type { CommandPayloadMap } from "@zcode/shared/zcode-protocol-v4";
import { TID_SUBAGENT_ROW, testId } from "@zcode/shared/test-ids";
import type { IServiceAccessor } from "@zcode/services";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Button } from "@/components/ui/button.js";
import { WorkflowAgentFace } from "@/components/workflow-timeline/WorkflowAgentFace.js";
import { SUBAGENT_WORKFLOW_COLOR } from "@/lib/subagentColors.js";
import { buildRegistryModelSelectGroups } from "@/lib/modelSelectionGroups.js";
import {
  projectSettingsSubagents,
  supportsModelOverride,
} from "@/lib/subagentProfileAvailability.js";
import {
  SubagentModelOverrideControl,
  toSubagentModelSelection,
  type SubagentModelCatalogStatus,
} from "@/settings/SubagentModelOverrideControl.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import {
  useBaseWorkspaceServices,
  useWorkspaceServicesResolution,
} from "@/hooks/useWorkspaceServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { acquireWorkspaceConnection } from "@/v4/workspaceConnectionRegistry.js";
import {
  useSessionSubagentConfigDialogStore,
  type SessionSubagentConfigDialogRequest,
} from "@/store/sessionSubagentConfigDialogStore.js";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";

const CAS_STALE_RETRIES = 3;

/**
 * 侧栏级宿主：按发起侧栏实例的 workspace 键消费请求。
 * 每个 workspace 侧栏各挂一份，多窗口/多 workspace 不会互相串开。
 */
export function SessionSubagentConfigDialogHost({
  ownerWorkspaceKey,
}: {
  ownerWorkspaceKey: string;
}) {
  const pending = useSessionSubagentConfigDialogStore((state) => state.pending);
  if (!pending || pending.ownerWorkspaceKey !== ownerWorkspaceKey) return null;
  // key 绑定会话：换目标即重置内部状态，避免把上一个会话的加载/保存状态带过来。
  return <SessionSubagentConfigDialog key={pending.sessionId} request={pending} />;
}

function SessionSubagentConfigDialog({ request }: { request: SessionSubagentConfigDialogRequest }) {
  const { intl } = useZCodeIntl();
  const close = useSessionSubagentConfigDialogStore((state) => state.close);
  const baseServices = useBaseWorkspaceServices();
  const resolution = useWorkspaceServicesResolution(
    request.workspacePath,
    request.remoteSessionId,
    request.workspaceIdentity,
  );
  // 本地任务必须查本机权威：远端 tab 激活时 context services 指向远端 host。
  const services: IServiceAccessor = resolution.isRemoteTarget ? resolution.services : baseServices;
  const rpcReady = resolution.rpcReady;

  const modelRead = useModelSelectionServiceView(
    services.modelSelectionService,
    rpcReady,
    "remote-waiting",
  );
  const modelSelectionView = modelRead.state.status === "ready" ? modelRead.state.view : null;
  const modelCatalogStatus: SubagentModelCatalogStatus =
    modelRead.state.status === "ready"
      ? "ready"
      : modelRead.state.status === "loading" ||
          (modelRead.state.status === "unavailable" && modelRead.state.reason === "remote-waiting")
        ? "loading"
        : "unavailable";
  const modelGroups = useMemo(() => {
    if (!modelSelectionView) return [];
    return buildRegistryModelSelectGroups(ZCODE_AGENT_PROVIDER, modelSelectionView, {
      startPlanBadgeLabel: intl.formatMessage({
        id: "settings.modelProvider.connectionMode.startPlanBadge",
      }),
      apiKeyLabel: intl.formatMessage({ id: "settings.modelProvider.apiKey" }),
      codingPlanLabel: intl.formatMessage({
        id: "settings.modelProvider.connectionMode.codingPlan",
      }),
    });
  }, [intl, modelSelectionView]);

  const [agents, setAgents] = useState<AgentSummary[] | null>(null);
  const [agentsError, setAgentsError] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  useEffect(() => {
    if (!rpcReady) return;
    let cancelled = false;
    setAgentsError(false);
    services.subagentsService
      .list({
        workspacePath: request.workspacePath,
        workspaceIdentity: request.workspaceIdentity,
        provider: ZCODE_AGENT_PROVIDER,
        mode: "allRuntimeScopes",
      })
      .then(
        (result) => {
          if (!cancelled) setAgents(projectSettingsSubagents(result));
        },
        (error: unknown) => {
          if (cancelled) return;
          logger.warn("[session-subagent-config] 读取子智能体列表失败", { error: String(error) });
          setAgents(null);
          setAgentsError(true);
        },
      );
    return () => {
      cancelled = true;
    };
  }, [reloadToken, request.workspaceIdentity, request.workspacePath, rpcReady, services]);

  // 连接与会话租约：弹窗自己持有，关闭即释放（keep-warm 由注册表兜底）。
  const connection = useMemo(() => {
    if (!rpcReady) return null;
    try {
      return acquireWorkspaceConnection(
        {
          workspacePath: request.workspacePath,
          ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
          ...(request.remoteSessionId ? { remoteSessionId: request.remoteSessionId } : {}),
        },
        services.zcodeAgentService,
      );
    } catch (error) {
      logger.warn("[session-subagent-config] 获取会话连接失败", { error: String(error) });
      return null;
    }
  }, [
    request.remoteSessionId,
    request.workspaceIdentity,
    request.workspacePath,
    rpcReady,
    services,
  ]);
  useEffect(() => () => connection?.release(), [connection]);

  const sessionLease = useMemo(() => {
    if (!connection) return null;
    try {
      return connection.layer.acquire(request.sessionId);
    } catch (error) {
      logger.warn("[session-subagent-config] 订阅会话失败", { error: String(error) });
      return null;
    }
  }, [connection, request.sessionId]);
  useEffect(() => () => sessionLease?.release(), [sessionLease]);

  const subscribe = useCallback(
    (listener: () => void) => sessionLease?.store.subscribe(listener) ?? (() => {}),
    [sessionLease],
  );
  const getStoreState = useCallback(() => sessionLease?.store.getState() ?? null, [sessionLease]);
  const storeState = useSyncExternalStore(subscribe, getStoreState);
  const overrides = storeState?.snapshot?.config.subagentModelSelectionOverrides;
  const [savingAgentName, setSavingAgentName] = useState<string | null>(null);

  const sendOverride = useCallback(
    async (agentName: string, selection: ModelSelection | null | undefined) => {
      if (!connection || !sessionLease) throw new Error("session connection unavailable");
      setSavingAgentName(agentName);
      try {
        let baseRevision = sessionLease.store.getState().snapshot?.revision ?? 0;
        for (let attempt = 0; attempt < CAS_STALE_RETRIES; attempt++) {
          const envelope = createCommandEnvelope({
            type: "setSubagentModelOverride",
            sessionId: request.sessionId,
            baseRevision,
            // 字段缺席 = 清除覆盖；null 是显式的「继承父模型」。
            payload: {
              agentName,
              ...(selection === undefined ? {} : { selection }),
            } as CommandPayloadMap["setSubagentModelOverride"],
          });
          const ack = await connection.transport.sendCommand(envelope);
          if (ack.status === "stale") {
            baseRevision = ack.revisionAtDecision;
            continue;
          }
          if (ack.status === "accepted" || ack.status === "noop" || ack.status === "duplicate") {
            return;
          }
          throw new Error(ack.reasonCode ?? ack.status);
        }
        throw new Error("proto.stale");
      } finally {
        setSavingAgentName(null);
      }
    },
    [connection, request.sessionId, sessionLease],
  );

  const handleOverrideChange = useCallback(
    async (agent: AgentSummary, config: { model?: string; thoughtLevel?: string }) => {
      let selection: ModelSelection | undefined;
      if (config.model) {
        selection = toSubagentModelSelection(config.model, config.thoughtLevel);
        if (!selection) throw new Error("invalid model selection");
      }
      try {
        await sendOverride(agent.name, selection);
      } catch (error) {
        logger.warn("[session-subagent-config] 保存会话级覆盖失败", {
          agentName: agent.name,
          error: String(error),
          sessionId: request.sessionId,
        });
        toast(intl.formatMessage({ id: "sessionSubagentConfig.saveFailed" }));
        throw error;
      }
    },
    [intl, request.sessionId, sendOverride],
  );

  const configurableAgents = useMemo(
    () => (agents ?? []).filter((agent) => supportsModelOverride(agent)),
    [agents],
  );
  const inheritLabel = intl.formatMessage({ id: "sessionSubagentConfig.inherit" });
  const busy = savingAgentName !== null;
  const catalogNotice =
    modelCatalogStatus === "unavailable"
      ? intl.formatMessage({ id: "settings.subagents.model.unavailable" })
      : null;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent className="max-w-xl" data-testid="session-subagent-config-dialog">
        <DialogHeader>
          <DialogTitle>{intl.formatMessage({ id: "sessionSubagentConfig.title" })}</DialogTitle>
          <DialogDescription>
            {request.title
              ? intl.formatMessage(
                  { id: "sessionSubagentConfig.descriptionWithTitle" },
                  { title: request.title },
                )
              : intl.formatMessage({ id: "sessionSubagentConfig.description" })}
          </DialogDescription>
        </DialogHeader>

        {!rpcReady ? (
          <p className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "sessionSubagentConfig.offline" })}
          </p>
        ) : agentsError ? (
          <div className="flex items-center justify-between gap-3 text-ui-sm text-foreground-subtle">
            <span>{intl.formatMessage({ id: "sessionSubagentConfig.loadFailed" })}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setReloadToken((n) => n + 1)}
            >
              {intl.formatMessage({ id: "sessionSubagentConfig.retry" })}
            </Button>
          </div>
        ) : agents === null ? (
          <p className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "sessionSubagentConfig.loading" })}
          </p>
        ) : configurableAgents.length === 0 ? (
          <p className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "sessionSubagentConfig.empty" })}
          </p>
        ) : (
          <div className="space-y-2">
            {catalogNotice ? (
              <p className="text-ui-sm text-foreground-subtle">{catalogNotice}</p>
            ) : null}
            <div className="max-h-[55vh] space-y-1 overflow-y-auto pr-1">
              {configurableAgents.map((agent) => (
                <div
                  key={agent.id}
                  data-testid={testId(TID_SUBAGENT_ROW, agent.name)}
                  className="flex items-center gap-3 rounded-xl px-2 py-2 hover:bg-hover"
                >
                  <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-background text-foreground-subtle">
                    <WorkflowAgentFace
                      avatarIndex={undefined}
                      name={agent.name}
                      color={agent.color ? SUBAGENT_WORKFLOW_COLOR[agent.color] : undefined}
                      idle
                      status={undefined}
                      className="size-5"
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-ui-base font-medium text-foreground">
                      {agent.name.includes(":")
                        ? agent.name.slice(agent.name.indexOf(":") + 1)
                        : agent.name}
                    </div>
                    <p className="line-clamp-2 text-ui-sm text-foreground-subtle">
                      {agent.description ||
                        intl.formatMessage({ id: "settings.subagents.noDescription" })}
                    </p>
                  </div>
                  <SubagentModelOverrideControl
                    selection={overrides?.[agent.name] ?? undefined}
                    agentName={agent.name}
                    disabled={!rpcReady || busy}
                    modelGroups={modelGroups}
                    modelSelectionView={modelSelectionView}
                    modelCatalogStatus={modelCatalogStatus}
                    inheritLabel={inheritLabel}
                    onChange={(config) => handleOverrideChange(agent, config)}
                  />
                </div>
              ))}
            </div>
          </div>
        )}

        <DialogFooter showCloseButton />
      </DialogContent>
    </Dialog>
  );
}
