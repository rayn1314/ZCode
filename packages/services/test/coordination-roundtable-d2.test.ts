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
import { resolveCoordinationPolicy } from "../src/session-coordination/policy.js";
import { createLocalResourceAdmissionPort } from "../src/session-coordination/resource-admission.js";
import {
  createSessionCoordinationRuntime,
  type SessionCoordinationRuntime,
} from "../src/session-coordination/runtime.js";
import { CoordinationToolService } from "../src/session-coordination/tool-service.js";
import { CoordinationWorkOrderEngine } from "../src/session-coordination/work-order-engine.js";
import type {
  CoordinationDelegationRow,
  CoordinationGroupRow,
} from "../src/session-coordination/repo.js";
import {
  createCoordinationFixture,
  FIXTURE_GROUP_ID,
  FIXTURE_LEADER,
  FIXTURE_NOW,
  type CoordinationTestFixture,
} from "./coordination-test-support.js";

type GateMode = "auto" | "unattributed" | "spawn";

interface D2Harness {
  fixture: CoordinationTestFixture;
  now: { value: number };
  tempDir: string;
  workspacePath: string;
  logRoot: string;
  gateMode: GateMode;
  runCalls: CoordinationIsolationRunInput[];
  engine: CoordinationWorkOrderEngine;
  delegationEngine: CoordinationDelegationEngine;
  integrationEngine: CoordinationIntegrationEngine;
  tool: CoordinationToolService;
  runtime: SessionCoordinationRuntime;
  seedGroup(patch?: Record<string, unknown>): Promise<CoordinationGroupRow>;
  freshGroup(): Promise<CoordinationGroupRow>;
  addMember(sessionId: string, branchName: string, at: number): Promise<void>;
  addDelegation(delegationId: string, sessionId: string, at: number): Promise<void>;
  writeCheckConfig(): void;
  approveCheckConfig(): Promise<void>;
  tick(): Promise<void>;
  integration(): Promise<CoordinationIntegrationPublic | undefined>;
  reworkDelegations(): Promise<CoordinationDelegationRow[]>;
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

function initGitRepo(dir: string): { baseCommit: string; defaultBranch: string } {
  mkdirSync(dir, { recursive: true });
  gitOk(dir, ["init", "-q"]);
  gitOk(dir, ["config", "user.email", "roundtable-d2@example.com"]);
  gitOk(dir, ["config", "user.name", "Roundtable D2"]);
  mkdirSync(path.join(dir, ".git", "info"), { recursive: true });
  writeFileSync(path.join(dir, ".git", "info", "exclude"), ".zcode/\n", "utf8");
  writeFileSync(path.join(dir, "README.md"), "roundtable d2 fixture\n", "utf8");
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

function createD2Harness(): D2Harness {
  const fixture = createCoordinationFixture();
  const now = { value: FIXTURE_NOW };
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "zcode-coord-d2-"));
  const workspacePath = path.join(tempDir, "project");
  initGitRepo(workspacePath);
  const leaderWorkspaceRoot = path.join(tempDir, "leader-workspaces");
  const logRoot = path.join(tempDir, "work-orders");
  const runCalls: CoordinationIsolationRunInput[] = [];
  const probe: CoordinationIsolationProbe = { available: true, kind: "bwrap" };
  let gateMode: GateMode = "auto";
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
  const human = new HumanEscalationNotifier({ repo: fixture.repo, now: () => now.value });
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
    human,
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
    human,
    delegationEngine,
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
    ownerToken: "owner-d2-1",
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
  const h: D2Harness = {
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
    runCalls,
    engine,
    delegationEngine,
    integrationEngine,
    tool,
    runtime,
    async seedGroup(patch = {}) {
      await fixture.repo.createGroup({
        groupId: FIXTURE_GROUP_ID,
        title: "圆桌D2",
        workspaceKey: "ws-d2",
        workspacePath,
        leaderSessionId: FIXTURE_LEADER,
        goal: "验证候选与自动返修",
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
        contentPreview: "D2 测试委派",
        now: at,
      });
    },
    writeCheckConfig() {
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
        "D2 测试批准",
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
    async reworkDelegations() {
      const rows = await fixture.repo.listDelegations(FIXTURE_GROUP_ID);
      return rows.filter((row) => row.idempotencyKey.startsWith("integration:rework:"));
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

let harness: D2Harness | undefined;

afterEach(async () => {
  if (harness) await harness.dispose();
  harness = undefined;
});

async function tickUntil(
  h: D2Harness,
  predicate: (integration: CoordinationIntegrationPublic | undefined) => boolean,
  attempts = 60,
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
  h: D2Harness,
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

describe("圆桌工作台 D2 阶段（候选验证与自动返修）", () => {
  it("候选验证绑定计划/候选/执行键/门禁版本，门禁通过后结论只落在当前候选", async () => {
    harness = createD2Harness();
    const h = harness;
    h.writeCheckConfig();
    await seedMembers(h, [
      { sessionId: "sess-a", branchName: "feat/a", files: { "a.txt": "alpha\n" } },
      { sessionId: "sess-b", branchName: "feat/b", files: { "b.txt": "beta\n" } },
    ]);
    await h.approveCheckConfig();

    const verifying = await tickUntil(h, (item) => item?.status === "verifying");
    const verified = await tickUntil(h, (item) => item?.status === "verified");
    expect(verified.version).toBe(verifying.version);
    expect(verified.candidate).toMatchObject({ status: "verified" });
    expect(verified.failureKind).toBeUndefined();
    const candidateCommit = verified.candidate!.candidateCommit!;
    const workspace = await h.fixture.repo.getLeaderWorkspace(FIXTURE_GROUP_ID);
    expect(gitOk(workspace!.leaderWorkspacePath, ["rev-parse", "HEAD"])).toBe(candidateCommit);

    const orders = await h.fixture.repo.listWorkOrdersForPlan(verified.planId);
    const checks = orders.filter((order) => order.kind === "check");
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({
      status: "succeeded",
      planId: verified.planId,
      planVersion: verified.version,
      candidateId: verified.candidate!.candidateId,
      executionKey: verified.candidate!.executionKey,
      gateConfigVersion: verified.candidate!.gateConfigVersion,
    });
    const checkCall = h.runCalls.find((call) => call.argv[0] === "gate-check");
    expect(checkCall?.cwd).toBe(workspace!.leaderWorkspacePath);

    const defaultBranch = gitOk(h.workspacePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
    addCommitOnDefaultBranch(
      h.workspacePath,
      defaultBranch,
      { "base-moved.txt": "moved\n" },
      "advance base after verified",
    );
    await h.tick();
    expect((await h.fixture.repo.getIntegrationPlan(verified.planId))?.status).toBe("stale");
    expect((await h.fixture.repo.getLatestCandidateForPlan(verified.planId))?.status).toBe(
      "invalidated",
    );
  });

  it("可归因代码失败只向责任成员派返修并附脱敏证据；补提交后旧候选失效、新候选复验通过", async () => {
    harness = createD2Harness();
    const h = harness;
    h.writeCheckConfig();
    const { defaultBranch } = await seedMembers(h, [
      { sessionId: "sess-a", branchName: "feat/a", files: { "a.txt": "alpha-bad\n" } },
      { sessionId: "sess-b", branchName: "feat/b", files: { "b.txt": "beta\n" } },
    ]);
    await h.approveCheckConfig();

    const reworkPending = await tickUntil(h, (item) => item?.status === "rework_pending");
    expect(reworkPending.failureKind).toBe("code");
    expect(reworkPending.reason).toBe("check_failed");
    expect(reworkPending.reworkDelegationId).toBeTruthy();
    expect(reworkPending.candidate).toMatchObject({
      status: "failed",
      failureKind: "code",
      reworkDelegationId: reworkPending.reworkDelegationId,
      reworkAttempt: 1,
    });
    expect(reworkPending.inputs.find((item) => item.sessionId === "sess-a")?.status).toBe(
      "rework_required",
    );
    expect(reworkPending.inputs.find((item) => item.sessionId === "sess-b")?.status).toBe("merged");

    const rework = await h.reworkDelegations();
    expect(rework).toHaveLength(1);
    expect(rework[0]).toMatchObject({
      sessionId: "sess-a",
      kind: "followup",
    });
    expect(JSON.parse(rework[0]!.requirementJson ?? "{}")).toMatchObject({ kind: "code" });
    expect(rework[0]!.contentPreview).toContain("检查 typecheck");
    expect(rework[0]!.contentPreview).toContain("a.txt");
    expect(rework[0]!.contentPreview).toContain("复现命令");
    expect(rework[0]!.contentPreview).toContain("期望");
    expect(rework[0]!.contentPreview).not.toContain("super-secret-value");
    expect(rework[0]!.contentPreview).toContain("a.txt:1:1 error");

    const oldPlanId = reworkPending.planId;
    addCommitOnBranch(h.workspacePath, defaultBranch, "feat/a", { "a.txt": "alpha-ok\n" }, "fix a");
    const nextVerifying = await tickUntil(
      h,
      (item) => item?.version === 2 && item.status === "verifying",
    );
    expect(nextVerifying.version).toBeGreaterThan(reworkPending.version);
    const verified = await tickUntil(
      h,
      (item) => item?.version === nextVerifying.version && item.status === "verified",
    );
    expect(verified.candidate?.status).toBe("verified");
    const stalePlan = await h.fixture.repo.getIntegrationPlan(oldPlanId);
    expect(stalePlan).toMatchObject({ status: "stale", reason: "input_changed" });
    const oldCandidate = await h.fixture.repo.getLatestCandidateForPlan(oldPlanId);
    expect(oldCandidate?.status).toBe("invalidated");
    expect(oldCandidate?.failureKind).toBe("code");
  });

  it("不可归因失败与环境失败停在 blocked 并等待人工核实，不群发返修", async () => {
    harness = createD2Harness();
    const h = harness;
    h.writeCheckConfig();
    await seedMembers(h, [
      { sessionId: "sess-a", branchName: "feat/a", files: { "a.txt": "alpha-bad\n" } },
      { sessionId: "sess-b", branchName: "feat/b", files: { "b.txt": "beta\n" } },
    ]);
    await h.approveCheckConfig();
    h.gateMode = "unattributed";

    const blocked = await tickUntil(h, (item) => item?.status === "blocked");
    expect(blocked.reason).toBe("check_failed");
    expect(blocked.failureKind).toBe("unknown");
    expect(blocked.candidate?.status).toBe("needs_review");
    expect(await h.reworkDelegations()).toEqual([]);

    await h.dispose();
    harness = createD2Harness();
    const h2 = harness;
    h2.writeCheckConfig();
    await seedMembers(h2, [
      { sessionId: "sess-a", branchName: "feat/a", files: { "a.txt": "alpha\n" } },
    ]);
    await h2.approveCheckConfig();
    h2.gateMode = "spawn";
    const envBlocked = await tickUntil(h2, (item) => item?.status === "blocked");
    expect(envBlocked.failureKind).toBe("environment");
    expect(envBlocked.candidate?.status).toBe("needs_review");
    expect(await h2.reworkDelegations()).toEqual([]);
  });

  it("同一检查重复失败达到 maxReworkAttempts 后停止自动返修并 blocked+rework_limit_reached", async () => {
    harness = createD2Harness();
    const h = harness;
    h.writeCheckConfig();
    const { defaultBranch } = await seedMembers(h, [
      { sessionId: "sess-a", branchName: "feat/a", files: { "a.txt": "alpha-bad-1\n" } },
    ]);
    await h.approveCheckConfig();

    const first = await tickUntil(h, (item) => item?.status === "rework_pending");
    expect(first.candidate?.reworkAttempt).toBe(1);
    expect(await h.reworkDelegations()).toHaveLength(1);

    addCommitOnBranch(
      h.workspacePath,
      defaultBranch,
      "feat/a",
      { "a.txt": "alpha-bad-2\n" },
      "fix attempt 2",
    );
    const second = await tickUntil(
      h,
      (item) => item?.version === 2 && item.status === "rework_pending",
    );
    expect(second.candidate?.reworkAttempt).toBe(2);
    expect(await h.reworkDelegations()).toHaveLength(2);

    addCommitOnBranch(
      h.workspacePath,
      defaultBranch,
      "feat/a",
      { "a.txt": "alpha-bad-3\n" },
      "fix attempt 3",
    );
    const blocked = await tickUntil(h, (item) => item?.version === 3 && item.status === "blocked");
    expect(blocked).toMatchObject({
      reason: "rework_limit_reached",
      failureKind: "code",
    });
    expect(blocked.candidate?.status).toBe("failed");
    expect(blocked.candidate?.reworkAttempt).toBe(2);
    expect(await h.reworkDelegations()).toHaveLength(2);
  });

  it("策略允许收紧返修上限与输入数量上限，拒绝越界值", () => {
    expect(resolveCoordinationPolicy(null).maxReworkAttempts).toBe(2);
    expect(resolveCoordinationPolicy(null).maxIntegrationInputs).toBe(20);
    expect(
      resolveCoordinationPolicy(JSON.stringify({ maxReworkAttempts: 0 })).maxReworkAttempts,
    ).toBe(0);
    expect(
      resolveCoordinationPolicy(JSON.stringify({ maxReworkAttempts: 3 })).maxReworkAttempts,
    ).toBe(3);
    expect(
      resolveCoordinationPolicy(JSON.stringify({ maxReworkAttempts: 4 })).maxReworkAttempts,
    ).toBe(2);
    expect(
      resolveCoordinationPolicy(JSON.stringify({ maxIntegrationInputs: 21 })).maxIntegrationInputs,
    ).toBe(20);
  });
});
