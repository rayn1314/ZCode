import { resolveWorkspaceKey, type RemoteTarget, type WorkspacePurpose } from "@zcode/shared";

export interface AutomationWorkspaceOption {
  projectId?: string | null;
  hostId?: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  remoteTarget?: RemoteTarget;
  label: string;
  workspacePurpose?: WorkspacePurpose;
  /** 目录 availability 投影：true/false 明确在线态；缺席视为可用（与目录「缺失即可用」同口径）。 */
  online?: boolean;
}

export function resolveAutomationWorkspaceSelectionKey(
  workspace: Pick<
    AutomationWorkspaceOption,
    "workspacePath" | "workspaceIdentity" | "projectId" | "hostId"
  >,
): string {
  return workspace.projectId
    ? JSON.stringify([workspace.hostId ?? "local", workspace.projectId])
    : resolveWorkspaceKey(workspace);
}

export function findAutomationWorkspaceOptionByKey(
  options: readonly AutomationWorkspaceOption[],
  workspaceKey: string | null,
): AutomationWorkspaceOption | undefined {
  return options.find((option) => resolveAutomationWorkspaceSelectionKey(option) === workspaceKey);
}

/** 在线候选：`online === false` 的项剔除。选择器里离线项仍渲染但置灰不可选（可见但不可选）。 */
export function selectOnlineAutomationWorkspaceOptions(
  options: readonly AutomationWorkspaceOption[],
): AutomationWorkspaceOption[] {
  return options.filter((option) => option.online !== false);
}

/**
 * 按「目标 workspace」定位候选：优先精确匹配身份，其次退到路径。
 * 候选若带 projectId，其选择键是 [hostId, projectId]；而当前 tab 给到的首选标识只有
 * path/identity，两者永远对不上。按 workspace 匹配才能让「当前 tab 打开的项目」被正确保留。
 */
export function findAutomationWorkspaceOptionForWorkspace(
  options: readonly AutomationWorkspaceOption[],
  workspace:
    | Pick<AutomationWorkspaceOption, "workspacePath" | "workspaceIdentity">
    | undefined
    | null,
): AutomationWorkspaceOption | undefined {
  const workspacePath = workspace?.workspacePath?.trim();
  if (!workspacePath) return undefined;
  const workspaceIdentity = workspace?.workspaceIdentity?.trim();
  if (workspaceIdentity) {
    const identityMatch = options.find(
      (option) =>
        option.workspacePath === workspacePath &&
        option.workspaceIdentity?.trim() === workspaceIdentity,
    );
    if (identityMatch) return identityMatch;
  }
  return options.find((option) => option.workspacePath === workspacePath);
}

/**
 * 首选失效时的回落策略。
 * - `first-candidate`：回落到首个候选。适用于「移到项目 / 运行于」这类选择器——选中任何
 *   候选都是用户可接受的目的地，先给一个可用值只是少一次点击。
 * - `none`：明确置空，交给调用方禁用提交并给出提示。automation 表单必须用这一档：
 *   目标决定这条任务最终落在哪个项目/环境，静默改选第一个本地项目就是
 *   「远端 tab 建任务结果写进本机项目」这个 P0 的直接成因（ADR 0005 RWS-013）。
 */
export type AutomationWorkspaceFallback = "first-candidate" | "none";

/**
 * 新建表单的项目选择只能落在当前有效候选中。
 * 候选变化时保留仍有效的选择，其次用有效的默认项目；都无效时按 `fallback` 处理。
 */
export function reconcileAutomationWorkspaceSelectionKey(
  options: readonly AutomationWorkspaceOption[],
  currentWorkspaceKey: string | null,
  preferredWorkspace?: Pick<
    AutomationWorkspaceOption,
    "workspacePath" | "workspaceIdentity" | "projectId" | "hostId"
  >,
  fallback: AutomationWorkspaceFallback = "first-candidate",
): string | null {
  const current = findAutomationWorkspaceOptionByKey(options, currentWorkspaceKey);
  if (current) return resolveAutomationWorkspaceSelectionKey(current);

  const preferredKey = preferredWorkspace
    ? resolveAutomationWorkspaceSelectionKey(preferredWorkspace)
    : null;
  const preferred =
    findAutomationWorkspaceOptionByKey(options, preferredKey) ??
    findAutomationWorkspaceOptionForWorkspace(options, preferredWorkspace);
  if (preferred) return resolveAutomationWorkspaceSelectionKey(preferred);

  if (fallback === "none") return null;
  const first = options[0];
  return first ? resolveAutomationWorkspaceSelectionKey(first) : null;
}
