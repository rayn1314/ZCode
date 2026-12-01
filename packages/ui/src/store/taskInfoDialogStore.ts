// 「对话信息」弹窗的单例请求 store。
//
// 三个入口（列表右键、分组右键、项目头部「更多」）来自不同 React 子树，弹窗统一由
// RootShell 的宿主渲染，菜单只写请求。路径不在 store 里缓存：弹窗打开后按请求重新读取。
import type { ZCodeProvider } from "@zcode/shared";
import { create } from "zustand";

export interface TaskInfoDialogRequest {
  taskId: string;
  title?: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  /** 只有原生日志路径需要 provider 提示；未知时由服务端结果回填。 */
  provider?: ZCodeProvider | null;
}

interface TaskInfoDialogState {
  pending: TaskInfoDialogRequest | null;
  open(request: TaskInfoDialogRequest): void;
  close(): void;
}

export const useTaskInfoDialogStore = create<TaskInfoDialogState>((set) => ({
  pending: null,
  open: (request) => set({ pending: request }),
  close: () => set({ pending: null }),
}));
