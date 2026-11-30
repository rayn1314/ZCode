/* 定时任务列表的 workspace 作用域（见 packages/ui/spec/automation-list-workspace-scope.md）。
   列表数据是按来源合并后的全量行（本机 + 在线远端，来源随行携带），这里只决定「当前项目」视图展示哪些行；
   写通道由 automationManagementStore 按行的来源环境选择。身份 key 沿用全仓唯一口径
   workspaceIdentity?.trim() || workspacePath，不另发明比较方式。 */
import { resolveWorkspaceKey, type ZCodeAutomation } from "@zcode/shared";
import { isGoalShapeAutomation } from "@/settings/taskShapeFilter.js";

export type AutomationListScope = "current" | "all";

/** 默认跟随当前 workspace：进了哪个环境就看哪个环境的任务。 */
export const DEFAULT_AUTOMATION_LIST_SCOPE: AutomationListScope = "current";

export const AUTOMATION_LIST_SCOPES: readonly AutomationListScope[] = ["current", "all"];

interface WorkspaceScopeInput {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}

/** 当前 workspace 的身份 key；没有任何 workspace 上下文（未打开项目的全局设置页）时为 null。 */
export function resolveCurrentWorkspaceKey(workspace: WorkspaceScopeInput): string | null {
  const workspacePath = workspace.workspacePath?.trim() ?? "";
  const workspaceIdentity = workspace.workspaceIdentity?.trim() || undefined;
  // identity 优先：远端项目即便没有可见 path 也能定位。
  if (!workspacePath && !workspaceIdentity) return null;
  return resolveWorkspaceKey({ workspacePath, workspaceIdentity });
}

/**
 * 行的身份 key：取行上固化的 workspacePath / workspaceIdentity。
 * 远端行的 identity 形如 remote:ssh:<host>:<port>:<user>:<path>，与当前 tab 的 identity 同口径。
 */
export function resolveAutomationRowWorkspaceKey(
  automation: Pick<ZCodeAutomation, "workspacePath" | "workspaceIdentity">,
): string {
  return resolveWorkspaceKey({
    workspacePath: automation.workspacePath,
    ...(automation.workspaceIdentity ? { workspaceIdentity: automation.workspaceIdentity } : {}),
  });
}

/** 有明确 workspace 才提供「当前项目 / 全部项目」开关；无上下文时不渲染永不生效的控件。 */
export function hasAutomationWorkspaceContext(workspace: WorkspaceScopeInput): boolean {
  return resolveCurrentWorkspaceKey(workspace) !== null;
}

/**
 * 按作用域过滤全量行。无 workspace 上下文时没有「当前项目」，只能看全部。
 * 返回新数组：调用方直接拿去做状态/形态筛选，不共享 store 里的数组引用。
 */
export function filterAutomationsByWorkspaceScope<
  T extends Pick<ZCodeAutomation, "workspacePath" | "workspaceIdentity">,
>(automations: readonly T[], params: { scope: AutomationListScope } & WorkspaceScopeInput): T[] {
  const currentKey = resolveCurrentWorkspaceKey(params);
  if (params.scope === "all" || currentKey === null) return [...automations];
  return automations.filter(
    (automation) => resolveAutomationRowWorkspaceKey(automation) === currentKey,
  );
}

/**
 * 被任何目标形态 automation 的 targetTaskId 引用的 session id 集合。
 *
 * 必须基于**全量** automation（本机 ∪ 各在线远端的合并行），不能用当前视图过滤后的行：
 * 否则站在项目 A 时，项目 B 里被活跃定时任务引用的目标会因为它的 automation 不在当前 scope
 * 而减不掉，被误判成"遗留目标"（见 packages/ui/spec/automation-list-workspace-scope.md）。
 */
export function resolveReferencedGoalSessionIds(
  automations: readonly Pick<
    ZCodeAutomation,
    "cronExpr" | "objective" | "deadlineMs" | "targetTaskId"
  >[],
): Set<string> {
  const ids = new Set<string>();
  for (const automation of automations) {
    if (!isGoalShapeAutomation(automation)) continue;
    const sessionId = automation.targetTaskId?.trim();
    if (sessionId) ids.add(sessionId);
  }
  return ids;
}

/**
 * 空态三分：过滤后为空不是「没有数据」，必须和「库里确实没有任务」区分开，
 * 否则用户会以为任务丢了。`currentProjectEmpty` 会提示并可一键切到「全部项目」。
 */
export function resolveAutomationScopeEmptyState(params: {
  scope: AutomationListScope;
  hasWorkspaceContext: boolean;
  totalCount: number;
  scopedCount: number;
}): "list" | "currentProjectEmpty" | "allEmpty" {
  if (params.scopedCount > 0) return "list";
  if (params.hasWorkspaceContext && params.scope === "current" && params.totalCount > 0) {
    return "currentProjectEmpty";
  }
  return "allEmpty";
}
