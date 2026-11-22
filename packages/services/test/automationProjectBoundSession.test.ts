import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildRemoteHostWorkspaceIdentity } from "@zcode/shared";
import { AutomationRepo } from "../src/session/automationRepo.js";
import {
  AutomationService,
  type PrepareProjectExecutionTarget,
} from "../src/session/automationService.js";
import { sealDataRoot, type SealedDataRoot } from "./helpers/sealedDataRoot.js";

const REMOTE_HOST_ID = "remote:ssh:bound-host.example:22:zcode";
const REMOTE_ROOT = "/srv/bound-app";
const REMOTE_IDENTITY = buildRemoteHostWorkspaceIdentity(REMOTE_HOST_ID, REMOTE_ROOT);

/**
 * 目标项目与绑定会话共存（见 spec/automation-project-bound-session.md）：
 * 绑定会话时执行落点只由 targetTaskId 决定，项目解析不得阻断创建。
 */
describe("automation 目标项目 + 绑定会话", () => {
  const sealedRoots: SealedDataRoot[] = [];
  const repos: AutomationRepo[] = [];

  afterEach(async () => {
    for (const repo of repos.splice(0).reverse()) repo.close();
    for (const sealed of sealedRoots.splice(0).reverse()) {
      await sealed[Symbol.asyncDispose]();
    }
  });

  async function createSealedRepo(prefix: string) {
    const sealed = await sealDataRoot(prefix);
    sealedRoots.push(sealed);
    const repo = new AutomationRepo(join(sealed.baseDir, "tasks-index.sqlite"));
    repos.push(repo);
    return repo;
  }

  it("skips project preparation and derives hostId from the remote identity", async () => {
    const repo = await createSealedRepo("zcode-automation-bound-remote-");
    const calls: Array<{ projectId: string; target?: PrepareProjectExecutionTarget }> = [];
    const service = new AutomationService(repo, async (projectId, target) => {
      calls.push({ projectId, target });
      return {
        projectId,
        hostId: REMOTE_HOST_ID,
        workspacePath: "/unexpected/prepared-root",
        additionalDirectories: [],
      };
    });

    const created = await service.create({
      projectId: "remote-project",
      targetTaskId: "task-bound-1",
      title: "绑定远端会话",
      cronExpr: "0 9 * * *",
      prompt: "继续巡检",
      workspacePath: REMOTE_ROOT,
      workspaceIdentity: REMOTE_IDENTITY,
      additionalDirectories: ["/srv/extra"],
      recurring: true,
    });

    // 项目解析会因主目录缺失 / Host 离线失败，绑定会话路径必须完全不依赖它。
    expect(calls).toHaveLength(0);
    expect(created).toMatchObject({
      projectId: "remote-project",
      targetTaskId: "task-bound-1",
      hostId: REMOTE_HOST_ID,
      workspacePath: REMOTE_ROOT,
      workspaceIdentity: REMOTE_IDENTITY,
      additionalDirectories: ["/srv/extra"],
    });

    const reloaded = await service.get(created.automationId, {
      workspacePath: REMOTE_ROOT,
      workspaceIdentity: REMOTE_IDENTITY,
    });
    expect(reloaded).toMatchObject({
      projectId: "remote-project",
      targetTaskId: "task-bound-1",
      hostId: REMOTE_HOST_ID,
      workspacePath: REMOTE_ROOT,
      workspaceIdentity: REMOTE_IDENTITY,
      additionalDirectories: ["/srv/extra"],
    });
  });

  it("falls back to hostId local when there is no workspace identity", async () => {
    const repo = await createSealedRepo("zcode-automation-bound-local-");
    const service = new AutomationService(repo, () => {
      throw new Error("prepareProjectExecution 不应被调用");
    });

    const created = await service.create({
      projectId: "local-project",
      targetTaskId: "task-local-1",
      title: "绑定本机会话",
      cronExpr: "0 9 * * *",
      prompt: "继续本机巡检",
      workspacePath: "/work/local-bound",
      recurring: true,
    });

    expect(created.hostId).toBe("local");
    expect(created.workspaceIdentity).toBeUndefined();
    expect(created.workspacePath).toBe("/work/local-bound");
  });

  it("still prepares and overrides the workspace when no session is bound", async () => {
    const repo = await createSealedRepo("zcode-automation-unbound-project-");
    const calls: string[] = [];
    const service = new AutomationService(repo, async (projectId) => {
      calls.push(projectId);
      return {
        projectId,
        hostId: "local",
        workspacePath: "/prepared/root",
        additionalDirectories: [],
      };
    });

    const created = await service.create({
      projectId: "local-project",
      title: "未绑定会话",
      cronExpr: "0 9 * * *",
      prompt: "新建会话巡检",
      workspacePath: "/caller/input",
      recurring: true,
    });

    expect(calls).toEqual(["local-project"]);
    // 未绑定路径仍以项目解析快照为准，调用方给的路径被覆盖。
    expect(created.workspacePath).toBe("/prepared/root");
    expect(created.targetTaskId).toBeUndefined();
  });

  it("requires project preparation when no session is bound and no resolver is injected", async () => {
    const repo = await createSealedRepo("zcode-automation-unbound-missing-");
    const service = new AutomationService(repo);

    await expect(
      service.create({
        projectId: "local-project",
        title: "未绑定会话",
        cronExpr: "0 9 * * *",
        prompt: "新建会话巡检",
        workspacePath: "/caller/input",
        recurring: true,
      }),
    ).rejects.toThrow("project.creation-unavailable");
  });
});
