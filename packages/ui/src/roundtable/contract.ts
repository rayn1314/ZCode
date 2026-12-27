/**
 * roundtable 模块对外契约。
 *
 * 这里集中转出服务契约类型（避免 UI 层直接 import @zcode/services 子路径），
 * 并声明侧栏入口、圆桌工作区、项目级同步组件的最小 props。
 */
import type { IServiceAccessor } from "@zcode/services";
import type { IPlatformService } from "@zcode/shared";

/** 服务访问器（UI 层通过本模块 contract 转出，不直接依赖 @zcode/services）。 */
export type RoundtableServiceAccessor = IServiceAccessor;

/** 圆桌服务访问器（旧 Host / 未注册通道时缺失）。 */
export type RoundtableCoordinationService = NonNullable<
  IServiceAccessor["sessionCoordinationService"]
>;

export type CoordinationGroupPublic = Awaited<
  ReturnType<RoundtableCoordinationService["listGroups"]>
>["groups"][number];
export type CoordinationGroupStatus = CoordinationGroupPublic["status"];
export type CoordinationGroupMode = CoordinationGroupPublic["mode"];
export type CoordinationLeaderState = CoordinationGroupPublic["leaderState"];
export type CoordinationCapabilities = Awaited<
  ReturnType<RoundtableCoordinationService["getCapabilities"]>
>;
export type CoordinationCreateGroupResult = Awaited<
  ReturnType<RoundtableCoordinationService["createGroup"]>
>;
export type CoordinationRejectedMember = CoordinationCreateGroupResult["rejectedMembers"][number];
export type AddMembersResult = Awaited<ReturnType<RoundtableCoordinationService["addMembers"]>>;
export type CoordinationOperationPublic = Awaited<
  ReturnType<RoundtableCoordinationService["getOperation"]>
>;
export type CoordinationRoundtableSnapshot = Awaited<
  ReturnType<RoundtableCoordinationService["getRoundtableSnapshot"]>
>;
export type CoordinationMemberPublic = CoordinationRoundtableSnapshot["members"][number];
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
  /** 不可用原因对应的 i18n key；可用时为 null。 */
  reasonId: string | null;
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
