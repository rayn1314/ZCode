import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  coordRequestWorkOrderInputSchema,
  type CoordinationExecutionIsolationPort,
  type CoordinationIntegrationPublic,
  type CoordinationIsolationProbe,
  type CoordinationIsolationRunInput,
  type CoordinationIsolationRunResult,
  type CoordinationResourceAdmissionPort,
} from "@zcode/shared";
import { applyCoordinationRoundtableDIntegrationMigration } from "../src/session/tasksDatabase/coordination-schema-v17.js";
import { CoordinationDeliveryEngine } from "../src/session-coordination/delivery.js";
import { HumanEscalationNotifier } from "../src/session-coordination/escalation.js";
import { computeIntegrationExecutionKey } from "../src/session-coordination/integration-contracts.js";
import { CoordinationIntegrationEngine } from "../src/session-coordination/integration-engine.js";
import { createLocalResourceAdmissionPort } from "../src/session-coordination/resource-admission.js";
import {
  createSessionCoordinationRuntime,
  type SessionCoordinationRuntime,
} from "../src/session-coordination/runtime.js";
import { CoordinationToolService } from "../src/session-coordination/tool-service.js";
import { CoordinationWorkOrderEngine } from "../src/session-coordination/work-order-engine.js";
import type { CoordinationGroupRow } from "../src/session-coordination/repo.js";
import {
  createCoordinationFixture,
  FIXTURE_GROUP_ID,
  FIXTURE_LEADER,
  FIXTURE_NOW,
  type CoordinationTestFixture,
} from "./coordination-test-support.js";

interface D1Harness {
  fixture: CoordinationTestFixture;
  now: { value: number };
  tempDir: string;
  workspacePath: string;
  leaderWorkspaceRoot: string;
  logRoot: string;
  runCalls: CoordinationIsolationRunInput[];
  engine: CoordinationWorkOrderEngine;
  integrationEngine: CoordinationIntegrationEngine;
  tool: CoordinationToolService;
  runtime: SessionCoordinationRuntime;
  seedGroup(): Promise<CoordinationGroupRow>;
  freshGroup(): Promise<CoordinationGroupRow>;
  addMember(sessionId: string, branchName: string | null, at: number): Promise<void>;
  addDelegation(input: {
    delegationId: string;
    sessionId: string;
    dependsOn: string[] | null;
    at: number;
  }): Promise<void>;
  writeCheckConfig(version?: number): void;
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
  if (result.error) {
    return { ok: false, stdout: "", stderr: String(result.error) };
  }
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

function initGitRepo(dir: string): { baseCommit: string; defaultBranch: string } {
  mkdirSync(dir, { recursive: true });
  gitOk(dir, ["init", "-q"]);
  gitOk(dir, ["config", "user.email", "roundtable-d1@example.com"]);
  gitOk(dir, ["config", "user.name", "Roundtable D1"]);
  mkdirSync(path.join(dir, ".git", "info"), { recursive: true });
  writeFileSync(path.join(dir, ".git", "info", "exclude"), ".zcode/\n", "utf8");
  writeFileSync(path.join(dir, "README.md"), "roundtable d1 fixture\n", "utf8");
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

function addCommitOnBranch(
  repo: string,
  defaultBranch: string,
  branch: string,
  files: Record<string, string>,
  message: string,
): string {
  gitOk(repo, ["checkout", "-q", branch]);
  for (const [file, content] of Object.entries(files)) {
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

/** 测试用隔离端口：真实执行 git argv，其他命令直接成功，不触碰宿主隔离环境。 */
function runIsolationCommand(input: CoordinationIsolationRunInput): CoordinationIsolationRunResult {
  if (input.argv[0] !== "git") {
    return exitedResult({ stdout: "ok" });
  }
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

function createD1Harness(): D1Harness {
  const fixture = createCoordinationFixture();
  const now = { value: FIXTURE_NOW };
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "zcode-coord-d1-"));
  const workspacePath = path.join(tempDir, "project");
  initGitRepo(workspacePath);
  const leaderWorkspaceRoot = path.join(tempDir, "leader-workspaces");
  const logRoot = path.join(tempDir, "work-orders");
  const runCalls: CoordinationIsolationRunInput[] = [];
  const probe: CoordinationIsolationProbe = { available: true, kind: "bwrap" };
  const isolation: CoordinationExecutionIsolationPort = {
    probe: async () => probe,
    run: async (input) => {
      runCalls.push(input);
      return runIsolationCommand(input);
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
  const integrationEngine = new CoordinationIntegrationEngine({
    repo: fixture.repo,
    workOrderEngine: engine,
    coordinationEnabled: () => true,
    now: () => now.value,
  });
  const human = new HumanEscalationNotifier({ repo: fixture.repo, now: () => now.value });
  const watcher = {
    watchWorkspace: vi.fn(),
    getSummary: () => undefined,
    readSessionEvents: vi.fn(async () => []),
    dispose: vi.fn(),
  };
  const agent = {
    sendConversationCommandV4: vi.fn(async () => ({ status: "accepted" })),
  };
  const tasks = { resumeTask: vi.fn(async () => undefined) };
  const delivery = new CoordinationDeliveryEngine({
    repo: fixture.repo,
    agent: agent as never,
    tasks: tasks as never,
    human,
    now: () => now.value,
  });
  const tool = new CoordinationToolService({
    repo: fixture.repo,
    delivery,
    human,
    workOrderEngine: engine,
    integrationEngine,
    coordinationEnabled: () => true,
    now: () => now.value,
  });
  const runtime = createSessionCoordinationRuntime({
    repo: fixture.repo,
    watcher: watcher as never,
    delivery,
    human,
    coordinationEnabled: () => true,
    autoTimers: false,
    now: () => now.value,
    ownerToken: "owner-d1-1",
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
  return {
    fixture,
    now,
    tempDir,
    workspacePath,
    leaderWorkspaceRoot,
    logRoot,
    runCalls,
    engine,
    integrationEngine,
    tool,
    runtime,
    async seedGroup() {
      await fixture.repo.createGroup({
        groupId: FIXTURE_GROUP_ID,
        title: "圆桌D1",
        workspaceKey: "ws-d1",
        workspacePath,
        leaderSessionId: FIXTURE_LEADER,
        goal: "验证集成计划",
        mode: "delegated",
        now: FIXTURE_NOW,
      });
      return freshGroup();
    },
    async freshGroup() {
      return freshGroup();
    },
    async addMember(sessionId, branchName, at) {
      await fixture.repo.upsertMember(
        FIXTURE_GROUP_ID,
        {
          sessionId,
          ...(branchName ? { branchName } : {}),
          state: "active",
          enabled: true,
          origin: "human",
        },
        at,
      );
    },
    async addDelegation(input) {
      await fixture.repo.createDelegation({
        delegationId: input.delegationId,
        groupId: FIXTURE_GROUP_ID,
        sessionId: input.sessionId,
        leaderSessionId: FIXTURE_LEADER,
        kind: "assign",
        commandId: `cmd-${input.delegationId}`,
        idempotencyKey: `idem-${input.delegationId}`,
        contentPreview: "D1 测试委派",
        dependsOnJson: input.dependsOn ? JSON.stringify(input.dependsOn) : null,
        now: input.at,
      });
    },
    writeCheckConfig(version = 1) {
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
                title: `类型检查 v${version}`,
                argv: ["node", "-e", "console.log('typecheck-ok')"],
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
        "D1 测试批准",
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
}

let harness: D1Harness | undefined;

afterEach(async () => {
  if (harness) await harness.dispose();
  harness = undefined;
});

async function tickUntil(
  h: D1Harness,
  predicate: (integration: CoordinationIntegrationPublic | undefined) => boolean,
  attempts = 40,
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

async function seedTwoMembers(
  h: D1Harness,
  branches: {
    a: { branchName: string; files: Record<string, string> };
    b: { branchName: string; files: Record<string, string> };
  },
): Promise<{ baseCommit: string; commitA: string; commitB: string }> {
  const { baseCommit, defaultBranch } = {
    baseCommit: gitOk(h.workspacePath, ["rev-parse", "HEAD"]),
    defaultBranch: gitOk(h.workspacePath, ["rev-parse", "--abbrev-ref", "HEAD"]),
  };
  await h.seedGroup();
  await h.addMember("sess-a", branches.a.branchName, h.now.value + 1);
  await h.addMember("sess-b", branches.b.branchName, h.now.value + 2);
  // 依赖关系倒序创建：B 先建但依赖 A，验证快照按委派依赖拓扑排序。
  await h.addDelegation({
    delegationId: "del-b",
    sessionId: "sess-b",
    dependsOn: ["del-a"],
    at: h.now.value + 10,
  });
  await h.addDelegation({
    delegationId: "del-a",
    sessionId: "sess-a",
    dependsOn: null,
    at: h.now.value + 20,
  });
  h.now.value += 30;
  const commitA = createBranchCommit(
    h.workspacePath,
    defaultBranch,
    branches.a.branchName,
    branches.a.files,
    "member a",
  );
  const commitB = createBranchCommit(
    h.workspacePath,
    defaultBranch,
    branches.b.branchName,
    branches.b.files,
    "member b",
  );
  return { baseCommit, commitA, commitB };
}

describe("圆桌工作台 D1 阶段（Host/services 侧）", () => {
  it("迁移 0017 幂等、集成表/绑定列/批准来源列、唯一键与模型拒绝 merge/land", async () => {
    harness = createD1Harness();
    const h = harness;
    applyCoordinationRoundtableDIntegrationMigration(h.fixture.db);
    applyCoordinationRoundtableDIntegrationMigration(h.fixture.db);

    const tables = new Set(
      (
        h.fixture.db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as Array<
          Record<string, unknown>
        >
      ).map((row) => String(row.name)),
    );
    for (const table of [
      "coord_integration_plans",
      "coord_integration_inputs",
      "coord_candidates",
      "coord_landings",
    ]) {
      expect(tables.has(table)).toBe(true);
    }
    const workOrderColumns = new Set(
      (
        h.fixture.db.prepare(`PRAGMA table_info(coord_work_orders)`).all() as Array<
          Record<string, unknown>
        >
      ).map((row) => String(row.name)),
    );
    for (const column of [
      "plan_id",
      "plan_version",
      "candidate_id",
      "execution_key",
      "gate_config_version",
    ]) {
      expect(workOrderColumns.has(column)).toBe(true);
    }
    const checkConfigColumns = new Set(
      (
        h.fixture.db.prepare(`PRAGMA table_info(coord_check_configs)`).all() as Array<
          Record<string, unknown>
        >
      ).map((row) => String(row.name)),
    );
    expect(checkConfigColumns.has("approved_group_id")).toBe(true);
    expect(checkConfigColumns.has("approval_rationale")).toBe(true);

    await h.seedGroup();
    h.writeCheckConfig();
    await h.approveCheckConfig();
    const config = await h.fixture.repo.getCheckConfig("ws-d1");
    expect(config?.approvedGroupId).toBe(FIXTURE_GROUP_ID);
    expect(config?.approvalRationale).toBe("D1 测试批准");

    const executionKey = computeIntegrationExecutionKey({
      planVersion: 1,
      candidateCommit: "a".repeat(40),
      gateConfigVersion: "g1",
      baseCommit: "b".repeat(40),
      isolationKind: "bwrap",
    });
    await h.fixture.repo.createCandidate({
      candidateId: "cand-1",
      planId: "plan-1",
      planVersion: 1,
      status: "building",
      baseCommit: "b".repeat(40),
      candidateCommit: "a".repeat(40),
      gateConfigVersion: "g1",
      executionKey,
      inputCommits: [],
      conflictPaths: [],
      failureKind: null,
      reworkDelegationId: null,
      reworkAttempt: 0,
      failureSignature: null,
      createdAt: h.now.value,
      updatedAt: h.now.value,
    });
    await expect(
      h.fixture.repo.createCandidate({
        candidateId: "cand-2",
        planId: "plan-2",
        planVersion: 1,
        status: "building",
        baseCommit: "b".repeat(40),
        candidateCommit: "a".repeat(40),
        gateConfigVersion: "g1",
        executionKey,
        inputCommits: [],
        conflictPaths: [],
        failureKind: null,
        reworkDelegationId: null,
        reworkAttempt: 0,
        failureSignature: null,
        createdAt: h.now.value,
        updatedAt: h.now.value,
      }),
    ).rejects.toThrow();

    expect(
      coordRequestWorkOrderInputSchema.safeParse({
        rationale: "伪造试合",
        kind: "merge",
        title: "试合",
        argv: ["git", "merge", "origin/main"],
      }).success,
    ).toBe(false);
    expect(
      coordRequestWorkOrderInputSchema.safeParse({
        rationale: "伪造落地",
        kind: "land",
        title: "落地",
        argv: ["git", "merge", "--ff-only", "HEAD"],
      }).success,
    ).toBe(false);
    expect(
      coordRequestWorkOrderInputSchema.safeParse({
        rationale: "普通命令",
        kind: "command",
        title: "命令",
        argv: ["node", "-e", "console.log(1)"],
      }).success,
    ).toBe(true);
  });

  it("输入快照按委派依赖排序；提交缺失 blocked+commit_missing，补齐后旧计划 stale 并新建版本", async () => {
    harness = createD1Harness();
    const h = harness;
    h.writeCheckConfig();
    await h.seedGroup();
    await h.approveCheckConfig();
    const defaultBranch = gitOk(h.workspacePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
    await h.addMember("sess-a", "feat/a", h.now.value + 1);
    await h.addMember("sess-b", "feat/b", h.now.value + 2);
    await h.addDelegation({
      delegationId: "del-b",
      sessionId: "sess-b",
      dependsOn: ["del-a"],
      at: h.now.value + 10,
    });
    await h.addDelegation({
      delegationId: "del-a",
      sessionId: "sess-a",
      dependsOn: null,
      at: h.now.value + 20,
    });
    const commitA = createBranchCommit(
      h.workspacePath,
      defaultBranch,
      "feat/a",
      { "a.txt": "a\n" },
      "member a",
    );
    // feat/b 尚未创建：不猜分支、不回退旧提交。
    await h.tick();
    const missing = await h.integration();
    expect(missing).toMatchObject({
      version: 1,
      status: "blocked",
      reason: "commit_missing",
      failureKind: "environment",
    });
    expect(missing?.inputs.map((item) => item.sessionId)).toEqual(["sess-a", "sess-b"]);
    expect(missing?.inputs.map((item) => item.order)).toEqual([1, 2]);
    expect(missing?.inputs[0]?.commit).toBe(commitA);
    expect(missing?.inputs[1]?.commit).toBe("");
    expect(await h.fixture.repo.listWorkOrdersForPlan(missing!.planId)).toEqual([]);

    const commitB = createBranchCommit(
      h.workspacePath,
      defaultBranch,
      "feat/b",
      { "b.txt": "b\n" },
      "member b",
    );
    await h.tick();
    const next = await h.integration();
    expect(next?.version).toBe(2);
    expect(next?.status).toBe("merging");
    expect(next?.inputs.map((item) => item.commit)).toEqual([commitA, commitB]);
    const oldPlan = await h.fixture.repo.getIntegrationPlan(missing!.planId);
    expect(oldPlan?.status).toBe("stale");
    expect(oldPlan?.reason).toBe("input_changed");
  });

  it("受管副本顺序试合：暂停不启动 merge，恢复后生成候选与 executionKey，目标仓库保持不动", async () => {
    harness = createD1Harness();
    const h = harness;
    h.writeCheckConfig();
    const { baseCommit, commitA, commitB } = await seedTwoMembers(h, {
      a: { branchName: "feat/a", files: { "a.txt": "alpha\n" } },
      b: { branchName: "feat/b", files: { "b.txt": "beta\n" } },
    });
    await h.approveCheckConfig();
    await h.fixture.repo.setGroupPaused(FIXTURE_GROUP_ID, true, "测试暂停", h.now.value);

    await h.tick();
    const collected = await h.integration();
    expect(collected?.status).toBe("collecting");
    expect(collected?.inputs.map((item) => item.sessionId)).toEqual(["sess-a", "sess-b"]);
    expect(await h.fixture.repo.listWorkOrdersForPlan(collected!.planId)).toEqual([]);

    await h.fixture.repo.setGroupPaused(FIXTURE_GROUP_ID, false, null, h.now.value);
    const verifying = await tickUntil(h, (item) => item?.status === "verifying");
    expect(verifying.version).toBe(1);
    expect(verifying.inputs.map((item) => item.status)).toEqual(["merged", "merged"]);
    expect(verifying.inputs[0]?.mergedCommit).toBeTruthy();
    expect(verifying.inputs[1]?.mergedCommit).toBeTruthy();
    expect(verifying.candidate).toMatchObject({
      status: "ready",
      baseCommit,
      gateConfigVersion: verifying.candidate?.gateConfigVersion,
      conflictPaths: [],
    });
    expect(verifying.candidate?.candidateCommit).toBeTruthy();
    const expectedKey = computeIntegrationExecutionKey({
      planVersion: verifying.version,
      candidateCommit: verifying.candidate!.candidateCommit!,
      gateConfigVersion: verifying.candidate!.gateConfigVersion!,
      baseCommit,
      isolationKind: "bwrap",
    });
    expect(verifying.candidate?.executionKey).toBe(expectedKey);

    const workOrders = await h.fixture.repo.listWorkOrdersForPlan(verifying.planId);
    expect(workOrders).toHaveLength(2);
    expect(workOrders.map((order) => order.kind)).toEqual(["merge", "merge"]);
    expect(workOrders.map((order) => order.recipeId)).toEqual(["builtin:merge", "builtin:merge"]);
    expect(workOrders.map((order) => order.status)).toEqual(["succeeded", "succeeded"]);
    expect(workOrders.map((order) => order.planId)).toEqual([verifying.planId, verifying.planId]);
    expect(workOrders.map((order) => order.candidateId)).toEqual([
      verifying.candidate!.candidateId,
      verifying.candidate!.candidateId,
    ]);
    expect(workOrders.map((order) => order.gateConfigVersion)).toEqual([
      verifying.candidate!.gateConfigVersion,
      verifying.candidate!.gateConfigVersion,
    ]);
    const mergeCalls = h.runCalls.filter((call) => call.argv[0] === "git");
    expect(mergeCalls[0]?.argv).toEqual(["git", "merge", "--no-ff", "--no-edit", commitA]);
    expect(mergeCalls[1]?.argv).toEqual(["git", "merge", "--no-ff", "--no-edit", commitB]);

    // 试合只发生在受管副本，目标仓库 HEAD 与工作树保持原样。
    expect(gitOk(h.workspacePath, ["rev-parse", "HEAD"])).toBe(baseCommit);
    expect(gitOk(h.workspacePath, ["diff", "--name-only"])).toBe("");
    const candidateCommit = verifying.candidate!.candidateCommit!;
    const managedWorkspace = await h.fixture.repo.getLeaderWorkspace(FIXTURE_GROUP_ID);
    expect(gitOk(managedWorkspace!.leaderWorkspacePath, ["show", `${candidateCommit}:a.txt`])).toBe(
      "alpha",
    );
    expect(gitOk(managedWorkspace!.leaderWorkspacePath, ["show", `${candidateCommit}:b.txt`])).toBe(
      "beta",
    );
  });

  it("试合冲突保留现场：未处理拒绝复核，needs_human 标记需核实，处理后继续并生成含解决结果的候选", async () => {
    harness = createD1Harness();
    const h = harness;
    h.writeCheckConfig();
    const { baseCommit } = await seedTwoMembers(h, {
      a: { branchName: "feat/a", files: { "conflict.txt": "from-a\n" } },
      b: { branchName: "feat/b", files: { "conflict.txt": "from-b\n" } },
    });
    await h.approveCheckConfig();
    const conflicted = await tickUntil(h, (item) => item?.status === "merge_conflict");
    expect(conflicted.reason).toBe("merge_conflict");
    expect(conflicted.failureKind).toBe("conflict");
    expect(conflicted.candidate).toMatchObject({
      status: "merge_conflict",
      failureKind: "conflict",
      conflictPaths: ["conflict.txt"],
    });
    expect(conflicted.inputs.map((item) => item.status)).toEqual(["merged", "conflict"]);
    expect(gitOk(h.workspacePath, ["rev-parse", "HEAD"])).toBe(baseCommit);

    const workspace = await h.fixture.repo.getLeaderWorkspace(FIXTURE_GROUP_ID);
    expect(workspace?.status).toBe("ready");
    const sceneDiff = gitOk(workspace!.leaderWorkspacePath, [
      "diff",
      "--name-only",
      "--diff-filter=U",
    ]);
    expect(sceneDiff.split(/\r?\n/)).toContain("conflict.txt");

    const ctx = {
      group: await h.freshGroup(),
      callerSessionId: FIXTURE_LEADER,
      callId: "resolve-1",
    };
    await expect(
      h.tool.resolveIntegrationConflict(ctx, {
        rationale: "还没处理完就复核",
        planId: conflicted.planId,
        resolution: "resolved",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    const needsHuman = await h.tool.resolveIntegrationConflict(ctx, {
      rationale: "业务互斥需人类选边",
      planId: conflicted.planId,
      resolution: "needs_human",
      note: "同一行改了两种语义",
    });
    expect(needsHuman.integration.status).toBe("merge_conflict");
    expect(needsHuman.integration.candidate?.status).toBe("needs_review");

    const conflictFile = path.join(workspace!.leaderWorkspacePath, "conflict.txt");
    expect(readFileSync(conflictFile, "utf8")).toContain("<<<<<<<");
    writeFileSync(conflictFile, "resolved-by-leader\n", "utf8");
    gitOk(workspace!.leaderWorkspacePath, ["add", "conflict.txt"]);
    const resolved = await h.tool.resolveIntegrationConflict(ctx, {
      rationale: "按 A 方案合并并保留后续处理",
      planId: conflicted.planId,
      resolution: "resolved",
      note: "已人工确认",
    });
    expect(resolved.integration.status).toBe("merging");
    expect(resolved.integration.inputs.map((item) => item.status)).toEqual(["merged", "merged"]);
    expect(resolved.integration.inputs[1]?.mergedCommit).toBeTruthy();

    const verifying = await tickUntil(h, (item) => item?.status === "verifying");
    expect(verifying.candidate).toMatchObject({ status: "ready", conflictPaths: [] });
    const candidateCommit = verifying.candidate!.candidateCommit!;
    expect(gitOk(workspace!.leaderWorkspacePath, ["show", `${candidateCommit}:conflict.txt`])).toBe(
      "resolved-by-leader",
    );
    const audits = h.fixture.db
      .prepare(`SELECT tool_name, result_code FROM coord_decisions WHERE tool_name = ?`)
      .all("CoordResolveIntegrationConflict") as Array<Record<string, unknown>>;
    expect(audits.length).toBe(2);
    expect(audits.map((row) => String(row.result_code))).toContain("merging");
  });

  it("基线前移、门禁版本变化、输入变化分别使旧计划 stale、旧候选 invalidated，新版本不继承结论", async () => {
    harness = createD1Harness();
    const h = harness;
    h.writeCheckConfig(1);
    await seedTwoMembers(h, {
      a: { branchName: "feat/a", files: { "a.txt": "alpha\n" } },
      b: { branchName: "feat/b", files: { "b.txt": "beta\n" } },
    });
    await h.approveCheckConfig();
    const verifying = await tickUntil(h, (item) => item?.status === "verifying");
    expect(verifying.version).toBe(1);
    expect(verifying.candidate?.status).toBe("ready");
    const defaultBranch = gitOk(h.workspacePath, ["rev-parse", "--abbrev-ref", "HEAD"]);

    addCommitOnDefaultBranch(
      h.workspacePath,
      defaultBranch,
      { "base-next.txt": "base moved\n" },
      "advance base",
    );
    await h.tick();
    const afterBase = await h.integration();
    expect(afterBase?.version).toBe(2);
    const staleBase = await h.fixture.repo.getIntegrationPlan(verifying.planId);
    expect(staleBase).toMatchObject({
      status: "stale",
      reason: "base_changed",
      failureKind: "baseline_changed",
    });
    const invalidBase = await h.fixture.repo.getLatestCandidateForPlan(verifying.planId);
    expect(invalidBase).toMatchObject({
      status: "invalidated",
      failureKind: "baseline_changed",
    });
    expect(afterBase?.candidate?.status).not.toBe("verified");
    const verifying2 = await tickUntil(h, (item) => item?.status === "verifying");

    h.writeCheckConfig(2);
    await h.approveCheckConfig();
    await h.tick();
    const staleGate = await h.fixture.repo.getIntegrationPlan(verifying2.planId);
    expect(staleGate).toMatchObject({
      status: "stale",
      reason: "gate_changed",
      failureKind: "gate_changed",
    });
    const invalidGate = await h.fixture.repo.getLatestCandidateForPlan(verifying2.planId);
    expect(invalidGate?.status).toBe("invalidated");
    const verifying3 = await tickUntil(h, (item) => item?.status === "verifying");

    addCommitOnBranch(
      h.workspacePath,
      defaultBranch,
      "feat/a",
      { "a.txt": "alpha-v2\n" },
      "member a followup",
    );
    await h.tick();
    const staleInput = await h.fixture.repo.getIntegrationPlan(verifying3.planId);
    expect(staleInput).toMatchObject({
      status: "stale",
      reason: "input_changed",
      failureKind: "unknown",
    });
    const invalidInput = await h.fixture.repo.getLatestCandidateForPlan(verifying3.planId);
    expect(invalidInput?.status).toBe("invalidated");
    const afterInput = await h.integration();
    expect(afterInput?.version).toBeGreaterThan(verifying3.version);
    expect(afterInput?.candidate?.status).not.toBe("verified");
  });
});
