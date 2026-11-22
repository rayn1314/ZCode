// 「子智能体配置」弹窗的单例请求 store。
//
// 触发入口在任务右键菜单（侧栏深处处），弹窗由一个侧栏级宿主渲染；两者不在同一条 React
// 子树里，按 workspaceKey 传请求（与 modelTrajectoryStore 同一模式），避免多窗口/多 workspace
// 实例互相串开。
import { create } from "zustand";
import { shouldExposeE2EStoreBridge } from "@/lib/e2eStoreBridge.js";

export interface SessionSubagentConfigDialogRequest {
  requestId: number;
  /** 发起请求的侧栏实例所属 workspace（窗口级匹配键）。 */
  ownerWorkspaceKey: string;
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  title?: string | null;
}

interface SessionSubagentConfigDialogState {
  pending: SessionSubagentConfigDialogRequest | null;
  open(request: Omit<SessionSubagentConfigDialogRequest, "requestId">): void;
  close(): void;
}

let nextRequestId = 1;

export const useSessionSubagentConfigDialogStore = create<SessionSubagentConfigDialogState>(
  (set) => ({
    pending: null,
    open: (request) => set({ pending: { ...request, requestId: nextRequestId++ } }),
    close: () => set({ pending: null }),
  }),
);

declare global {
  interface Window {
    __zcodeSessionSubagentConfigDialogStoreE2E?: typeof useSessionSubagentConfigDialogStore;
  }
}

if (shouldExposeE2EStoreBridge() && typeof window !== "undefined") {
  window.__zcodeSessionSubagentConfigDialogStoreE2E = useSessionSubagentConfigDialogStore;
}
