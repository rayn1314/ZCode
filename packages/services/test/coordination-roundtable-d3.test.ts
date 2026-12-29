import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CoordinationExecutionIsolationPort,
  CoordinationIntegrationPublic,
  CoordinationIsolationProbe,
  CoordinationIsolationRunInput,
  CoordinationIsolationRunResult,
  CoordinationResourceAdmissionPort,
} from "@zcode/shared";
import { CoordinationDeliveryEngine } from "../src/session-coordination/delivery.js";
import { CoordinationDelegationEngine } from "../src/session-coordination/delegation-engine.js";
import { HumanEscalationNotifier } from "../src/session-coordination/escalation.js";
import { CoordinationIntegrationEngine } from "../src/session-coordination/integration-engine.js";
import { inspectLandingTarget } from "../src/session-coordination/integration-git.js";
import { createLocalResourceAdmissionPort } from "../src/session-coordination/resource-admission.js";
import {
  createSessionCoordinationRuntime,
  type SessionCoordinationRuntime,
} from "../src/session-coordination/runtime.js";
import { createHumanCoordinationService } from "../src/session-coordination/human-service.js";
import { CoordinationToolService } from "../src/session-coordination/tool-service.js";
import { CoordinationWorkOrderEngine } from "../src/session-coordination/work-order-engine.js";
import type {
  CoordinationDelegationRow,
  CoordinationGroupRow,
  CoordinationWorkOrderRow,
} from "../src/session-coordination/repo.js";
import {
  createCoordinationFixture,
  FIXTURE_GROUP_ID,
  FIXTURE_LEADER,
  FIXTURE_NOW,
  type CoordinationTestFixture,
} from "./coordination-test-support.js";

type GateMode = "auto" | "unattributed" | "spawn";

interface D3Harness {
  fixture: CoordinationTestFixture;
  now: { value: number };
  tempDir: string;
  workspacePath: string;
  logRoot: string;
  gateMode: GateMode;
  postMergeFail: boolean;
  runCalls: CoordinationIsolationRunInput[];
  engine: CoordinationWorkOrderEngine;
  delegationEngine: CoordinationDelegationEngine;
  integrationEngine: CoordinationIntegrationEngine;
  tool: CoordinationToolService;
  human: ReturnType<typeof createHumanCoordinationService>;
  runtime: SessionCoordinationRuntime;
  seedGroup(patch?: Record<string, unknown>): Promise<CoordinationGroupRow>;
  freshGroup(): Promise<CoordinationGroupRow>;
  addMember(sessionId: string, branchName: string, at: number): Promise<void>;
  addDelegation(delegationId: string, sessionId: string, at: number): Promise<void>;
  writeCheckConfig(options?: { postMerge?: boolean }): void;
  approveCheckConfig(): Promise<void>;
  tick(): Promise<void>;
  integration(): Promise<CoordinationIntegrationPublic | undefined>;
  dispose(): Promise<void>;
}

function git(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) return { ok: false, stdout: "", stderr: String(result.error) };
  return {
    ok: result.status === 0,
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
  };
}

function gitOk(cwd: string, args: string[]): string {
  const result = git(cwd, args);
  if (!result.ok) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function samePath(left: string, right: string): boolean {
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
}

function initGitRepo(dir: string): { baseCommit: string; defaultBranch: string } {
  mkdirSync(dir, { recursive: true });
  gitOk(dir, ["init", "-q"]);
  gitOk(dir, ["config", "user.email", "roundtable-d3@example.com"]);
  gitOk(dir, ["config", "user.name", "Roundtable D3"]);
  mkdirSync(path.join(dir, ".git", "info"), { recursive: true });
  writeFileSync(path.join(dir, ".git", "info", "exclude"), ".zcode/\n", "utf8");
  writeFileSync(path.join(dir, "README.md"), "roundtable d3 fixture\n", "utf8");
  gitOk(dir, ["add", "."]);
  gitOk(dir, ["commit", "-q", "-m", "init"]);
  return {
    baseCommit: gitOk(dir, ["rev-parse", "HEAD"]),
    defaultBranch: gitOk(dir, ["rev-parse", "--abbrev-ref", "HEAD"]),
  };
}

function createBranchCommit(
  repo: string,
  defaultBranch: string,
  branch: string,
  files: Record<string, string>,
  message: string,
): string {
  gitOk(repo, ["checkout", "-q", "-b", branch, defaultBranch]);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), content, "utf8");
  }
  gitOk(repo, ["add", "."]);
  gitOk(repo, ["commit", "-q", "-m", message]);
  const commit = gitOk(repo, ["rev-parse", "HEAD"]);
  gitOk(repo, ["checkout", "-q", defaultBranch]);
  return commit;
}

function addCommitOnDefaultBranch(
  repo: string,
  defaultBranch: string,
  files: Record<string, string>,
  message: string,
): string {
  gitOk(repo, ["checkout", "-q", defaultBranch]);
  for (const [file, content] of Object.entries(files)) {
    writeFileSync(path.join(repo, file), content, "utf8");
  }
  gitOk(repo, ["add", "."]);
  gitOk(repo, ["commit", "-q", "-m", message]);
  return gitOk(repo, ["rev-parse", "HEAD"]);
}

function exitedResult(
  overrides: Partial<CoordinationIsolationRunResult> = {},
): CoordinationIsolationRunResult {
  return {
    status: "exited",
    exitCode: 0,
    signal: null,
    stdout: "",
    stderr: "",
    processTreeExited: true,
    startedAt: FIXTURE_NOW,
    finishedAt: FIXTURE_NOW,
    ...overrides,
  };
}

function createD3Harness(): D3Harness {
  const fixture = createCoordinationFixture();
  const now = { value: FIXTURE_NOW };
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "zcode-coord-d3-"));
  const workspacePath = path.join(tempDir, "project");
  initGitRepo(workspacePath);
  const leaderWorkspaceRoot = path.join(tempDir, "leader-workspaces");
  const logRoot = path.join(tempDir, "work-orders");
  const runCalls: CoordinationIsolationRunInput[] = [];
  const probe: CoordinationIsolationProbe = { available: true, kind: "bwrap" };
  let gateMode: GateMode = "auto";
  let postMergeFail = false;
  const isolation: CoordinationExecutionIsolationPort = {
    probe: async () => probe,
    run: async (input) => {
      runCalls.push(input);
      if (input.argv[0] === "git") {
        const result = spawnSync("git", input.argv.slice(1), {
          cwd: input.cwd,
          encoding: "utf8",
          windowsHide: true,
          maxBuffer: 32 * 1024 * 1024,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        });
        if (result.error) {
          return exitedResult({
            status: "spawn_failed",
            exitCode: null,
            stderr: String(result.error),
          });
        }
        return exitedResult({
          exitCode: typeof result.status === "number" ? result.status : 1,
          stdout: String(result.stdout ?? ""),
          stderr: String(result.stderr ?? ""),
        });
      }
      if (gateMode === "spawn") {
        return exitedResult({ status: "spawn_failed", exitCode: null, stderr: "spawn failed" });
      }
      if (gateMode === "unattributed") {
        return exitedResult({ exitCode: 1, stderr: "unknown failure without file reference\n" });
      }
      if (postMergeFail && samePath(input.cwd, workspacePath)) {
        return exitedResult({ exitCode: 1, stderr: "postmerge check failed\n" });
      }
      const content = readFileSync(path.join(input.cwd, "a.txt"), "utf8");
      if (content.includes("bad")) {
        return exitedResult({
          exitCode: 1,
          stderr: "a.txt:1:1 error: bad value\nAPI_KEY=super-secret-value\n",
        });
      }
      return exitedResult({ stdout: "ok" });
    },
  };
  const admission: CoordinationResourceAdmissionPort = createLocalResourceAdmissionPort({
    repo: fixture.repo,
    now: () => now.value,
  });
  const engine = new CoordinationWorkOrderEngine({
    repo: fixture.repo,
    coordinationEnabled: () => true,
    executionIsolation: isolation,
    leaderWorkspaceRoot,
    workOrderLogRoot: logRoot,
    probeCacheMs: 0,
    now: () => now.value,
  });
  const humanNotifier = new HumanEscalationNotifier({ repo: fixture.repo, now: () => now.value });
  const watcher = {
    watchWorkspace: vi.fn(),
    getSummary: () => undefined,
    readSessionEvents: vi.fn(async () => []),
    dispose: vi.fn(),
  };
  const agent = { sendConversationCommandV4: vi.fn(async () => ({ status: "accepted" })) };
  const tasks = { resumeTask: vi.fn(async () => undefined) };
  const delivery = new CoordinationDeliveryEngine({
    repo: fixture.repo,
    agent: agent as never,
    tasks: tasks as never,
    human: humanNotifier,
    now: () => now.value,
  });
  const delegationEngine = new CoordinationDelegationEngine({
    repo: fixture.repo,
    delivery,
    agent: agent as never,
    isExecutionAvailable: async () => true,
    now: () => now.value,
  });
  const integrationEngine = new CoordinationIntegrationEngine({
    repo: fixture.repo,
    workOrderEngine: engine,
    delegationEngine,
    coordinationEnabled: () => true,
    now: () => now.value,
  });
  const tool = new CoordinationToolService({
    repo: fixture.repo,
    delivery,
    human: humanNotifier,
    delegationEngine,
    workOrderEngine: engine,
    integrationEngine,
    coordinationEnabled: () => true,
    now: () => now.value,
  });
  const activeSessions = new Set<string>();
  const ownership = {
    taskIndexRepo: {
      listTaskMetas: vi.fn(async () => [...activeSessions].map((taskId) => ({ taskId }))),
    } as never,
    zcodeTaskService: { listDeletedTaskIds: vi.fn(async () => [] as string[]) } as never,
    findActiveOccupancy: (sessionId: string) => fixture.repo.findActiveOccupancy(sessionId),
  };
  const isSessionIndexed = async (_group: unknown, sessionId: string) =>
    activeSessions.has(sessionId);
  const human = createHumanCoordinationService({
    repo: fixture.repo,
    ownership: ownership as never,
    delivery,
    delegationEngine,
    workOrderEngine: engine,
    integrationEngine,
    readSessionSnapshot: async () => null,
    isSessionIndexed,
    coordinationEnabled: true,
    runtimeAvailable: () => true,
    agent: agent as never,
    now: () => now.value,
  });
  const runtime = createSessionCoordinationRuntime({
    repo: fixture.repo,
    watcher: watcher as never,
    delivery,
    human: humanNotifier,
    coordinationEnabled: () => true,
    autoTimers: false,
    now: () => now.value,
    ownerToken: "owner-d3-1",
    workOrder: {
      engine,
      executionIsolation: isolation,
      resourceAdmission: admission,
      leaseTtlMs: 60_000,
      heartbeatIntervalMs: 60_000,
      tempRoot: tempDir,
    },
    integration: { engine: integrationEngine },
  });

  const freshGroup = async () => (await fixture.repo.getGroup(FIXTURE_GROUP_ID))!;
  const h: D3Harness = {
    fixture,
    now,
    tempDir,
    workspacePath,
    logRoot,
    get gateMode() {
      return gateMode;
    },
    set gateMode(value: GateMode) {
      gateMode = value;
    },
    get postMergeFail() {
      return postMergeFail;
    },
    set postMergeFail(value: boolean) {
      postMergeFail = value;
    },
    runCalls,
    engine,
    delegationEngine,
    integrationEngine,
    tool,
    human,
    runtime,
    async seedGroup(patch = {}) {
      await fixture.repo.createGroup({
        groupId: FIXTURE_GROUP_ID,
        title: "圆桌D3",
        workspaceKey: "ws-d3",
        workspacePath,
        leaderSessionId: FIXTURE_LEADER,
        goal: "验证按授权落地与对账",
        mode: "delegated",
        now: FIXTURE_NOW,
      });
      if (Object.keys(patch).length > 0) {
        await fixture.db
          .prepare(`UPDATE coord_groups SET policy_json = ? WHERE group_id = ?`)
          .run(JSON.stringify(patch), FIXTURE_GROUP_ID);
      }
      return freshGroup();
    },
    freshGroup,
    async addMember(sessionId, branchName, at) {
      await fixture.repo.upsertMember(
        FIXTURE_GROUP_ID,
        {
          sessionId,
          branchName,
          state: "active",
          enabled: true,
          origin: "human",
        },
        at,
      );
    },
    async addDelegation(delegationId, sessionId, at) {
      await fixture.repo.createDelegation({
        delegationId,
        groupId: FIXTURE_GROUP_ID,
        sessionId,
        leaderSessionId: FIXTURE_LEADER,
        kind: "assign",
        commandId: `cmd-${delegationId}`,
        idempotencyKey: `idem-${delegationId}`,
        contentPreview: "D3 测试委派",
        now: at,
      });
    },
    writeCheckConfig(options = {}) {
      const dir = path.join(workspacePath, ".zcode");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, "roundtable-checks.json"),
        JSON.stringify(
          {
            version: 1,
            checks: [
              {
                id: "typecheck",
                title: "类型检查",
                argv: ["gate-check"],
                ...(options.postMerge ? { postMerge: true } : {}),
              },
            ],
          },
          null,
          2,
        ),
        "utf8",
      );
    },
    async approveCheckConfig() {
      const group = await freshGroup();
      const status = await engine.getCheckConfigStatusForGroup(group);
      expect(status.currentVersion).toBeTruthy();
      const approved = await engine.approveCheckConfig(
        group,
        status.currentVersion!,
        "D3 测试批准",
      );
      expect(approved.approved).toBe(true);
    },
    async tick() {
      await runtime.renewOnce();
      await runtime.tickOnce();
    },
    async integration() {
      const result = await tool.getIntegration(
        { group: await freshGroup(), callerSessionId: FIXTURE_LEADER, callId: "get-int" },
        {},
      );
      return result.integration;
    },
    async dispose() {
      await runtime.dispose();
      fixture.close();
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Windows 下 git 子进程偶发占用残留目录，不影响测试断言。
      }
    },
  };
  return h;
}

let harness: D3Harness | undefined;

afterEach(async () => {
  if (harness) await harness.dispose();
  harness = undefined;
});

async function tickUntil(
  h: D3Harness,
  predicate: (integration: CoordinationIntegrationPublic | undefined) => boolean,
  attempts = 120,
): Promise<CoordinationIntegrationPublic> {
  for (let index = 0; index < attempts; index += 1) {
    await h.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const current = await h.integration();
    if (current && predicate(current)) return current;
  }
  const latest = await h.integration();
  throw new Error(`tickUntil 超时：${JSON.stringify(latest)}`);
}

async function seedMembers(
  h: D3Harness,
  members: Array<{ sessionId: string; branchName: string; files: Record<string, string> }>,
): Promise<{ defaultBranch: string; commits: Record<string, string> }> {
  const defaultBranch = gitOk(h.workspacePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  await h.seedGroup();
  const commits: Record<string, string> = {};
  let offset = 1;
  for (const member of members) {
    await h.addMember(member.sessionId, member.branchName, h.now.value + offset);
    await h.addDelegation(`del-${member.sessionId}`, member.sessionId, h.now.value + offset);
    commits[member.sessionId] = createBranchCommit(
      h.workspacePath,
      defaultBranch,
      member.branchName,
      member.files,
      `${member.sessionId} work`,
    );
    offset += 1;
  }
  return { defaultBranch, commits };
}

async function preparePendingLanding(
  h: D3Harness,
  options: { postMerge?: boolean } = {},
): Promise<CoordinationIntegrationPublic> {
  h.writeCheckConfig(options);
  await seedMembers(h, [
    { sessionId: "sess-a", branchName: "feat/a", files: { "a.txt": "alpha\n" } },
    { sessionId: "sess-b", branchName: "feat/b", files: { "b.txt": "beta\n" } },
  ]);
  await h.approveCheckConfig();
  return tickUntil(h, (item) => item?.status === "pending_landing");
}

async function authorizeCurrentPlan(
  h: D3Harness,
  integration: CoordinationIntegrationPublic,
): Promise<CoordinationIntegrationPublic> {
  const plan = await h.fixture.repo.getIntegrationPlan(integration.planId);
  expect(plan?.targetBranch).toBeTruthy();
  expect(plan?.baseCommit).toBeTruthy();
  const result = await h.human.authorizeLanding({
    groupId: FIXTURE_GROUP_ID,
    planId: integration.planId,
    planVersion: integration.version,
    targetBranch: plan!.targetBranch!,
    expectedBaseCommit: plan!.baseCommit!,
    rationale: "D3 测试授权落地",
  });
  return result.integration;
}

function landOrders(orders: CoordinationWorkOrderRow[]): CoordinationWorkOrderRow[] {
  return orders.filter((order) => order.kind === "land");
}

describe("圆桌工作台 D3 阶段（按授权落地与对账）", () => {
  it("无集成计划时快照省略 integration 字段", async () => {
    harness = createD3Harness();
    const h = harness;
    await h.seedGroup();
    const snapshot = await h.human.getRoundtableSnapshot({ groupId: FIXTURE_GROUP_ID });
    expect(snapshot.integration).toBeUndefined();
    expect("integration" in snapshot).toBe(false);
  });

  it("未授权停在 pending_landing+authorization_missing；授权绑定计划快照，固定 argv 落地且只落地一次", async () => {
    harness = createD3Harness();
    const h = harness;
    const pending = await preparePendingLanding(h);
    expect(pending.reason).toBe("authorization_missing");
    expect(pending.landing).toMatchObject({
      status: "pending_authorization",
      blockedReason: "authorization_missing",
    });
    const projected = await h.human.getRoundtableSnapshot({ groupId: FIXTURE_GROUP_ID });
    expect(projected.integration).toMatchObject({
      planId: pending.planId,
      version: pending.version,
      status: "pending_landing",
      reason: "authorization_missing",
    });
    expect(projected.integration?.inputs.length).toBeGreaterThan(0);
    expect(projected.integration?.landing?.status).toBe("pending_authorization");
    expect(projected.integration?.candidate?.candidateCommit).toBe(
      pending.candidate?.candidateCommit,
    );
    const plan = (await h.fixture.repo.getIntegrationPlan(pending.planId))!;
    const baseCommit = plan.baseCommit!;
    const targetBranch = plan.targetBranch!;
    const candidateCommit = pending.candidate!.candidateCommit!;
    expect(landOrders(await h.fixture.repo.listWorkOrdersForPlan(pending.planId))).toEqual([]);
    const baseHead = gitOk(h.workspacePath, ["rev-parse", "HEAD"]);
    expect(baseHead).toBe(baseCommit);

    await expect(
      h.human.authorizeLanding({
        groupId: FIXTURE_GROUP_ID,
        planId: pending.planId,
        planVersion: pending.version + 1,
        targetBranch,
        expectedBaseCommit: baseCommit,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      h.human.authorizeLanding({
        groupId: FIXTURE_GROUP_ID,
        planId: pending.planId,
        planVersion: pending.version,
        targetBranch,
        expectedBaseCommit: "0000000",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    const authorization = await h.human.authorizeLanding({
      groupId: FIXTURE_GROUP_ID,
      planId: pending.planId,
      planVersion: pending.version,
      targetBranch,
      expectedBaseCommit: baseCommit,
      operationId: "op-authorize-1",
      rationale: "D3 测试授权落地",
    });
    expect(authorization.integration).toMatchObject({ status: "pending_landing" });
    expect(authorization.integration.landing?.status).toBe("pending_landing");
    expect(authorization.integration.landing?.authorization).toMatchObject({
      targetBranch,
      expectedBaseCommit: baseCommit,
      planVersion: pending.version,
      authVersion: 1,
      authorizedBy: "human",
    });
    const decisionsBeforeReplay = await h.fixture.repo.listDecisions(FIXTURE_GROUP_ID);
    const replayed = await h.human.authorizeLanding({
      groupId: FIXTURE_GROUP_ID,
      planId: pending.planId,
      planVersion: pending.version,
      targetBranch,
      expectedBaseCommit: baseCommit,
      operationId: "op-authorize-1",
      rationale: "D3 测试授权落地",
    });
    expect(replayed.integration.planId).toBe(authorization.integration.planId);
    expect(await h.fixture.repo.listDecisions(FIXTURE_GROUP_ID)).toHaveLength(
      decisionsBeforeReplay.length,
    );
    const decisions = await h.fixture.repo.listDecisions(FIXTURE_GROUP_ID);
    expect(
      decisions.some(
        (row) =>
          row.tool_name === "authorizeLanding" &&
          row.actor_kind === "human_rpc" &&
          row.result_code === "ok",
      ),
    ).toBe(true);

    // 暂停期间不启动新的 land 工单。
    await h.human.pauseGroup({ groupId: FIXTURE_GROUP_ID, rationale: "先暂停集成" });
    await h.tick();
    await h.tick();
    expect(landOrders(await h.fixture.repo.listWorkOrdersForPlan(pending.planId))).toEqual([]);
    expect(gitOk(h.workspacePath, ["rev-parse", "HEAD"])).toBe(baseCommit);
    await h.human.resumeGroup({ groupId: FIXTURE_GROUP_ID, rationale: "恢复集成" });

    const landed = await tickUntil(h, (item) => item?.status === "landed");
    expect(landed.landing).toMatchObject({
      status: "landed",
      beforeCommit: baseCommit,
      afterCommit: candidateCommit,
      attempts: 1,
    });
    expect(landed.landing?.resultCode).toBeUndefined();
    expect(landed.landing?.blockedReason).toBeUndefined();
    expect(gitOk(h.workspacePath, ["rev-parse", "HEAD"])).toBe(candidateCommit);
    expect(gitOk(h.workspacePath, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe(targetBranch);

    const orders = landOrders(await h.fixture.repo.listWorkOrdersForPlan(pending.planId));
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({
      status: "succeeded",
      recipeId: "builtin:land",
      resourcePool: "heavy",
      planId: pending.planId,
      planVersion: pending.version,
      candidateId: pending.candidate!.candidateId,
      executionKey: pending.candidate!.executionKey,
      gateConfigVersion: pending.candidate!.gateConfigVersion,
    });
    const mergeCall = h.runCalls.find(
      (call) =>
        call.argv[0] === "git" && call.argv[1] === "merge" && call.argv.includes(candidateCommit),
    );
    expect(mergeCall?.argv).toEqual([
      "git",
      "merge",
      "--ff-only",
      "--no-overwrite-ignore",
      candidateCommit,
    ]);
    expect(samePath(mergeCall!.cwd, h.workspacePath)).toBe(true);
    expect(mergeCall!.denyNetwork).toBe(true);
    expect(mergeCall!.allowedRoots.some((root) => samePath(root, h.workspacePath))).toBe(true);
    const gateCalls = h.runCalls.filter((call) => call.argv[0] === "gate-check");
    expect(gateCalls.length).toBeGreaterThan(0);
    expect(gateCalls.every((call) => !samePath(call.cwd, h.workspacePath))).toBe(true);

    await h.tick();
    await h.tick();
    expect(landOrders(await h.fixture.repo.listWorkOrdersForPlan(pending.planId))).toHaveLength(1);
    expect(gitOk(h.workspacePath, ["rev-parse", "HEAD"])).toBe(candidateCommit);
    expect((await h.integration())?.status).toBe("landed");
  });

  it("撤回授权、停用与结束圆桌使授权失效为 pending_landing+authorization_stale", async () => {
    harness = createD3Harness();
    const h = harness;
    const pending = await preparePendingLanding(h);
    await authorizeCurrentPlan(h, pending);
    const revoked = await h.human.revokeLandingAuthorization({
      groupId: FIXTURE_GROUP_ID,
      planId: pending.planId,
      rationale: "撤回授权",
    });
    expect(revoked.integration).toMatchObject({
      status: "pending_landing",
      reason: "authorization_stale",
    });
    expect(revoked.integration.landing).toMatchObject({
      status: "pending_landing",
      blockedReason: "authorization_stale",
    });
    expect(revoked.integration.landing?.authorization).toBeUndefined();
    await h.tick();
    await h.tick();
    expect(landOrders(await h.fixture.repo.listWorkOrdersForPlan(pending.planId))).toEqual([]);
    expect((await h.integration())?.reason).toBe("authorization_stale");

    await authorizeCurrentPlan(h, pending);
    await h.human.updateGroup({
      groupId: FIXTURE_GROUP_ID,
      enabled: false,
      rationale: "停用圆桌",
    });
    const afterDisable = await h.human.getIntegrationStatus({ groupId: FIXTURE_GROUP_ID });
    expect(afterDisable.integration).toMatchObject({
      status: "pending_landing",
      reason: "authorization_stale",
    });
    expect(afterDisable.integration?.landing?.blockedReason).toBe("authorization_stale");
    expect(landOrders(await h.fixture.repo.listWorkOrdersForPlan(pending.planId))).toEqual([]);

    await h.human.updateGroup({
      groupId: FIXTURE_GROUP_ID,
      enabled: true,
      rationale: "重新启用圆桌",
    });
    await authorizeCurrentPlan(h, pending);
    await h.human.endGroup({ groupId: FIXTURE_GROUP_ID, rationale: "结束圆桌" });
    const afterEnd = await h.human.getIntegrationStatus({ groupId: FIXTURE_GROUP_ID });
    expect(afterEnd.integration).toMatchObject({
      status: "pending_landing",
      reason: "authorization_stale",
    });
    expect(afterEnd.integration?.landing?.blockedReason).toBe("authorization_stale");
    expect(landOrders(await h.fixture.repo.listWorkOrdersForPlan(pending.planId))).toEqual([]);
  });

  const blockerCases: Array<{
    name: string;
    reason: string;
    setup: (h: D3Harness) => void;
    verify: (h: D3Harness, baseHead: string) => void;
  }> = [
    {
      name: "dirty_worktree",
      reason: "dirty_worktree",
      setup: (h) => writeFileSync(path.join(h.workspacePath, "README.md"), "dirty edit\n", "utf8"),
      verify: (h, baseHead) => {
        expect(readFileSync(path.join(h.workspacePath, "README.md"), "utf8")).toBe("dirty edit\n");
        expect(gitOk(h.workspacePath, ["rev-parse", "HEAD"])).toBe(baseHead);
      },
    },
    {
      name: "untracked_conflict",
      reason: "untracked_conflict",
      setup: (h) => writeFileSync(path.join(h.workspacePath, "a.txt"), "my draft\n", "utf8"),
      verify: (h, baseHead) => {
        expect(readFileSync(path.join(h.workspacePath, "a.txt"), "utf8")).toBe("my draft\n");
        expect(gitOk(h.workspacePath, ["rev-parse", "HEAD"])).toBe(baseHead);
      },
    },
    {
      name: "ignored_conflict",
      reason: "ignored_conflict",
      setup: (h) => {
        writeFileSync(
          path.join(h.workspacePath, ".git", "info", "exclude"),
          ".zcode/\na.txt\n",
          "utf8",
        );
        writeFileSync(path.join(h.workspacePath, "a.txt"), "ignored draft\n", "utf8");
      },
      verify: (h, baseHead) => {
        expect(readFileSync(path.join(h.workspacePath, "a.txt"), "utf8")).toBe("ignored draft\n");
        expect(gitOk(h.workspacePath, ["rev-parse", "HEAD"])).toBe(baseHead);
      },
    },
    {
      name: "target_busy",
      reason: "target_busy",
      setup: (h) =>
        writeFileSync(path.join(h.workspacePath, ".git", "index.lock"), "lock\n", "utf8"),
      verify: (h, baseHead) => {
        expect(gitOk(h.workspacePath, ["rev-parse", "HEAD"])).toBe(baseHead);
        rmSync(path.join(h.workspacePath, ".git", "index.lock"), { force: true });
      },
    },
  ];
  for (const item of blockerCases) {
    it(`前置阻断 ${item.name}：目标引用与草稿保持原样且不启动 land 工单`, async () => {
      harness = createD3Harness();
      const h = harness;
      const pending = await preparePendingLanding(h);
      const baseHead = gitOk(h.workspacePath, ["rev-parse", "HEAD"]);
      item.setup(h);
      await authorizeCurrentPlan(h, pending);
      const blocked = await tickUntil(h, (value) => value?.status === "blocked");
      expect(blocked.reason, item.name).toBe(item.reason);
      expect(blocked.failureKind).toBe("environment");
      expect(blocked.landing).toMatchObject({
        status: "blocked",
        blockedReason: item.reason,
        resultCode: "landing_blocked",
      });
      item.verify(h, baseHead);
      expect(landOrders(await h.fixture.repo.listWorkOrdersForPlan(pending.planId))).toEqual([]);
      expect(
        h.runCalls.some(
          (call) =>
            call.argv[0] === "git" && call.argv[1] === "merge" && call.argv.includes("--ff-only"),
        ),
      ).toBe(false);
    });
  }

  it("目标前移使旧计划与授权失效，不落地也不 reset 目标引用", async () => {
    harness = createD3Harness();
    const h = harness;
    const pending = await preparePendingLanding(h);
    await authorizeCurrentPlan(h, pending);
    const defaultBranch = gitOk(h.workspacePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const movedHead = addCommitOnDefaultBranch(
      h.workspacePath,
      defaultBranch,
      { "base-moved.txt": "moved\n" },
      "advance target before landing",
    );
    const workspace = await h.fixture.repo.getLeaderWorkspace(FIXTURE_GROUP_ID);
    gitOk(workspace!.leaderWorkspacePath, ["fetch", h.workspacePath, defaultBranch]);
    const targetBranch = (await h.fixture.repo.getIntegrationPlan(pending.planId))!.targetBranch!;
    const inspection = await inspectLandingTarget({
      repoRoot: h.workspacePath,
      targetBranch,
      expectedBaseCommit: movedHead,
      candidateCommit: pending.candidate!.candidateCommit!,
      leaderWorkspacePath: workspace!.leaderWorkspacePath,
    });
    expect(inspection.ok).toBe(false);
    expect(inspection.reason).toBe("non_fast_forward");

    await h.tick();
    expect((await h.fixture.repo.getIntegrationPlan(pending.planId))?.status).toBe("stale");
    expect(landOrders(await h.fixture.repo.listWorkOrdersForPlan(pending.planId))).toEqual([]);
    expect(gitOk(h.workspacePath, ["rev-parse", "HEAD"])).toBe(movedHead);
  });

  it("postMerge 检查在目标工作树执行：通过才报 landed，失败报 landed_recheck_failed 且不回滚", async () => {
    harness = createD3Harness();
    const h = harness;
    h.postMergeFail = true;
    const pending = await preparePendingLanding(h, { postMerge: true });
    const candidateCommit = pending.candidate!.candidateCommit!;
    await authorizeCurrentPlan(h, pending);
    const failed = await tickUntil(h, (item) => item?.status === "landed_recheck_failed");
    expect(failed.landing).toMatchObject({
      status: "landed_recheck_failed",
      afterCommit: candidateCommit,
      resultCode: "landing_recheck_failed",
    });
    expect(gitOk(h.workspacePath, ["rev-parse", "HEAD"])).toBe(candidateCommit);
    const postMergeCalls = h.runCalls.filter(
      (call) => call.argv[0] === "gate-check" && samePath(call.cwd, h.workspacePath),
    );
    expect(postMergeCalls).toHaveLength(1);
    const orders = landOrders(await h.fixture.repo.listWorkOrdersForPlan(pending.planId));
    expect(orders).toHaveLength(1);
    expect(orders[0]!.status).toBe("failed");
    expect(JSON.parse(orders[0]!.resultJson ?? "{}")).toMatchObject({
      resultCode: "landing_recheck_failed",
    });
    await h.tick();
    expect((await h.integration())?.status).toBe("landed_recheck_failed");
    await h.dispose();
    harness = undefined;

    harness = createD3Harness();
    const h2 = harness;
    const pending2 = await preparePendingLanding(h2, { postMerge: true });
    await authorizeCurrentPlan(h2, pending2);
    const landed = await tickUntil(h2, (item) => item?.status === "landed");
    expect(landed.landing?.status).toBe("landed");
    expect(gitOk(h2.workspacePath, ["rev-parse", "HEAD"])).toBe(
      pending2.candidate!.candidateCommit,
    );
    expect(
      h2.runCalls.filter(
        (call) => call.argv[0] === "gate-check" && samePath(call.cwd, h2.workspacePath),
      ),
    ).toHaveLength(1);
  }, 60_000);

  it("执行器失联先对账：HEAD 等于候选记 landed（或复核失败），否则 outcome_unknown，不重复落地", async () => {
    harness = createD3Harness();
    const h = harness;
    const pending = await preparePendingLanding(h);
    await authorizeCurrentPlan(h, pending);
    const group = await h.freshGroup();
    await h.integrationEngine.tickGroup(group, h.now.value + 100);
    const orders = landOrders(await h.fixture.repo.listWorkOrdersForPlan(pending.planId));
    expect(orders).toHaveLength(1);
    expect(orders[0]!.status).toBe("queued");
    await h.fixture.repo.setWorkOrderStatus({
      workOrderId: orders[0]!.workOrderId,
      status: "needs_review",
      waitingReason: "executor_lost",
      resultCode: null,
      finishedAt: h.now.value + 101,
    });
    await h.integrationEngine.tickGroup(await h.freshGroup(), h.now.value + 102);
    const unknown = await h.integration();
    expect(unknown).toMatchObject({
      status: "blocked",
      reason: "outcome_unknown",
      failureKind: "unknown",
    });
    expect(unknown?.landing).toMatchObject({
      status: "needs_review",
      blockedReason: "outcome_unknown",
      resultCode: "landing_unknown",
    });
    expect(gitOk(h.workspacePath, ["rev-parse", "HEAD"])).toBe(
      (await h.fixture.repo.getIntegrationPlan(pending.planId))!.baseCommit,
    );
    await h.integrationEngine.tickGroup(await h.freshGroup(), h.now.value + 103);
    expect(landOrders(await h.fixture.repo.listWorkOrdersForPlan(pending.planId))).toHaveLength(1);
    expect((await h.integration())?.status).toBe("blocked");
    await h.dispose();
    harness = undefined;

    // 落地后回执前失联：目标 HEAD 已是候选，对账收口为 landed。
    harness = createD3Harness();
    const h2 = harness;
    const pending2 = await preparePendingLanding(h2);
    const candidateCommit = pending2.candidate!.candidateCommit!;
    await authorizeCurrentPlan(h2, pending2);
    await h2.integrationEngine.tickGroup(await h2.freshGroup(), h2.now.value + 100);
    const order2 = landOrders(await h2.fixture.repo.listWorkOrdersForPlan(pending2.planId))[0]!;
    gitOk(h2.workspacePath, ["merge", "--ff-only", "--no-overwrite-ignore", candidateCommit]);
    await h2.fixture.repo.setWorkOrderStatus({
      workOrderId: order2.workOrderId,
      status: "needs_review",
      waitingReason: "executor_lost",
      resultCode: null,
      finishedAt: h2.now.value + 101,
    });
    await h2.integrationEngine.tickGroup(await h2.freshGroup(), h2.now.value + 102);
    const recovered = await h2.integration();
    expect(recovered).toMatchObject({ status: "landed" });
    expect(recovered?.landing).toMatchObject({
      status: "landed",
      beforeCommit: (await h2.fixture.repo.getIntegrationPlan(pending2.planId))!.baseCommit,
      afterCommit: candidateCommit,
    });
    await h2.integrationEngine.tickGroup(await h2.freshGroup(), h2.now.value + 103);
    expect(landOrders(await h2.fixture.repo.listWorkOrdersForPlan(pending2.planId))).toHaveLength(
      1,
    );
  }, 60_000);

  it("人类决策可要求返修或接受冲突建议，取消集成保留审计且模型无授权入口", async () => {
    harness = createD3Harness();
    const h = harness;
    h.writeCheckConfig();
    await seedMembers(h, [
      { sessionId: "sess-a", branchName: "feat/a", files: { "shared.txt": "from-a\n" } },
      { sessionId: "sess-b", branchName: "feat/b", files: { "shared.txt": "from-b\n" } },
    ]);
    await h.approveCheckConfig();
    const conflict = await tickUntil(h, (item) => item?.status === "merge_conflict");
    expect(conflict.inputs.find((item) => item.status === "conflict")?.sessionId).toBe("sess-b");

    const decide = await h.human.submitIntegrationDecision({
      groupId: FIXTURE_GROUP_ID,
      planId: conflict.planId,
      decision: "request_rework",
      note: "请把冲突文件改成合并结果",
      operationId: "op-decision-rework",
      rationale: "人类决策返修",
    });
    expect(decide.integration).toMatchObject({
      status: "rework_pending",
      reason: "merge_conflict",
      failureKind: "code",
    });
    expect(decide.integration.reworkDelegationId).toBeTruthy();
    expect(decide.integration.candidate).toMatchObject({
      status: "failed",
      failureKind: "code",
    });
    expect(decide.integration.inputs.find((item) => item.sessionId === "sess-b")?.status).toBe(
      "rework_required",
    );
    const delegations: CoordinationDelegationRow[] =
      await h.fixture.repo.listDelegations(FIXTURE_GROUP_ID);
    const decisionDelegation = delegations.find((row) =>
      row.idempotencyKey.startsWith(`integration:decision:${conflict.planId}:`),
    );
    expect(decisionDelegation).toMatchObject({
      sessionId: "sess-b",
      kind: "followup",
    });
    expect(JSON.parse(decisionDelegation!.requirementJson ?? "{}")).toMatchObject({
      kind: "code",
    });
    expect(decisionDelegation!.contentPreview).toContain(
      "人类决策要求返修：请把冲突文件改成合并结果",
    );

    const cancelled = await h.human.cancelIntegration({
      groupId: FIXTURE_GROUP_ID,
      planId: conflict.planId,
      operationId: "op-cancel-1",
      rationale: "人类取消集成",
    });
    expect(cancelled.integration).toMatchObject({ status: "cancelled" });
    expect(cancelled.integration.reason).toBeUndefined();
    expect(cancelled.integration.candidate?.status).toBe("invalidated");
    const cancelledReplay = await h.human.cancelIntegration({
      groupId: FIXTURE_GROUP_ID,
      planId: conflict.planId,
      operationId: "op-cancel-1",
      rationale: "人类取消集成",
    });
    expect(cancelledReplay.integration.status).toBe("cancelled");
    const decisions = await h.fixture.repo.listDecisions(FIXTURE_GROUP_ID);
    expect(decisions.filter((row) => row.tool_name === "submitIntegrationDecision").length).toBe(1);
    expect(decisions.filter((row) => row.tool_name === "cancelIntegration").length).toBe(1);
    await h.dispose();
    harness = undefined;

    // accept_recommendation：受管副本内解决冲突并提交后，人类接受建议继续集成。
    harness = createD3Harness();
    const h2 = harness;
    h2.writeCheckConfig();
    await seedMembers(h2, [
      { sessionId: "sess-a", branchName: "feat/a", files: { "shared.txt": "from-a\n" } },
      { sessionId: "sess-b", branchName: "feat/b", files: { "shared.txt": "from-b\n" } },
    ]);
    await h2.approveCheckConfig();
    const conflict2 = await tickUntil(h2, (item) => item?.status === "merge_conflict");
    const workspace = (await h2.fixture.repo.getLeaderWorkspace(FIXTURE_GROUP_ID))!;
    writeFileSync(
      path.join(workspace.leaderWorkspacePath, "shared.txt"),
      "merged-by-human\n",
      "utf8",
    );
    gitOk(workspace.leaderWorkspacePath, ["add", "shared.txt"]);
    const accepted = await h2.human.submitIntegrationDecision({
      groupId: FIXTURE_GROUP_ID,
      planId: conflict2.planId,
      decision: "accept_recommendation",
      note: "接受人工合并结果",
      rationale: "人类接受建议",
    });
    expect(accepted.integration).toMatchObject({
      status: "merging",
    });
    expect(accepted.integration.reason).toBeUndefined();
    expect(accepted.integration.inputs.find((item) => item.status === "conflict")).toBeUndefined();
    expect(accepted.integration.inputs.find((item) => item.sessionId === "sess-b")).toMatchObject({
      status: "merged",
    });
    expect(accepted.integration.candidate).toMatchObject({
      status: "building",
      conflictPaths: [],
    });
  });
});
