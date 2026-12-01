import { afterEach, describe, expect, it } from "vitest";
import { toInfoRowState } from "@/TaskInfoDialog.js";
import { useTaskInfoDialogStore } from "@/store/taskInfoDialogStore.js";

describe("taskInfoDialogStore", () => {
  afterEach(() => {
    useTaskInfoDialogStore.setState(useTaskInfoDialogStore.getInitialState(), true);
  });

  it("打开后保留请求，关闭即清空", () => {
    const request = { taskId: "session-1", title: "标题", workspacePath: "/tmp/ws" };

    useTaskInfoDialogStore.getState().open(request);

    expect(useTaskInfoDialogStore.getState().pending).toEqual(request);
    useTaskInfoDialogStore.getState().close();
    expect(useTaskInfoDialogStore.getState().pending).toBeNull();
  });

  it("保留 workspaceIdentity 与 provider，供弹窗定位目标会话", () => {
    const request = {
      taskId: "session-remote",
      workspacePath: "/srv/app",
      workspaceIdentity: "remote:ssh:cloud-115:/srv/app",
      provider: "glm" as const,
    };

    useTaskInfoDialogStore.getState().open(request);

    expect(useTaskInfoDialogStore.getState().pending).toEqual(request);
  });
});

describe("toInfoRowState", () => {
  it("读取中优先于路径与错误，不闪错误文案", () => {
    expect(toInfoRowState({ loading: true, path: "/tmp/a", error: "boom" })).toEqual({
      status: "loading",
    });
  });

  it("失败优先于空值，避免把读取失败说成不可用", () => {
    expect(toInfoRowState({ loading: false, path: null, error: "boom" })).toEqual({
      status: "error",
    });
  });

  it("路径为空记作不可用，有路径才可复制", () => {
    expect(toInfoRowState({ loading: false, path: null, error: null })).toEqual({
      status: "unavailable",
    });
    expect(toInfoRowState({ loading: false, path: "/tmp/a", error: null })).toEqual({
      status: "ready",
      value: "/tmp/a",
    });
  });
});
