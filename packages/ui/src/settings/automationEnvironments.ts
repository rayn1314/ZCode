// 定时任务的环境端点模型（D6/D7）：列表覆盖「本机 + 全部已知远端」，每行按来源环境路由写操作。
// 已知环境来自项目目录（含离线项目），在线远端再挂上在册连接的 services；不按当前 tab 猜。
// 纯派生放在本文件便于单测；React 包装见 useAutomationEnvironments。
import { useMemo } from "react";
import {
  parseRemoteWorkspaceIdentity,
  resolveWorkspaceKey,
  type ZCodeAutomation,
} from "@zcode/shared";
import type { IServiceAccessor, IZCodeAgentService, VirtualProject } from "@zcode/services";
import type { ProjectAvailability, RemoteProjectHost } from "@/project-sidebar/contract.js";
import { useOptionalProjectDirectory } from "@/project-sidebar/ProjectDirectoryProvider.js";
import {
  useBaseWorkspaceServices,
  useRemoteWorkspaceServicesByHostId,
  useWorkspaceServicesResolution,
} from "@/hooks/useWorkspaceServices.js";
import {
  useRemoteWorkspaceSessionStore,
  type RemoteWorkspaceConnectionOverlay,
} from "@/store/remoteWorkspaceSessionStore.js";
import {
  AUTOMATION_LOCAL_ENVIRONMENT_KEY,
  type AutomationEnvironmentSource,
} from "@/store/automationManagementStore.js";
import {
  buildSavedWorkflowEnvironments,
  LOCAL_HOST_ID,
  resolveHostIdFromWorkspace,
} from "@/settings/saved-workflows/savedWorkflowEnvironments.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

export { AUTOMATION_LOCAL_ENVIRONMENT_KEY };

export interface AutomationEnvironmentEndpoint extends AutomationEnvironmentSource {
  kind: "local" | "remote";
  /** 该环境覆盖的 workspaceKey 集合：行归属过滤与旧行目标识别都按它对齐。 */
  workspaceKeys: readonly string[];
}

export interface BuildAutomationEnvironmentEndpointsParams {
  projects: readonly VirtualProject[];
  availability?: ReadonlyMap<string, ProjectAvailability>;
  hosts: readonly RemoteProjectHost[];
  deviceNames?: ReadonlyMap<string, string>;
  /** 本机环境显示名（i18n）。 */
  localLabel: string;
  localAgentService?: IZCodeAgentService;
  /** 在册远端 host → services（一次取全表，不做按环境动态 hook）。 */
  remoteServicesByHostId: ReadonlyMap<string, IServiceAccessor>;
  /** 连接层重连/断连标记：有标记时不把 proxies 当成可用通道。 */
  connectionOverlayByWorkspaceKey?: Readonly<Record<string, RemoteWorkspaceConnectionOverlay>>;
}

function endpointWorkspaceKeys(
  projects: readonly { workspacePath: string; workspaceIdentity?: string }[],
): string[] {
  return projects.map((project) =>
    resolveWorkspaceKey({
      workspacePath: project.workspacePath,
      ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
    }),
  );
}

/**
 * 目录环境 → automation 端点。本机恒在；远端环境即使离线也保留一条（列表给「未连接」提示），
 * 但离线/无连接/正在重连时**不挂** agentService —— 不能拿断连代理假装可用，那会让按钮转圈。
 */
export function buildAutomationEnvironmentEndpoints(
  params: BuildAutomationEnvironmentEndpointsParams,
): AutomationEnvironmentEndpoint[] {
  const environments = buildSavedWorkflowEnvironments({
    projects: params.projects,
    availability: params.availability,
    hosts: params.hosts,
    deviceNames: params.deviceNames,
    localLabel: params.localLabel,
  });

  return environments.map((environment) => {
    const workspaceKeys = endpointWorkspaceKeys(environment.projects);
    if (environment.hostId === LOCAL_HOST_ID) {
      return {
        key: AUTOMATION_LOCAL_ENVIRONMENT_KEY,
        kind: "local",
        label: environment.label,
        online: Boolean(params.localAgentService),
        workspaceKeys,
        ...(params.localAgentService ? { agentService: params.localAgentService } : {}),
      } satisfies AutomationEnvironmentEndpoint;
    }

    const services = params.remoteServicesByHostId.get(environment.hostId);
    const representative = environment.representative;
    const overlay = representative
      ? params.connectionOverlayByWorkspaceKey?.[
          resolveWorkspaceKey({
            workspacePath: representative.workspacePath,
            ...(representative.workspaceIdentity
              ? { workspaceIdentity: representative.workspaceIdentity }
              : {}),
          })
        ]
      : undefined;
    const agentService = services?.zcodeAgentService;
    const online = environment.online && Boolean(agentService) && overlay === undefined;
    return {
      key: environment.hostId,
      kind: "remote",
      label: environment.label,
      online,
      workspaceKeys,
      ...(online && agentService ? { agentService } : {}),
    } satisfies AutomationEnvironmentEndpoint;
  });
}

/** 目标 workspace 所属环境：identity 的 host 段唯一口径，无 identity 即本机。 */
export function resolveAutomationEnvironmentKey(workspace: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}): string {
  return resolveHostIdFromWorkspace(workspace);
}

export function resolveAutomationEnvironmentForWorkspace(
  environments: readonly AutomationEnvironmentEndpoint[],
  workspace: { workspacePath?: string | null; workspaceIdentity?: string | null },
): AutomationEnvironmentEndpoint | undefined {
  const key = resolveAutomationEnvironmentKey(workspace);
  return environments.find((environment) => environment.key === key);
}

/**
 * 旧行 = 行在本机库、目标却是远端身份。它当前仍由本机循环点火，
 * 下一次显式保存才迁到目标环境（先写后删）。
 */
export function isLegacyLocalAutomationRow(
  originKey: string | undefined,
  automation: Pick<ZCodeAutomation, "workspaceIdentity">,
): boolean {
  const origin = originKey ?? AUTOMATION_LOCAL_ENVIRONMENT_KEY;
  return (
    origin === AUTOMATION_LOCAL_ENVIRONMENT_KEY &&
    resolveAutomationEnvironmentKey(automation) !== AUTOMATION_LOCAL_ENVIRONMENT_KEY
  );
}

/**
 * 行卡片是否露出环境徽标：只在「比当前 tab 更有信息量」时出现。
 * 全局总览必标；旧行必标（它由本机点火、目标却是远端，正是要提示的差异）；
 * 其余仅在来源环境与当前 tab 不同（列表混排了别的环境的行）时才标——
 * 同一环境下每张卡重复设备名既占标题宽度又没有信息量。
 */
export function shouldShowAutomationEnvironmentChip(params: {
  scope: "current" | "all";
  originKey: string;
  currentEnvironmentKey: string;
  legacyLocalRow: boolean;
}): boolean {
  return (
    params.scope === "all" ||
    params.legacyLocalRow ||
    params.originKey !== params.currentEnvironmentKey
  );
}

export interface OfflineAutomationEnvironment {
  key: string;
  /** 提示文案里用的设备名；label 为空时退回 key，保证一定有可指认的名字。 */
  label: string;
}

/**
 * 离线提示的作用域：默认（缺省）为全部项目。
 * 「当前项目」视图只看当前 workspace 所在环境；其它环境离线与列表内容无关，
 * 放在当前项目页面上只会让人误以为当前项目自己也断开了。
 */
export interface OfflineAutomationEnvironmentScope {
  scope: "current" | "all";
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}

/**
 * 未连接的环境：远端端点已判定不可用，或最近一次读取把它标成失败。
 * 本机不参与——本机没有「连接」这回事，它的失败走列表自身的错误提示。
 * 给定 `scope: "current"` 时只保留当前 workspace 所属环境；其余环境在该视图里没有行可看。
 */
export function resolveOfflineAutomationEnvironments(
  environments: readonly AutomationEnvironmentEndpoint[],
  environmentStatus: Readonly<Record<string, { online: boolean } | undefined>> = {},
  scope?: OfflineAutomationEnvironmentScope,
): OfflineAutomationEnvironment[] {
  const currentEnvironmentKey =
    scope?.scope === "current"
      ? resolveAutomationEnvironmentKey({
          workspacePath: scope.workspacePath,
          workspaceIdentity: scope.workspaceIdentity,
        })
      : null;
  return environments
    .filter(
      (environment) =>
        environment.kind === "remote" &&
        (!environment.online || environmentStatus[environment.key]?.online === false) &&
        (currentEnvironmentKey === null || environment.key === currentEnvironmentKey),
    )
    .map((environment) => ({
      key: environment.key,
      label: environment.label.trim() || environment.key,
    }));
}

/**
 * 提示文案里的设备名：同名设备只出现一次（同一台机器挂了多个项目时 label 相同），
 * 连接符交给 Intl.ListFormat，避免手写「、」在别的语言里出错。
 */
export function formatOfflineAutomationEnvironmentNames(
  environments: readonly OfflineAutomationEnvironment[],
  locale: string,
): string {
  const labels = [...new Set(environments.map((environment) => environment.label))];
  return new Intl.ListFormat(locale, { type: "conjunction" }).format(labels);
}

function workspaceBasename(workspacePath: string | null | undefined): string {
  const normalized = workspacePath?.trim()?.replace(/\\/g, "/") ?? "";
  const segments = normalized.split("/").filter(Boolean);
  return segments[segments.length - 1] ?? "";
}

export interface UseAutomationEnvironmentsOptions {
  /** 当前 tab 的 workspace：目录尚未收录它时补一条端点，避免刚打开的远端目标查不到。 */
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}

/**
 * 面板/表单共用的环境端点列表。
 * 已知环境的主来源是项目目录（含离线项目）；当前 tab 只作为补充来源，不是唯一来源。
 */
export function useAutomationEnvironments(
  options: UseAutomationEnvironmentsOptions = {},
): AutomationEnvironmentEndpoint[] {
  const directory = useOptionalProjectDirectory();
  const baseServices = useBaseWorkspaceServices();
  const remoteServicesByHostId = useRemoteWorkspaceServicesByHostId();
  const connectionOverlayByWorkspaceKey = useRemoteWorkspaceSessionStore(
    (state) => state.connectionOverlayByWorkspaceKey,
  );
  const currentWorkspacePath = options.workspacePath?.trim() ?? "";
  const currentWorkspaceIdentity = options.workspaceIdentity?.trim() ?? "";
  const currentResolution = useWorkspaceServicesResolution(
    currentWorkspacePath || null,
    undefined,
    currentWorkspaceIdentity || undefined,
  );
  const { intl } = useZCodeIntl();
  const localLabel = intl.formatMessage({ id: "automations.environment.local" });

  const projects = directory?.projects;
  const availability = directory?.availability;
  const hosts = directory?.directory.hosts;
  const deviceNames = directory?.deviceNames;

  return useMemo(() => {
    const endpoints = buildAutomationEnvironmentEndpoints({
      projects: projects ?? [],
      availability,
      hosts: hosts ?? [],
      deviceNames,
      localLabel,
      localAgentService: baseServices.zcodeAgentService,
      remoteServicesByHostId,
      connectionOverlayByWorkspaceKey,
    });

    const currentHostId = currentWorkspaceIdentity
      ? resolveAutomationEnvironmentKey({ workspaceIdentity: currentWorkspaceIdentity })
      : AUTOMATION_LOCAL_ENVIRONMENT_KEY;
    if (
      currentHostId !== AUTOMATION_LOCAL_ENVIRONMENT_KEY &&
      !endpoints.some((environment) => environment.key === currentHostId)
    ) {
      const parsed = parseRemoteWorkspaceIdentity(currentWorkspaceIdentity);
      const currentWorkspaceKey = resolveWorkspaceKey({
        workspacePath: currentWorkspacePath,
        workspaceIdentity: currentWorkspaceIdentity,
      });
      const overlay = connectionOverlayByWorkspaceKey?.[currentWorkspaceKey];
      const agentService = currentResolution.services.zcodeAgentService;
      const online =
        currentResolution.connectionKind === "remote-ready" &&
        Boolean(agentService) &&
        overlay === undefined;
      const serverId = parsed?.sourceServerId;
      endpoints.push({
        key: currentHostId,
        kind: "remote",
        label:
          (serverId ? deviceNames?.get(serverId) : undefined) ||
          workspaceBasename(parsed?.workspacePath ?? currentWorkspacePath) ||
          currentHostId,
        online,
        workspaceKeys: [currentWorkspaceKey],
        ...(online && agentService ? { agentService } : {}),
      });
    }

    return endpoints;
  }, [
    availability,
    baseServices,
    connectionOverlayByWorkspaceKey,
    currentResolution.connectionKind,
    currentResolution.services,
    currentWorkspaceIdentity,
    currentWorkspacePath,
    deviceNames,
    hosts,
    localLabel,
    projects,
    remoteServicesByHostId,
  ]);
}
