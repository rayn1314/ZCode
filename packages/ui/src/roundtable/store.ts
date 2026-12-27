/**
 * 圆桌工作台本地 UI store：
 * 只保存选中圆桌、预览/直接回复、多选草稿、折叠与展开等 UI 状态，
 * 以及最近一次投影缓存（断线时保留最近快照）。业务事实唯一来源仍是 Host 服务。
 */
import { create } from "zustand";
import type {
  CoordinationCapabilities,
  CoordinationGroupPublic,
  CoordinationRejectedMember,
  CoordinationRoundtableSnapshot,
  RoundtableCapabilityState,
} from "./contract.js";

export interface RoundtableSelectionDraft {
  active: boolean;
  selectedTaskIds: string[];
}

export interface RoundtableWorkspaceUiState {
  capabilityState: RoundtableCapabilityState;
  capabilities: CoordinationCapabilities | null;
  capabilityError: string | null;
  groups: CoordinationGroupPublic[];
  snapshots: Record<string, CoordinationRoundtableSnapshot>;
  snapshotErrors: Record<string, string | undefined>;
  loading: boolean;
  disconnected: boolean;
  lastUpdatedAt: number | null;
  lastError: string | null;
  selectedGroupId: string | null;
  detailsOpen: boolean;
  sidebarCollapsed: boolean;
  previewSessionId: string | null;
  directReplySessionId: string | null;
  rejectedMembersByGroup: Record<string, CoordinationRejectedMember[]>;
  selection: RoundtableSelectionDraft;
}

export interface RoundtableStoreState {
  projects: Record<string, RoundtableWorkspaceUiState>;
}

export function createRoundtableWorkspaceUiState(): RoundtableWorkspaceUiState {
  return {
    capabilityState: "loading",
    capabilities: null,
    capabilityError: null,
    groups: [],
    snapshots: {},
    snapshotErrors: {},
    loading: true,
    disconnected: false,
    lastUpdatedAt: null,
    lastError: null,
    selectedGroupId: null,
    detailsOpen: true,
    sidebarCollapsed: false,
    previewSessionId: null,
    directReplySessionId: null,
    rejectedMembersByGroup: {},
    selection: { active: false, selectedTaskIds: [] },
  };
}

const EMPTY_WORKSPACE_UI = createRoundtableWorkspaceUiState();

export const useRoundtableStore = create<RoundtableStoreState>(() => ({
  projects: {},
}));

export function ensureRoundtableWorkspace(workspaceKey: string): void {
  if (useRoundtableStore.getState().projects[workspaceKey]) return;
  useRoundtableStore.setState((state) => ({
    projects: {
      ...state.projects,
      [workspaceKey]: createRoundtableWorkspaceUiState(),
    },
  }));
}

function patchRoundtableWorkspace(
  workspaceKey: string,
  updater: (current: RoundtableWorkspaceUiState) => RoundtableWorkspaceUiState,
): void {
  useRoundtableStore.setState((state) => {
    const current = state.projects[workspaceKey] ?? createRoundtableWorkspaceUiState();
    const next = updater(current);
    if (next === current) return state;
    return { projects: { ...state.projects, [workspaceKey]: next } };
  });
}

export function useRoundtableWorkspaceUi(workspaceKey: string): RoundtableWorkspaceUiState {
  return useRoundtableStore((state) => state.projects[workspaceKey] ?? EMPTY_WORKSPACE_UI);
}

export function useRoundtableSelectedGroupId(workspaceKey: string): string | null {
  return useRoundtableStore((state) => state.projects[workspaceKey]?.selectedGroupId ?? null);
}

export function setRoundtableCapability(
  workspaceKey: string,
  params: {
    state: RoundtableCapabilityState;
    capabilities: CoordinationCapabilities | null;
    error: string | null;
  },
): void {
  patchRoundtableWorkspace(workspaceKey, (current) => ({
    ...current,
    capabilityState: params.state,
    capabilities: params.capabilities,
    capabilityError: params.error,
  }));
}

export function setRoundtableGroups(workspaceKey: string, groups: CoordinationGroupPublic[]): void {
  patchRoundtableWorkspace(workspaceKey, (current) => {
    const validIds = new Set(groups.map((group) => group.groupId));
    const snapshots: Record<string, CoordinationRoundtableSnapshot> = {};
    for (const [groupId, snapshot] of Object.entries(current.snapshots)) {
      if (validIds.has(groupId)) snapshots[groupId] = snapshot;
    }
    const snapshotErrors: Record<string, string | undefined> = {};
    for (const [groupId, error] of Object.entries(current.snapshotErrors)) {
      if (validIds.has(groupId)) snapshotErrors[groupId] = error;
    }
    const selectedGroupId =
      current.selectedGroupId && validIds.has(current.selectedGroupId)
        ? current.selectedGroupId
        : null;
    return {
      ...current,
      groups,
      snapshots,
      snapshotErrors,
      selectedGroupId,
      ...(selectedGroupId === null ? { previewSessionId: null, directReplySessionId: null } : {}),
    };
  });
}

export function setRoundtableSnapshot(
  workspaceKey: string,
  groupId: string,
  snapshot: CoordinationRoundtableSnapshot,
): void {
  patchRoundtableWorkspace(workspaceKey, (current) => {
    const snapshotErrors = { ...current.snapshotErrors };
    delete snapshotErrors[groupId];
    const groups = current.groups.map((group) =>
      group.groupId === groupId ? snapshot.group : group,
    );
    return {
      ...current,
      groups,
      snapshots: { ...current.snapshots, [groupId]: snapshot },
      snapshotErrors,
    };
  });
}

export function setRoundtableSnapshotError(
  workspaceKey: string,
  groupId: string,
  error: string | null,
): void {
  patchRoundtableWorkspace(workspaceKey, (current) => ({
    ...current,
    snapshotErrors: { ...current.snapshotErrors, [groupId]: error ?? undefined },
  }));
}

export function setRoundtableLoading(workspaceKey: string, loading: boolean): void {
  patchRoundtableWorkspace(workspaceKey, (current) =>
    current.loading === loading ? current : { ...current, loading },
  );
}

export function setRoundtableConnectionState(
  workspaceKey: string,
  params: { disconnected: boolean; lastUpdatedAt?: number | null; lastError?: string | null },
): void {
  patchRoundtableWorkspace(workspaceKey, (current) => ({
    ...current,
    disconnected: params.disconnected,
    lastUpdatedAt:
      params.lastUpdatedAt !== undefined ? params.lastUpdatedAt : current.lastUpdatedAt,
    lastError: params.lastError !== undefined ? params.lastError : current.lastError,
    loading: false,
  }));
}

export function upsertRoundtableGroup(workspaceKey: string, group: CoordinationGroupPublic): void {
  patchRoundtableWorkspace(workspaceKey, (current) => {
    const exists = current.groups.some((item) => item.groupId === group.groupId);
    return {
      ...current,
      groups: exists
        ? current.groups.map((item) => (item.groupId === group.groupId ? group : item))
        : [...current.groups, group],
    };
  });
}

export function selectRoundtableGroup(workspaceKey: string, groupId: string): void {
  patchRoundtableWorkspace(workspaceKey, (current) => {
    if (current.selectedGroupId === groupId) return current;
    return {
      ...current,
      selectedGroupId: groupId,
      previewSessionId: null,
      directReplySessionId: null,
    };
  });
}

export function clearRoundtableSelection(workspaceKey: string): void {
  patchRoundtableWorkspace(workspaceKey, (current) => {
    if (
      current.selectedGroupId === null &&
      current.previewSessionId === null &&
      current.directReplySessionId === null
    ) {
      return current;
    }
    return {
      ...current,
      selectedGroupId: null,
      previewSessionId: null,
      directReplySessionId: null,
    };
  });
}

export function setRoundtableDetailsOpen(workspaceKey: string, open: boolean): void {
  patchRoundtableWorkspace(workspaceKey, (current) =>
    current.detailsOpen === open ? current : { ...current, detailsOpen: open },
  );
}

export function toggleRoundtableSidebarCollapsed(workspaceKey: string): void {
  patchRoundtableWorkspace(workspaceKey, (current) => ({
    ...current,
    sidebarCollapsed: !current.sidebarCollapsed,
  }));
}

export function setRoundtablePreviewSession(workspaceKey: string, sessionId: string | null): void {
  patchRoundtableWorkspace(workspaceKey, (current) =>
    current.previewSessionId === sessionId ? current : { ...current, previewSessionId: sessionId },
  );
}

export function setRoundtableDirectReplySession(
  workspaceKey: string,
  sessionId: string | null,
): void {
  patchRoundtableWorkspace(workspaceKey, (current) =>
    current.directReplySessionId === sessionId
      ? current
      : { ...current, directReplySessionId: sessionId },
  );
}

export function setRoundtableRejectedMembers(
  workspaceKey: string,
  groupId: string,
  rejected: CoordinationRejectedMember[],
): void {
  if (rejected.length === 0) {
    clearRoundtableRejectedMembers(workspaceKey, groupId);
    return;
  }
  patchRoundtableWorkspace(workspaceKey, (current) => ({
    ...current,
    rejectedMembersByGroup: { ...current.rejectedMembersByGroup, [groupId]: rejected },
  }));
}

export function clearRoundtableRejectedMembers(workspaceKey: string, groupId: string): void {
  patchRoundtableWorkspace(workspaceKey, (current) => {
    if (!(groupId in current.rejectedMembersByGroup)) return current;
    const rejectedMembersByGroup = { ...current.rejectedMembersByGroup };
    delete rejectedMembersByGroup[groupId];
    return { ...current, rejectedMembersByGroup };
  });
}

export function startRoundtableSelection(workspaceKey: string): void {
  patchRoundtableWorkspace(workspaceKey, (current) =>
    current.selection.active
      ? current
      : { ...current, selection: { active: true, selectedTaskIds: [] } },
  );
}

export function stopRoundtableSelection(workspaceKey: string): void {
  patchRoundtableWorkspace(workspaceKey, (current) =>
    !current.selection.active && current.selection.selectedTaskIds.length === 0
      ? current
      : { ...current, selection: { active: false, selectedTaskIds: [] } },
  );
}

export function toggleRoundtableSelectionTask(workspaceKey: string, taskId: string): void {
  patchRoundtableWorkspace(workspaceKey, (current) => {
    if (!current.selection.active) return current;
    const exists = current.selection.selectedTaskIds.includes(taskId);
    return {
      ...current,
      selection: {
        active: true,
        selectedTaskIds: exists
          ? current.selection.selectedTaskIds.filter((id) => id !== taskId)
          : [...current.selection.selectedTaskIds, taskId],
      },
    };
  });
}

export function clearRoundtableSelectionDraft(workspaceKey: string): void {
  stopRoundtableSelection(workspaceKey);
}
