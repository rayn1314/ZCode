/**
 * roundtable 模块对外契约。
 *
 * 这里集中转出服务契约类型（避免 UI 层直接 import @zcode/services 子路径），
 * 并声明侧栏入口、圆桌工作区、项目级同步组件的最小 props。
 */
import type { IServiceAccessor } from "@zcode/services";
import type {
  IPlatformService,
  CoordinationExecutionStatus as SharedCoordinationExecutionStatus,
  CoordinationWorkOrderKind as SharedCoordinationWorkOrderKind,
  CoordinationWorkOrderPublic as SharedCoordinationWorkOrderPublic,
  CoordinationWorkOrderStatus as SharedCoordinationWorkOrderStatus,
  CoordinationWorkOrderStepPublic as SharedCoordinationWorkOrderStepPublic,
  CoordinationWorkOrderStepStatus as SharedCoordinationWorkOrderStepStatus,
} from "@zcode/shared";

/** 服务访问器（UI 层通过本模块 contract 转出，不直接依赖 @zcode/services）。 */
export type RoundtableServiceAccessor = IServiceAccessor;

/** 圆桌服务访问器（旧 Host / 未注册通道时缺失）。 */
export type RoundtableCoordinationService = NonNullable<
  IServiceAccessor["sessionCoordinationService"]
>;

type RoundtableGroupDerived = Awaited<
  ReturnType<RoundtableCoordinationService["listGroups"]>
>["groups"][number];
type RoundtableCapabilitiesDerived = Awaited<
  ReturnType<RoundtableCoordinationService["getCapabilities"]>
>;
type RoundtableSnapshotDerived = Awaited<
  ReturnType<RoundtableCoordinationService["getRoundtableSnapshot"]>
>;
type RoundtableMemberDerived = RoundtableSnapshotDerived["members"][number];

/** 组公开投影（含 B 阶段暂停态 paused / pausedAt / authVersion，全部经服务类型推导）。 */
export type CoordinationGroupPublic = RoundtableGroupDerived;
export type CoordinationGroupStatus = CoordinationGroupPublic["status"];
export type CoordinationGroupMode = CoordinationGroupPublic["mode"];
export type CoordinationLeaderState = CoordinationGroupPublic["leaderState"];
/** 能力握手：delegationAvailable 为可选，旧 Host 缺字段按 false 处理。 */
export type CoordinationCapabilities = RoundtableCapabilitiesDerived;
export type CoordinationCreateGroupResult = Awaited<
  ReturnType<RoundtableCoordinationService["createGroup"]>
>;
export type CoordinationRejectedMember = CoordinationCreateGroupResult["rejectedMembers"][number];
export type AddMembersResult = Awaited<ReturnType<RoundtableCoordinationService["addMembers"]>>;
export type CoordinationOperationPublic = Awaited<
  ReturnType<RoundtableCoordinationService["getOperation"]>
>;

/** B 阶段委派公开投影（快照 delegations，按 created_at 升序）。 */
export type CoordinationDelegationPublic = RoundtableSnapshotDerived["delegations"][number];
export type CoordinationDelegationStatus = CoordinationDelegationPublic["status"];
export type CoordinationDelegationKind = CoordinationDelegationPublic["kind"];
/** 成员公开投影（含 B 阶段 origin / state / controlMode / disabledBy）。 */
export type CoordinationMemberPublic = RoundtableMemberDerived;

/** C 阶段执行能力与工单投影（@zcode/shared 冻结契约）。 */
export type CoordinationExecutionStatus = SharedCoordinationExecutionStatus;
export type CoordinationWorkOrderPublic = SharedCoordinationWorkOrderPublic;
export type CoordinationWorkOrderKind = SharedCoordinationWorkOrderKind;
export type CoordinationWorkOrderStatus = SharedCoordinationWorkOrderStatus;
export type CoordinationWorkOrderStepPublic = SharedCoordinationWorkOrderStepPublic;
export type CoordinationWorkOrderStepStatus = SharedCoordinationWorkOrderStepStatus;

/**
 * 圆桌快照：C/D 阶段字段 execution / workOrders / integration 在 Host 落地前可能缺省；
 * UI 侧把缺省视为「没有对应阶段能力」，隐藏对应区块而不是伪造状态。
 */
export type CoordinationRoundtableSnapshot = RoundtableSnapshotDerived & {
  execution?: CoordinationExecutionStatus;
  workOrders?: CoordinationWorkOrderPublic[];
};
export type CoordinationRequestPublic = CoordinationRoundtableSnapshot["humanRequests"][number];
export type CoordinationPendingInteraction =
  CoordinationRoundtableSnapshot["pendingInteractions"][number];
export type CoordinationLeaderSnapshot = CoordinationRoundtableSnapshot["leader"];
export type CoordinationWorktreeChanges = Awaited<
  ReturnType<RoundtableCoordinationService["getGroupFileChanges"]>
>["worktrees"][number];
export type CoordinationWorktreeFile = CoordinationWorktreeChanges["files"][number];

/** 圆桌能力状态：loading 之外都来自 getCapabilities 与轮询健康度。 */
export type RoundtableCapabilityState =
  | "loading"
  | "unsupported"
  | "disabled"
  | "unavailable"
  | "error"
  | "ready";

export interface RoundtableCapabilityView {
  state: RoundtableCapabilityState;
  capabilities: CoordinationCapabilities | null;
  /** 允许建桌（能力 ready 且轮询未断线）。 */
  canCreate: boolean;
  /** 允许对已有桌做写操作（加人、移出、换统筹、结束、关闭请求等）。 */
  canMutate: boolean;
  advisoryOnly: boolean;
  /** B 阶段能力握手：当前 Host 支持委派/暂停/接管/停止（旧 Host 为 false）。 */
  delegationAvailable: boolean;
  /** D 阶段能力握手：当前 Host 支持集成计划/落地（旧 Host 缺字段按 false）。 */
  integrationAvailable: boolean;
  /** 不可用原因对应的 i18n key；可用时为 null。 */
  reasonId: string | null;
}

/** B 阶段人类控制入口（暂停/恢复调度、接管/交还成员、停止本桌工作）。 */
export type RoundtableDelegationControlService = RoundtableCoordinationService;

/**
 * 取 B 阶段控制服务：旧 Host 未实现这些方法时返回 null，
 * 界面据此隐藏暂停/接管/停止入口，而不是点击后报错。
 */
export function getRoundtableDelegationControlService(
  services?: IServiceAccessor | null,
): RoundtableDelegationControlService | null {
  const service = services?.sessionCoordinationService;
  if (!service) return null;
  const candidate = service as Partial<RoundtableCoordinationService>;
  if (
    typeof candidate.pauseGroup !== "function" ||
    typeof candidate.resumeGroup !== "function" ||
    typeof candidate.takeoverMember !== "function" ||
    typeof candidate.releaseMember !== "function" ||
    typeof candidate.stopGroupWork !== "function"
  ) {
    return null;
  }
  return service;
}

/** C 阶段门禁配置状态（与 C 规格 §8.2 的 CoordinationCheckConfigStatus 对齐）。 */
export interface RoundtableCheckConfigStatus {
  configured: boolean;
  valid: boolean;
  currentVersion?: string;
  approvedVersion?: string;
  approved: boolean;
  pendingApproval: boolean;
  checks: Array<{ id: string; title: string }>;
}

/** C 阶段人类门禁复核入口：审批当前配置版本，旧 Host 或 Host 未实现时由 getter 返回 null。 */
export interface RoundtableExecutionControlService {
  approveCheckConfig(input: {
    groupId: string;
    version: string;
    rationale?: string;
  }): Promise<{ status: RoundtableCheckConfigStatus }>;
}

export function getRoundtableExecutionControlService(
  services?: IServiceAccessor | null,
): RoundtableExecutionControlService | null {
  const candidate = services?.sessionCoordinationService as
    | { approveCheckConfig?: unknown }
    | undefined;
  if (!candidate || typeof candidate.approveCheckConfig !== "function") return null;
  return candidate as unknown as RoundtableExecutionControlService;
}
export type RoundtableIntegrationControlService = Pick<
  RoundtableCoordinationService,
  | "getOperation"
  | "getIntegrationStatus"
  | "authorizeLanding"
  | "revokeLandingAuthorization"
  | "submitIntegrationDecision"
  | "cancelIntegration"
>;
const ROUNDTABLE_INTEGRATION_METHODS =
  "getOperation getIntegrationStatus authorizeLanding revokeLandingAuthorization submitIntegrationDecision cancelIntegration".split(
    " ",
  ) as Array<keyof RoundtableIntegrationControlService>;
export function getRoundtableIntegrationControlService(
  services?: IServiceAccessor | null,
): RoundtableIntegrationControlService | null {
  const candidate = services?.sessionCoordinationService as Record<string, unknown> | undefined;
  if (!candidate) return null;
  return ROUNDTABLE_INTEGRATION_METHODS.every((method) => typeof candidate[method] === "function")
    ? (candidate as unknown as RoundtableIntegrationControlService)
    : null;
}
/** 侧栏 / 弹窗共用的会话选项最小形状（ProjectTask 与 ZCodeTaskMeta 均可满足）。 */
export interface RoundtableSessionOption {
  taskId: string;
  title: string;
  workspacePath?: string;
  workspaceIdentity?: string;
  archived?: boolean;
}
/** 打开原会话的导航目标（由 Shell 翻译为真实会话选择）。 */
export interface RoundtableSessionTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  sessionId: string;
  /** 待处理交互身份；原会话打开后按其原有顺序处理。 */
  interactionId?: string;
}

export interface RoundtableSidebarSectionProps {
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  /** 当前项目会话（用于建桌/加人弹窗的多选列表与名称展示）。 */
  tasks: readonly RoundtableSessionOption[];
  /** 选中圆桌后的壳层动作（切换主视图 / 手机进入对话）；store 选中由侧栏处理。 */
  onSelectRoundtable?: (groupId: string) => void;
  /** 显式注入服务（测试用）；缺省读取当前 ServiceProvider。 */
  services?: IServiceAccessor | null;
}

export interface RoundtableWorkspaceProps {
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  services?: IServiceAccessor | null;
  activeTaskId?: string | null;
  isDesktop?: boolean;
  isMacDesktop?: boolean;
  isWindowsDesktop?: boolean;
  reserveWindowControls?: boolean;
  windowsWindowControlsRightPaddingPx?: number;
  /** 打开原会话（Shell 负责清理圆桌选中并切换会话）。 */
  onOpenSession: (target: RoundtableSessionTarget) => void;
  /** 离开圆桌工作区（找不到桌时返回普通会话）。 */
  onExitRoundtable: () => void;
}

export interface RoundtableProjectSyncProps {
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  services?: IServiceAccessor | null;
  platform?: Pick<IPlatformService, "showTaskNotification"> | null;
  activeTaskId?: string | null;
}

/** 侧栏多选模式下传给会话行的选择上下文（由 project-sidebar 装配）。 */
export interface RoundtableTaskSelectionContext {
  active: boolean;
  selectedTaskIds: ReadonlySet<string>;
  onToggleTaskId: (taskId: string) => void;
}

/** 侧栏行菜单「回到圆桌」所需映射。 */
export interface RoundtableTaskGroupMembership {
  groupId: string;
  title: string;
}

export interface RoundtableTaskContext {
  selection?: RoundtableTaskSelectionContext;
  groupByTaskId?: ReadonlyMap<string, RoundtableTaskGroupMembership>;
  onReturnToGroup?: (groupId: string) => void;
}

/** 待处理项视图模型（human request + 成员待处理交互，按身份去重）。 */
export interface RoundtablePendingItem {
  id: string;
  kind: "humanRequest" | "interaction";
  severity: "critical" | "warn" | "info";
  createdAt: number;
  sessionId?: string;
  requestId?: string;
  interactionId?: string;
  interactionKind?: "permission" | "userInput";
  title?: string;
  requestKind?: string;
  category?: string;
  toolName?: string;
  pendingReason?: string;
  permissionCount?: number;
  userInputCount?: number;
}

export interface RoundtableViewWorktree {
  worktreePath: string;
  shared: boolean;
  sessionIds: string[];
  available: boolean;
  unavailableReason?: "not_git" | "read_failed";
  files: CoordinationWorktreeFile[];
  /** 同路径在多棵工作树都出现时标记，提示「可能冲突」。 */
  conflictPaths: string[];
}

/** 文件变更请求状态（首次加载、读取成功、读取失败）。 */
export interface RoundtableFileChangesState {
  status: "idle" | "loading" | "ready" | "error";
  worktrees: RoundtableViewWorktree[];
  error: string | null;
}
