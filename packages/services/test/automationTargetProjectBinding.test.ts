import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildRemoteHostWorkspaceIdentity } from "@zcode/shared";
import { AutomationRepo } from "../src/session/automationRepo.js";
import {
  AutomationService,
  resolveAutomationProjectHostId,
  type PrepareProjectExecutionTarget,
} from "../src/session/automationService.js";
import { sealDataRoot, type SealedDataRoot } from "./helpers/sealedDataRoot.js";

const REMOTE_HOST_ID = "remote:ssh:host-1.example:22:zcode";
const REMOTE_ROOT = "/srv/app";
const REMOTE_IDENTITY = buildRemoteHostWorkspaceIdentity(REMOTE_HOST_ID, REMOTE_ROOT);

/**
 * 远端目标的 automation 必须绑定**目标 Host 自己的**项目 id：
 * - Host 归属只从 `workspaceIdentity` 用统一解析工具取，不手写字符串切分；
 * - 落库 `project_id`/`host_id` 可回读；
 * - 快照不能像旧实现那样把远端行改写成「本机 + 丢失 identity」。
 */
describe("automation 目标项目绑定", () => {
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

  it("resolves the host from workspaceIdentity and never guesses local", () => {
    expect(resolveAutomationProjectHostId({ workspaceIdentity: REMOTE_IDENTITY })).toBe(
      REMOTE_HOST_ID,
    );
    expect(resolveAutomationProjectHostId({ workspaceIdentity: undefined })).toBe("local");
    // 普通 SSH 身份没有 sourceServerId 段，仍解析出完整 hostId，而不是回落 local。
    expect(
      resolveAutomationProjectHostId({ workspaceIdentity: "remote:server:cloud-1:/srv/app" }),
    ).toBe("remote:server:cloud-1");
  });

  it("passes the target identity to prepareProjectExecution and persists the remote project", async () => {
    const repo = await createSealedRepo("zcode-automation-remote-project-");
    const calls: Array<{ projectId: string; target?: PrepareProjectExecutionTarget }> = [];
    const service = new AutomationService(repo, async (projectId, target) => {
      calls.push({ projectId, target });
      return {
        projectId,
        hostId: REMOTE_HOST_ID,
        workspacePath: REMOTE_ROOT,
        workspaceIdentity: REMOTE_IDENTITY,
        additionalDirectories: [],
      };
    });

    const created = await service.create({
      projectId: "remote-project",
      title: "远端项目巡检",
      cronExpr: "0 9 * * *",
      prompt: "检查远端构建",
      workspacePath: REMOTE_ROOT,
      workspaceIdentity: REMOTE_IDENTITY,
      recurring: true,
    });

    expect(calls).toEqual([
      { projectId: "remote-project", target: { workspaceIdentity: REMOTE_IDENTITY } },
    ]);
    // 旧实现会把这三项改写成「本机 + 空 identity / 不存在的路径」。
    expect(created.projectId).toBe("remote-project");
    expect(created.hostId).toBe(REMOTE_HOST_ID);
    expect(created.workspaceIdentity).toBe(REMOTE_IDENTITY);

    const reloaded = await service.get(created.automationId, {
      workspacePath: REMOTE_ROOT,
      workspaceIdentity: REMOTE_IDENTITY,
    });
    expect(reloaded).toMatchObject({
      projectId: "remote-project",
      hostId: REMOTE_HOST_ID,
      workspacePath: REMOTE_ROOT,
      workspaceIdentity: REMOTE_IDENTITY,
    });
  });

  it("keeps local project creation without inventing an identity", async () => {
    const repo = await createSealedRepo("zcode-automation-local-project-");
    const targets: Array<PrepareProjectExecutionTarget | undefined> = [];
    const service = new AutomationService(repo, async (projectId, target) => {
      targets.push(target);
      return {
        projectId,
        hostId: "local",
        workspacePath: "/work/local",
        additionalDirectories: [],
      };
    });

    const created = await service.create({
      projectId: "local-project",
      title: "本机巡检",
      cronExpr: "0 9 * * *",
      prompt: "检查本机构建",
      workspacePath: "/work/local",
      recurring: true,
    });

    expect(targets).toEqual([undefined]);
    expect(created.projectId).toBe("local-project");
    expect(created.hostId).toBe("local");
    expect(created.workspaceIdentity).toBeUndefined();
  });

  it("keeps the caller remote identity when the execution snapshot omits it", async () => {
    // Source Server 的 ownerHostId 就是目标 hostId，prepareProjectExecution 可能只返回目录而不带 identity；
    // 调用方传入的远端身份不能被 undefined 覆盖成裸路径行。
    const repo = await createSealedRepo("zcode-automation-self-host-");
    const service = new AutomationService(repo, async (projectId) => ({
      projectId,
      hostId: REMOTE_HOST_ID,
      workspacePath: REMOTE_ROOT,
      additionalDirectories: [],
    }));

    const created = await service.create({
      projectId: "self-host-project",
      title: "云机项目巡检",
      cronExpr: "0 9 * * *",
      prompt: "检查云机构建",
      workspacePath: REMOTE_ROOT,
      workspaceIdentity: REMOTE_IDENTITY,
      recurring: true,
    });

    expect(created).toMatchObject({
      projectId: "self-host-project",
      hostId: REMOTE_HOST_ID,
      workspacePath: REMOTE_ROOT,
      workspaceIdentity: REMOTE_IDENTITY,
      workspaceKey: REMOTE_IDENTITY,
      locationKind: "remote",
    });
    const reloaded = await service.get(created.automationId, {
      workspacePath: REMOTE_ROOT,
      workspaceIdentity: REMOTE_IDENTITY,
    });
    expect(reloaded?.workspaceKey).toBe(REMOTE_IDENTITY);
  });
});
