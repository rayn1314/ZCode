import { describe, expect, it } from "vitest";
import { buildRemoteHostWorkspaceIdentity } from "@zcode/shared";
import {
  findAutomationWorkspaceOptionByKey,
  findAutomationWorkspaceOptionForWorkspace,
  reconcileAutomationWorkspaceSelectionKey,
  resolveAutomationWorkspaceSelectionKey,
  type AutomationWorkspaceOption,
} from "@/settings/automationWorkspaceOptions.js";

const REMOTE_HOST_ID = "remote:ssh:host-1.example:22:zcode";
const REMOTE_ROOT = "/srv/app";

const localProject: AutomationWorkspaceOption = {
  projectId: "local-project",
  hostId: "local",
  workspacePath: "E:/local",
  label: "local",
};

const remoteProject: AutomationWorkspaceOption = {
  projectId: "remote-project",
  hostId: REMOTE_HOST_ID,
  workspacePath: REMOTE_ROOT,
  workspaceIdentity: buildRemoteHostWorkspaceIdentity(REMOTE_HOST_ID, REMOTE_ROOT),
  label: "remote",
};

const options = [localProject, remoteProject];

describe("automation workspace selection reconcile", () => {
  it("backfills the remote candidate for a persisted remote row", () => {
    // 行上固化了 (hostId, projectId)，编辑页按同一选择键命中候选，标签就能用项目名。
    const key = resolveAutomationWorkspaceSelectionKey({
      projectId: remoteProject.projectId,
      hostId: remoteProject.hostId,
      workspacePath: REMOTE_ROOT,
      workspaceIdentity: remoteProject.workspaceIdentity,
    });
    expect(findAutomationWorkspaceOptionByKey(options, key)).toBe(remoteProject);
  });

  it("finds the same candidate for a legacy row without projectId/hostId", () => {
    expect(
      findAutomationWorkspaceOptionForWorkspace(options, {
        workspacePath: REMOTE_ROOT,
        workspaceIdentity: remoteProject.workspaceIdentity,
      }),
    ).toBe(remoteProject);
  });
  it("keeps a still-valid current selection", () => {
    expect(
      reconcileAutomationWorkspaceSelectionKey(
        options,
        resolveAutomationWorkspaceSelectionKey(remoteProject),
        { workspacePath: "E:/local" },
        "none",
      ),
    ).toBe(resolveAutomationWorkspaceSelectionKey(remoteProject));
  });

  it("keeps the preferred remote workspace even though its selection key is projectId-based", () => {
    // 首选标识只有 path + identity，候选键是 [hostId, projectId]；按 workspace 匹配才能保留。
    expect(
      reconcileAutomationWorkspaceSelectionKey(
        options,
        null,
        {
          workspacePath: REMOTE_ROOT,
          workspaceIdentity: remoteProject.workspaceIdentity,
        },
        "none",
      ),
    ).toBe(resolveAutomationWorkspaceSelectionKey(remoteProject));
  });

  it("never silently falls back to the first local project when the preferred target is missing", () => {
    // RWS-013 P0：远端 tab 的 workspace 不在候选里时，旧实现回落到 options[0]（第一个本地项目），
    // 新建任务的目标被静默改写。automation 表单要求明确置空，让提交被禁用。
    expect(
      reconcileAutomationWorkspaceSelectionKey(
        options,
        null,
        { workspacePath: "/unopened/remote", workspaceIdentity: "ssh://other/repo" },
        "none",
      ),
    ).toBeNull();
  });

  it("still offers the first candidate for pickers where any candidate is an acceptable target", () => {
    expect(reconcileAutomationWorkspaceSelectionKey(options, null, undefined)).toBe(
      resolveAutomationWorkspaceSelectionKey(localProject),
    );
  });

  it("returns null when there are no candidates at all", () => {
    expect(reconcileAutomationWorkspaceSelectionKey([], null, undefined)).toBeNull();
    expect(reconcileAutomationWorkspaceSelectionKey([], null, undefined, "none")).toBeNull();
  });
});
