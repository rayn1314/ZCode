import { afterEach, describe, expect, it } from "vitest";
import { useAutomationManagementStore } from "@/store/automationManagementStore.js";

describe("automationManagementStore pendingCreateTarget", () => {
  afterEach(() => {
    useAutomationManagementStore.setState(useAutomationManagementStore.getInitialState(), true);
  });

  it("设置后消费一次并清空，第二次消费得到 null", () => {
    const target = { taskId: "session-1", workspacePath: "/tmp/ws" };
    useAutomationManagementStore.getState().setPendingCreateTarget(target);

    expect(useAutomationManagementStore.getState().pendingCreateTarget).toEqual(target);
    expect(useAutomationManagementStore.getState().consumePendingCreateTarget()).toEqual(target);
    expect(useAutomationManagementStore.getState().pendingCreateTarget).toBeNull();
    expect(useAutomationManagementStore.getState().consumePendingCreateTarget()).toBeNull();
  });

  it("保留 workspaceIdentity，供创建页定位目标项目", () => {
    const target = {
      taskId: "session-remote",
      workspacePath: "/srv/app",
      workspaceIdentity: "remote:ssh:cloud-115:/srv/app",
    };
    useAutomationManagementStore.getState().setPendingCreateTarget(target);

    expect(useAutomationManagementStore.getState().consumePendingCreateTarget()).toEqual(target);
  });

  it("携带会话标题，创建页据此预填默认标题", () => {
    const target = {
      taskId: "session-1",
      workspacePath: "/tmp/ws",
      title: "修复登录页跳转",
    };
    useAutomationManagementStore.getState().setPendingCreateTarget(target);

    expect(useAutomationManagementStore.getState().consumePendingCreateTarget()).toEqual(target);
  });
});
