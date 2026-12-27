import { afterEach, describe, expect, it, vi } from "vitest";
import { COORDINATION_CLIENT_ID } from "@zcode/shared";
import type { CoordinationRuntimeSnapshotLike } from "../src/session-coordination/delegation-contracts.js";
import { CoordinationDelegationEngine } from "../src/session-coordination/delegation-engine.js";
import { CoordinationDeliveryEngine } from "../src/session-coordination/delivery.js";
import { HumanEscalationNotifier } from "../src/session-coordination/escalation.js";
import { createHumanCoordinationService } from "../src/session-coordination/human-service.js";
import { createSessionCoordinationRuntime } from "../src/session-coordination/runtime.js";
import {
  CoordinationToolService,
  createCoordinationBridgeHandlers,
} from "../src/session-coordination/tool-service.js";
import type {
  CoordinationGroupRow,
  CoordinationMemberRow,
} from "../src/session-coordination/repo.js";
import {
  createCoordinationFixture,
  FIXTURE_GROUP_ID,
  FIXTURE_LEADER,
  FIXTURE_NOW,
  FIXTURE_WORKSPACE,
  type CoordinationTestFixture,
} from "./coordination-test-support.js";

interface EnvelopeLike {
  type: string;
  commandId: string;
  clientId: string;
  sessionId: string | null;
  baseRevision?: number;
  baseLogEpoch?: string;
  payload: Record<string, unknown>;
}

type AckResult = { status?: string; reasonCode?: string; message?: string };
type SnapshotEntry = CoordinationRuntimeSnapshotLike | "error" | null;

interface BHarness {
  fixture: CoordinationTestFixture;
  now: { value: number };
  sends: EnvelopeLike[];
  activeSessions: Set<string>;
  summaries: Map<string, Record<string, unknown>>;
  snapshots: Map<string, SnapshotEntry>;
  tool: CoordinationToolService;
  human: ReturnType<typeof createHumanCoordinationService>;
  bridge: ReturnType<typeof createCoordinationBridgeHandlers>;
  setAck(handler: (envelope: EnvelopeLike) => AckResult | Promise<AckResult>): void;
  seedGroup(policy?: Record<string, unknown>): Promise<CoordinationGroupRow>;
  addMember(sessionId: string, patch?: Record<string, unknown>): Promise<CoordinationMemberRow>;
  freshGroup(): Promise<CoordinationGroupRow>;
  tick(): Promise<void>;
  restartRuntime(ownerToken: string): Promise<void>;
  emitTerminal(
    sessionId: string,
    inputId: string,
    outcome: "succeeded" | "failed" | "stopped",
  ): Promise<void>;
  sentOfType(type: string): EnvelopeLike[];
  dispose(): Promise<void>;
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function settleAll(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await flush();
}

function makeSummary(sessionId: string, overrides: Record<string, unknown> = {}) {
  return {
    sessionId,
    workspaceId: FIXTURE_WORKSPACE,
    title: sessionId,
    phase: "running",
    sessionEnded: false,
    hasBackgroundWork: false,
    lastActivityAt: FIXTURE_NOW,
    createdAt: FIXTURE_NOW,
    ...overrides,
  };
}

function createBHarness(): BHarness {
  const fixture = createCoordinationFixture();
  const now = { value: FIXTURE_NOW };
  const sends: EnvelopeLike[] = [];
  const activeSessions = new Set<string>();
  const summaries = new Map<string, Record<string, unknown>>();
  const snapshots = new Map<string, SnapshotEntry>();
  const terminalListeners = new Map<string, Set<(outcome: unknown) => void>>();
  let ackHandler: (envelope: EnvelopeLike) => AckResult | Promise<AckResult> = () => ({
    status: "accepted",
  });

  const agent = {
    sendConversationCommandV4: vi.fn(async (params: { envelope: EnvelopeLike }) => {
      sends.push(params.envelope);
      return ackHandler(params.envelope);
    }),
  };
  const tasks = { resumeTask: vi.fn(async () => undefined) };
  const humanNotifier = new HumanEscalationNotifier({ repo: fixture.repo, now: () => now.value });
  const watcher = {
    watchWorkspace: vi.fn(),
    getSummary: (_target: unknown, sessionId: string) => summaries.get(sessionId),
    readSessionEvents: vi.fn(async () => []),
    dispose: vi.fn(),
  };
  const delivery = new CoordinationDeliveryEngine({
    repo: fixture.repo,
    agent: agent as never,
    tasks: tasks as never,
    human: humanNotifier,
    now: () => now.value,
    isSessionRunning: (_group, sessionId) => {
      const summary = summaries.get(sessionId);
      return summary ? summary.phase === "running" || summary.phase === "prewarming" : undefined;
    },
  });
  const listTaskMetas = vi.fn(async () => [...activeSessions].map((taskId) => ({ taskId })));
  const listDeletedTaskIds = vi.fn(async () => [] as string[]);
  const ownership = {
    taskIndexRepo: { listTaskMetas } as never,
    zcodeTaskService: { listDeletedTaskIds } as never,
    findActiveOccupancy: (sessionId: string) => fixture.repo.findActiveOccupancy(sessionId),
  };
  const isSessionIndexed = async (_group: unknown, sessionId: string): Promise<boolean> =>
    activeSessions.has(sessionId);
  const readSnapshot = async (
    _group: unknown,
    sessionId: string,
  ): Promise<CoordinationRuntimeSnapshotLike | null> => {
    const entry = snapshots.get(sessionId);
    if (entry === "error") throw new Error("snapshot read failed");
    return entry ?? null;
  };
  const engine = new CoordinationDelegationEngine({
    repo: fixture.repo,
    delivery,
    agent: agent as never,
    readSnapshot,
    isSessionIndexed,
    now: () => now.value,
  });
  const tool = new CoordinationToolService({
    repo: fixture.repo,
    delivery,
    human: humanNotifier,
    delegationEngine: engine,
    coordinationEnabled: () => true,
    now: () => now.value,
  });
  const humanService = createHumanCoordinationService({
    repo: fixture.repo,
    ownership: ownership as never,
    delivery,
    delegationEngine: engine,
    readSessionSnapshot: readSnapshot,
    isSessionIndexed,
    coordinationEnabled: () => true,
    runtimeAvailable: () => true,
    agent: agent as never,
    now: () => now.value,
  });
  const bridge = createCoordinationBridgeHandlers({
    repo: fixture.repo,
    coordinationEnabled: () => true,
    now: () => now.value,
  });

  let runtime: ReturnType<typeof createSessionCoordinationRuntime> | null = null;
  async function startRuntime(ownerToken: string, engineForRuntime: CoordinationDelegationEngine) {
    runtime = createSessionCoordinationRuntime({
      repo: fixture.repo,
      watcher: watcher as never,
      delivery,
      human: humanNotifier,
      coordinationEnabled: () => true,
      autoTimers: false,
      now: () => now.value,
      ownerToken,
      onDynamicTaskTerminalOutcome: (taskId: string) => (listener: (outcome: unknown) => void) => {
        const set = terminalListeners.get(taskId) ?? new Set();
        set.add(listener);
        terminalListeners.set(taskId, set);
        return {
          dispose() {
            set.delete(listener);
          },
        };
      },
      delegation: {
        engine: engineForRuntime,
        ownership: ownership as never,
        isSessionIndexed,
      },
    });
  }
  void startRuntime("owner-b-1", engine);

  return {
    fixture,
    now,
    sends,
    activeSessions,
    summaries,
    snapshots,
    tool,
    human: humanService,
    bridge,
    setAck(handler) {
      ackHandler = handler;
    },
    async seedGroup(policy) {
      await fixture.repo.createGroup({
        groupId: FIXTURE_GROUP_ID,
        title: "圆桌B",
        workspaceKey: "ws-key",
        workspacePath: FIXTURE_WORKSPACE,
        leaderSessionId: FIXTURE_LEADER,
        goal: "完成登录模块",
        ...(policy ? { policy } : {}),
        mode: "delegated",
        now: FIXTURE_NOW,
      });
      return (await fixture.repo.getGroup(FIXTURE_GROUP_ID))!;
    },
    async addMember(sessionId, patch = {}) {
      const row = await fixture.repo.upsertMember(
        FIXTURE_GROUP_ID,
        { sessionId, worktreePath: FIXTURE_WORKSPACE, ...patch },
        FIXTURE_NOW,
      );
      activeSessions.add(sessionId);
      return row;
    },
    async freshGroup() {
      return (await fixture.repo.getGroup(FIXTURE_GROUP_ID))!;
    },
    async tick() {
      if (!runtime) return;
      await runtime.renewOnce();
      await runtime.tickOnce();
    },
    async restartRuntime(ownerToken) {
      if (runtime) await runtime.dispose();
      const freshEngine = new CoordinationDelegationEngine({
        repo: fixture.repo,
        delivery,
        agent: agent as never,
        readSnapshot,
        isSessionIndexed,
        now: () => now.value,
      });
      await startRuntime(ownerToken, freshEngine);
    },
    async emitTerminal(sessionId, inputId, outcome) {
      const listeners = terminalListeners.get(sessionId);
      if (!listeners) throw new Error(`no terminal listener for ${sessionId}`);
      for (const listener of listeners) {
        listener({ taskId: sessionId, inputId, outcome });
      }
      await settleAll();
    },
    sentOfType(type) {
      return sends.filter((envelope) => envelope.type === type);
    },
    async dispose() {
      if (runtime) await runtime.dispose();
      fixture.close();
    },
  };
}

let harness: BHarness | undefined;

async function freshCtx(h: BHarness, callId: string) {
  const group = await h.freshGroup();
  return { group, callerSessionId: FIXTURE_LEADER, callId };
}

afterEach(async () => {
  if (harness) await harness.dispose();
  harness = undefined;
});

describe("圆桌工作台 B 阶段（Host/services 侧 RT06–RT09）", () => {
  it("RT06：建员 ACK 丢失按原 operationId 重试只产生一个会话/成员/委派；索引延迟保持 reserved 且拒绝派发；限额 quota_exceeded 不发 createSession", async () => {
    harness = createBHarness();
    const h = harness;
    await h.seedGroup({ maxAutoCreatedMembers: 1 });
    let firstCreateFails = true;
    h.setAck((envelope) => {
      if (envelope.type === "createSession" && firstCreateFails) {
        firstCreateFails = false;
        throw new Error("proto.transportTimeout");
      }
      return { status: "accepted" };
    });
    const brief = "实现登录模块并补测试";
    const input = {
      brief,
      title: "登录模块",
      mode: "build",
      operationId: "op-member-1",
      rationale: "目标需要独立成员负责登录模块",
    };
    await expect(h.tool.createMember(await freshCtx(h, "call-m1"), input)).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(await h.fixture.repo.listMembers(FIXTURE_GROUP_ID)).toHaveLength(1);
    const pendingMembers = await h.fixture.repo.listMembers(FIXTURE_GROUP_ID);
    expect(pendingMembers[0]).toMatchObject({
      origin: "leader",
      state: "reserved",
      controlMode: "auto",
      enabled: true,
    });
    const createEnvelopes = h.sentOfType("createSession");
    expect(createEnvelopes).toHaveLength(1);
    const firstEnvelope = createEnvelopes[0]!;
    expect(firstEnvelope.clientId).toBe(COORDINATION_CLIENT_ID);
    expect(firstEnvelope.sessionId).toBeNull();
    expect(firstEnvelope.commandId.startsWith("coord-member-")).toBe(true);
    expect(firstEnvelope.payload).toMatchObject({
      workspaceId: FIXTURE_WORKSPACE,
      firstInput: {
        text: brief,
        source: { kind: "session", sessionId: FIXTURE_LEADER },
      },
      config: { mode: "build" },
    });

    // 同 operationId 重试：复用同 sessionId、同 commandId、同载荷，不产生第二份记录。
    const created = await h.tool.createMember(await freshCtx(h, "call-m2"), input);
    expect(created.state).toBe("reserved");
    expect(created.sessionId).toBe(firstEnvelope.payload.sessionId);
    expect(created.commandId).toBe(firstEnvelope.commandId);
    const createAfterRetry = h.sentOfType("createSession");
    expect(createAfterRetry).toHaveLength(2);
    expect(createAfterRetry[1]!.commandId).toBe(firstEnvelope.commandId);
    expect(createAfterRetry[1]!.payload.sessionId).toBe(firstEnvelope.payload.sessionId);
    expect(createAfterRetry[1]!.payload.firstInput).toEqual(firstEnvelope.payload.firstInput);
    expect(await h.fixture.repo.listMembers(FIXTURE_GROUP_ID)).toHaveLength(1);
    expect(await h.fixture.repo.listDelegations(FIXTURE_GROUP_ID)).toHaveLength(1);

    // 索引尚未可见：reserved 成员不接受委派，tick 也保持 reserved。
    await expect(
      h.tool.delegate(await freshCtx(h, "call-d-reserved"), {
        sessionId: created.sessionId!,
        task: "先做接口",
        rationale: "派发",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await h.tick();
    expect((await h.fixture.repo.getMember(FIXTURE_GROUP_ID, created.sessionId!))?.state).toBe(
      "reserved",
    );
    expect(h.sentOfType("sendText")).toHaveLength(0);

    // 索引可见后 tick 转 active 并写 registered_at。
    h.activeSessions.add(created.sessionId!);
    h.now.value = FIXTURE_NOW + 1_000;
    await h.tick();
    const activated = (await h.fixture.repo.getMember(FIXTURE_GROUP_ID, created.sessionId!))!;
    expect(activated.state).toBe("active");
    expect(activated.registeredAt).toBe(FIXTURE_NOW + 1_000);

    // 派发走委派：sendText 带稳定 commandId、完整正文与来源；同 callId 重放不重复发送。
    const delegated = await h.tool.delegate(await freshCtx(h, "call-d1"), {
      sessionId: created.sessionId!,
      task: "实现登录接口与单测",
      rationale: "开始任务",
    });
    expect(delegated.status).toBe("sent");
    expect(delegated.attempt).toBe(1);
    const replay = await h.tool.delegate(await freshCtx(h, "call-d1"), {
      sessionId: created.sessionId!,
      task: "实现登录接口与单测",
      rationale: "开始任务",
    });
    expect(replay.delegationId).toBe(delegated.delegationId);
    const sendTexts = h.sentOfType("sendText");
    expect(sendTexts).toHaveLength(1);
    expect(sendTexts[0]).toMatchObject({
      commandId: delegated.commandId,
      clientId: COORDINATION_CLIENT_ID,
      sessionId: created.sessionId,
      payload: {
        text: "实现登录接口与单测",
        requestedDelivery: "queue",
        source: { kind: "session", sessionId: FIXTURE_LEADER },
      },
    });

    // 限额耗尽：quota_exceeded 且不新增 createSession 命令。
    const createBeforeQuota = h.sentOfType("createSession").length;
    await expect(
      h.tool.createMember(await freshCtx(h, "call-m-quota"), {
        brief: "第二个成员",
        operationId: "op-member-2",
        rationale: "继续加人",
      }),
    ).rejects.toMatchObject({ code: "quota_exceeded" });
    expect(h.sentOfType("createSession")).toHaveLength(createBeforeQuota);
    expect(await h.fixture.repo.listMembers(FIXTURE_GROUP_ID)).toHaveLength(1);
  });

  it("RT07：暂停撤回确认后恢复重派（attempt+1、新 commandId）；撤回未确认或仍在执行时恢复被 conflict 阻止", async () => {
    harness = createBHarness();
    const h = harness;
    await h.seedGroup();
    await h.addMember("sess-m1");
    const first = await h.tool.delegate(await freshCtx(h, "call-a"), {
      sessionId: "sess-m1",
      task: "生成迁移脚本",
      rationale: "派发",
    });
    expect(first.status).toBe("sent");
    const firstCommandId = first.commandId!;
    h.snapshots.set("sess-m1", {
      revision: 7,
      logEpoch: "epoch-7",
      control: { activeWorks: [] },
      queue: { items: [{ queueItemId: "q-1", sourceCommandId: firstCommandId }] },
    });
    h.setAck((envelope) => {
      if (envelope.type === "deleteQueueItem") {
        h.snapshots.set("sess-m1", {
          revision: 8,
          logEpoch: "epoch-7",
          control: { activeWorks: [] },
          queue: { items: [] },
        });
        return { status: "accepted" };
      }
      return { status: "accepted" };
    });

    const paused = await h.human.pauseGroup({
      groupId: FIXTURE_GROUP_ID,
      operationId: "op-pause-1",
      rationale: "先暂停",
    });
    expect(paused.group.paused).toBe(true);
    expect(paused.group.pausedAt).toBe(FIXTURE_NOW);
    const deleteEnvelopes = h.sentOfType("deleteQueueItem");
    expect(deleteEnvelopes).toHaveLength(1);
    expect(deleteEnvelopes[0]).toMatchObject({
      sessionId: "sess-m1",
      clientId: COORDINATION_CLIENT_ID,
      baseRevision: 7,
      baseLogEpoch: "epoch-7",
      payload: { queueItemId: "q-1" },
    });
    const withdrawn = (await h.fixture.repo.getDelegation(first.delegationId))!;
    expect(withdrawn).toMatchObject({
      status: "withdrawn",
      withdrawState: "withdrawn",
      resumeAfterPause: true,
    });

    // 暂停中禁止新派发。
    await expect(
      h.tool.delegate(await freshCtx(h, "call-paused"), {
        sessionId: "sess-m1",
        task: "新任务",
        rationale: "暂停中派发",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // 恢复：确认撤回后 attempt+1、新 commandId 重派（需越过成员发送冷却窗口）。
    h.now.value = FIXTURE_NOW + 31_000;
    const resumed = await h.human.resumeGroup({
      groupId: FIXTURE_GROUP_ID,
      operationId: "op-resume-1",
      rationale: "继续",
    });
    expect(resumed.group.paused).toBe(false);
    const redispatched = (await h.fixture.repo.getDelegation(first.delegationId))!;
    expect(redispatched).toMatchObject({
      status: "accepted",
      attempt: 2,
      resumeAfterPause: false,
      withdrawState: null,
    });
    expect(redispatched.commandId).not.toBe(firstCommandId);
    const sendTexts = h.sentOfType("sendText");
    expect(sendTexts).toHaveLength(2);
    expect(sendTexts[1]).toMatchObject({
      commandId: redispatched.commandId,
      payload: { text: "生成迁移脚本" },
    });

    // 撤回未确认（deleteQueueItem 被拒）：标 unknown，恢复被 conflict 阻止且不改 paused_at。
    h.now.value += 31_000;
    const second = await h.tool.delegate(await freshCtx(h, "call-b"), {
      sessionId: "sess-m1",
      task: "整理文档",
      rationale: "派发",
    });
    h.snapshots.set("sess-m1", {
      revision: 9,
      logEpoch: "epoch-9",
      control: { activeWorks: [] },
      queue: { items: [{ queueItemId: "q-2", sourceCommandId: second.commandId! }] },
    });
    h.setAck((envelope) =>
      envelope.type === "deleteQueueItem"
        ? { status: "rejected", reasonCode: "proto.staleRevision" }
        : { status: "accepted" },
    );
    await h.human.pauseGroup({ groupId: FIXTURE_GROUP_ID, operationId: "op-pause-2" });
    const unknownRow = (await h.fixture.repo.getDelegation(second.delegationId))!;
    expect(unknownRow).toMatchObject({
      status: "accepted",
      withdrawState: "unknown",
      resumeAfterPause: true,
    });
    await expect(
      h.human.resumeGroup({ groupId: FIXTURE_GROUP_ID, operationId: "op-resume-2" }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await h.freshGroup()).pausedAt).not.toBeNull();
    // 首次派发 + 恢复重派 + 第二次派发，共 3 条 sendText；恢复失败不产生新发送。
    expect(h.sentOfType("sendText")).toHaveLength(3);
  });

  it("RT07：暂停时 accepted 但实际已在执行的委派转 running(in_flight) 且不设恢复标记，恢复被阻止", async () => {
    harness = createBHarness();
    const h = harness;
    await h.seedGroup();
    await h.addMember("sess-m1");
    const delegated = await h.tool.delegate(await freshCtx(h, "call-a"), {
      sessionId: "sess-m1",
      task: "长任务",
      rationale: "派发",
    });
    h.snapshots.set("sess-m1", {
      revision: 3,
      logEpoch: "epoch-3",
      control: {
        activeWorks: [{ sourceCommandId: delegated.commandId!, foregroundExecutionId: "exec-1" }],
      },
      queue: { items: [] },
    });
    await h.human.pauseGroup({ groupId: FIXTURE_GROUP_ID, operationId: "op-pause" });
    const row = (await h.fixture.repo.getDelegation(delegated.delegationId))!;
    expect(row).toMatchObject({
      status: "running",
      withdrawState: "in_flight",
      resumeAfterPause: false,
      executionId: "exec-1",
    });
    await expect(
      h.human.resumeGroup({ groupId: FIXTURE_GROUP_ID, operationId: "op-resume" }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await h.freshGroup()).pausedAt).not.toBeNull();
    expect(h.sentOfType("deleteQueueItem")).toHaveLength(0);
    expect(h.sentOfType("stop")).toHaveLength(0);
  });

  it("RT08：停止只匹配 commandId 对应执行轮（旧轮 not_matched 不发 stop），stopping 等终态，停止后不自动续跑", async () => {
    harness = createBHarness();
    const h = harness;
    await h.seedGroup();
    await h.addMember("sess-m1");

    // accepted → running 需要摘要提示 + 快照 activeWorks.sourceCommandId 确认。
    const first = await h.tool.delegate(await freshCtx(h, "call-a"), {
      sessionId: "sess-m1",
      task: "旧任务",
      rationale: "派发",
    });
    h.summaries.set(
      "sess-m1",
      makeSummary("sess-m1", {
        phase: "running",
        activeInputClientId: COORDINATION_CLIENT_ID,
      }),
    );
    h.snapshots.set("sess-m1", {
      revision: 4,
      logEpoch: "epoch-4",
      control: {
        activeWorks: [{ sourceCommandId: first.commandId!, foregroundExecutionId: "exec-old" }],
      },
      queue: { items: [] },
    });
    await h.tick();
    const running = (await h.fixture.repo.getDelegation(first.delegationId))!;
    expect(running).toMatchObject({
      status: "running",
      executionId: "exec-old",
      startedAt: FIXTURE_NOW,
    });

    // 旧请求/已结束：快照里只有新轮（commandId 不匹配）→ 不发 stop，记 not_matched 并置 stopped。
    h.snapshots.set("sess-m1", {
      revision: 5,
      logEpoch: "epoch-5",
      control: {
        activeWorks: [
          { sourceCommandId: "coord-deleg-new-round", foregroundExecutionId: "exec-new" },
        ],
      },
      queue: { items: [] },
    });
    const stoppedOld = await h.human.stopGroupWork({
      groupId: FIXTURE_GROUP_ID,
      sessionId: "sess-m1",
      delegationId: first.delegationId,
      operationId: "op-stop-old",
    });
    expect(stoppedOld.results).toEqual([{ delegationId: first.delegationId, status: "stopped" }]);
    expect(h.sentOfType("stop")).toHaveLength(0);
    const oldRow = (await h.fixture.repo.getDelegation(first.delegationId))!;
    expect(oldRow).toMatchObject({
      status: "stopped",
      stopState: "not_matched",
      stoppedBy: "human",
    });

    // 新轮匹配：发 stop{expectedForegroundExecutionId} → stopping/requested，等终态证据。
    h.now.value += 31_000;
    const second = await h.tool.delegate(await freshCtx(h, "call-b"), {
      sessionId: "sess-m1",
      task: "新任务",
      rationale: "派发",
    });
    h.snapshots.set("sess-m1", {
      revision: 6,
      logEpoch: "epoch-6",
      control: {
        activeWorks: [{ sourceCommandId: second.commandId!, foregroundExecutionId: "exec-b" }],
      },
      queue: { items: [] },
    });
    await h.tick();
    expect((await h.fixture.repo.getDelegation(second.delegationId))?.status).toBe("running");
    const stoppedNew = await h.human.stopGroupWork({
      groupId: FIXTURE_GROUP_ID,
      delegationId: second.delegationId,
      operationId: "op-stop-b",
    });
    expect(stoppedNew.results).toEqual([{ delegationId: second.delegationId, status: "stopping" }]);
    const stopEnvelopes = h.sentOfType("stop");
    expect(stopEnvelopes).toHaveLength(1);
    expect(stopEnvelopes[0]).toMatchObject({
      sessionId: "sess-m1",
      clientId: COORDINATION_CLIENT_ID,
      payload: { expectedForegroundExecutionId: "exec-b" },
    });
    expect(await h.fixture.repo.getDelegation(second.delegationId)).toMatchObject({
      status: "stopping",
      stopState: "requested",
      stoppedBy: "human",
    });

    // 终态事件 stopped → stopped + stop_state=confirmed；停止后 tick 不自动续跑。
    await h.emitTerminal("sess-m1", second.commandId!, "stopped");
    const confirmed = (await h.fixture.repo.getDelegation(second.delegationId))!;
    expect(confirmed).toMatchObject({ status: "stopped", stopState: "confirmed" });
    const sendsBefore = h.sends.length;
    h.now.value += 10_000;
    await h.tick();
    expect(h.sends.length).toBe(sendsBefore);
    expect((await h.fixture.repo.getDelegation(second.delegationId))?.status).toBe("stopped");

    // CLI 拒绝 stop（guard.stopTargetChanged）→ 按 not_matched 收口，不误停新轮。
    h.now.value += 31_000;
    const third = await h.tool.delegate(await freshCtx(h, "call-c"), {
      sessionId: "sess-m1",
      task: "第三轮",
      rationale: "派发",
    });
    h.snapshots.set("sess-m1", {
      revision: 7,
      logEpoch: "epoch-7",
      control: {
        activeWorks: [{ sourceCommandId: third.commandId!, foregroundExecutionId: "exec-c" }],
      },
      queue: { items: [] },
    });
    await h.tick();
    h.setAck((envelope) =>
      envelope.type === "stop"
        ? { status: "rejected", reasonCode: "guard.stopTargetChanged" }
        : { status: "accepted" },
    );
    const stoppedThird = await h.human.stopGroupWork({
      groupId: FIXTURE_GROUP_ID,
      delegationId: third.delegationId,
      operationId: "op-stop-c",
    });
    expect(stoppedThird.results).toEqual([{ delegationId: third.delegationId, status: "stopped" }]);
    expect(await h.fixture.repo.getDelegation(third.delegationId)).toMatchObject({
      status: "stopped",
      stopState: "not_matched",
    });
    h.setAck(() => ({ status: "accepted" }));

    // pending 委派停止 → cancelled；accepted 队列项确认移除 → stopped + withdraw_state=withdrawn。
    h.now.value += 31_000;
    const base = await h.tool.delegate(await freshCtx(h, "call-base"), {
      sessionId: "sess-m1",
      task: "前置任务",
      rationale: "派发",
    });
    const dependent = await h.tool.delegate(await freshCtx(h, "call-dep"), {
      sessionId: "sess-m1",
      task: "依赖任务",
      dependsOn: [base.delegationId],
      rationale: "派发",
    });
    expect(dependent.status).toBe("pending");
    const stoppedPending = await h.human.stopGroupWork({
      groupId: FIXTURE_GROUP_ID,
      delegationId: dependent.delegationId,
      operationId: "op-stop-dep",
    });
    expect(stoppedPending.results).toEqual([
      { delegationId: dependent.delegationId, status: "cancelled" },
    ]);
    h.snapshots.set("sess-m1", {
      revision: 8,
      logEpoch: "epoch-8",
      control: { activeWorks: [] },
      queue: { items: [{ queueItemId: "q-base", sourceCommandId: base.commandId! }] },
    });
    h.setAck((envelope) => {
      if (envelope.type === "deleteQueueItem") {
        h.snapshots.set("sess-m1", {
          revision: 9,
          logEpoch: "epoch-8",
          control: { activeWorks: [] },
          queue: { items: [] },
        });
        return { status: "accepted" };
      }
      return { status: "accepted" };
    });
    const stoppedQueued = await h.human.stopGroupWork({
      groupId: FIXTURE_GROUP_ID,
      delegationId: base.delegationId,
      operationId: "op-stop-base",
    });
    expect(stoppedQueued.results).toEqual([{ delegationId: base.delegationId, status: "stopped" }]);
    expect(await h.fixture.repo.getDelegation(base.delegationId)).toMatchObject({
      status: "stopped",
      withdrawState: "withdrawn",
    });
  });

  it("RT08：接管撤权并只停本桌在途轮，taking_over 待终态收口为 human；交还后旧委派不复活；统筹不能恢复 disabled_by=human", async () => {
    harness = createBHarness();
    const h = harness;
    await h.seedGroup();
    await h.addMember("sess-m1");
    await h.addMember("sess-m2");

    const delegated = await h.tool.delegate(await freshCtx(h, "call-a"), {
      sessionId: "sess-m1",
      task: "进行中的任务",
      rationale: "派发",
    });
    h.summaries.set(
      "sess-m1",
      makeSummary("sess-m1", { phase: "running", activeInputClientId: COORDINATION_CLIENT_ID }),
    );
    h.snapshots.set("sess-m1", {
      revision: 2,
      logEpoch: "epoch-2",
      control: {
        activeWorks: [{ sourceCommandId: delegated.commandId!, foregroundExecutionId: "exec-a" }],
      },
      queue: { items: [] },
    });
    await h.tick();
    expect(
      await h.bridge.checkDelegation(FIXTURE_LEADER, {
        sessionId: "sess-m1",
        commandId: delegated.commandId!,
      }),
    ).toMatchObject({ allowed: true, delegationId: delegated.delegationId });

    const takeover = await h.human.takeoverMember({
      groupId: FIXTURE_GROUP_ID,
      sessionId: "sess-m1",
      operationId: "op-take-1",
      rationale: "我来接管",
    });
    expect(takeover.member).toMatchObject({ controlMode: "taking_over", sessionId: "sess-m1" });
    const memberAfterTakeover = (await h.fixture.repo.getMember(FIXTURE_GROUP_ID, "sess-m1"))!;
    expect(memberAfterTakeover.memberAuthVersion).toBe(2);
    const stopEnvelopes = h.sentOfType("stop");
    expect(stopEnvelopes).toHaveLength(1);
    expect(stopEnvelopes[0]).toMatchObject({
      sessionId: "sess-m1",
      payload: { expectedForegroundExecutionId: "exec-a" },
    });
    expect(await h.fixture.repo.getDelegation(delegated.delegationId)).toMatchObject({
      status: "stopping",
      stopState: "requested",
      stoppedBy: "human",
    });
    // 接管撤权：CLI 复核立即拒绝旧委派。
    expect(
      await h.bridge.checkDelegation(FIXTURE_LEADER, {
        sessionId: "sess-m1",
        commandId: delegated.commandId!,
      }),
    ).toMatchObject({
      allowed: false,
      reasonCode: "guard.coordinationRevoked",
      delegationId: delegated.delegationId,
    });

    // 终态事件到达时版本已变：旧结果不计入，记 interrupted；tick 收口 taking_over → human。
    await h.emitTerminal("sess-m1", delegated.commandId!, "stopped");
    expect((await h.fixture.repo.getDelegation(delegated.delegationId))?.status).toBe(
      "interrupted",
    );
    h.now.value = FIXTURE_NOW + 3_000;
    await h.tick();
    const humanMember = (await h.fixture.repo.getMember(FIXTURE_GROUP_ID, "sess-m1"))!;
    expect(humanMember.controlMode).toBe("human");
    expect(humanMember.takenOverAt).toBe(FIXTURE_NOW + 3_000);

    // 静止成员直接接管为 human。
    const directTakeover = await h.human.takeoverMember({
      groupId: FIXTURE_GROUP_ID,
      sessionId: "sess-m2",
      operationId: "op-take-2",
    });
    expect(directTakeover.member).toMatchObject({ controlMode: "human" });
    expect(directTakeover.member.takenOverAt).toBe(FIXTURE_NOW + 3_000);

    // 交还：auto + 清 takenOverAt + 版本再递增；旧委派不复活，旧 commandId 复核仍拒绝。
    const released = await h.human.releaseMember({
      groupId: FIXTURE_GROUP_ID,
      sessionId: "sess-m1",
      operationId: "op-release-1",
    });
    expect(released.member).toMatchObject({ controlMode: "auto" });
    expect(released.member.takenOverAt).toBeUndefined();
    const memberAfterRelease = (await h.fixture.repo.getMember(FIXTURE_GROUP_ID, "sess-m1"))!;
    expect(memberAfterRelease.memberAuthVersion).toBe(3);
    expect((await h.fixture.repo.getDelegation(delegated.delegationId))?.status).toBe(
      "interrupted",
    );
    expect(
      await h.bridge.checkDelegation(FIXTURE_LEADER, {
        sessionId: "sess-m1",
        commandId: delegated.commandId!,
      }),
    ).toMatchObject({ allowed: false, reasonCode: "guard.coordinationRevoked" });

    // 交还后新委派按新版本派发并可被 CLI 复核放行。
    h.now.value += 31_000;
    const fresh = await h.tool.delegate(await freshCtx(h, "call-fresh"), {
      sessionId: "sess-m1",
      task: "交还后的新任务",
      rationale: "派发",
    });
    expect(fresh.status).toBe("sent");
    expect(
      await h.bridge.checkDelegation(FIXTURE_LEADER, {
        sessionId: "sess-m1",
        commandId: fresh.commandId!,
      }),
    ).toMatchObject({ allowed: true, delegationId: fresh.delegationId });

    // 人类停用成员：disabled_by=human，统筹不能自行恢复；组长停用成员则归因 leader 且撤回委派。
    await h.addMember("sess-m3");
    const disabled = await h.human.upsertMember({
      groupId: FIXTURE_GROUP_ID,
      sessionId: "sess-m3",
      // 测试夹具工作区路径不存在：显式置空 worktreePath 跳过真实目录校验。
      worktreePath: null,
      enabled: false,
      rationale: "人工停用",
    });
    expect(disabled.member).toMatchObject({ enabled: false, disabledBy: "human" });
    await expect(
      h.tool.updateMember(await freshCtx(h, "call-enable"), {
        sessionId: "sess-m3",
        enabled: true,
        rationale: "组长想恢复",
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect((await h.fixture.repo.getMember(FIXTURE_GROUP_ID, "sess-m3"))?.enabled).toBe(false);

    const leaderDisabled = await h.tool.updateMember(await freshCtx(h, "call-disable"), {
      sessionId: "sess-m1",
      enabled: false,
      rationale: "组长停用",
    });
    expect(leaderDisabled).toMatchObject({ enabled: false });
    const memberDisabledByLeader = (await h.fixture.repo.getMember(FIXTURE_GROUP_ID, "sess-m1"))!;
    expect(memberDisabledByLeader).toMatchObject({ enabled: false, disabledBy: "leader" });
    // 停用同时撤回其委派（快照空 → stopped/not_queued）。
    expect((await h.fixture.repo.getDelegation(fresh.delegationId))?.status).toBe("stopped");
    // 组长可以恢复自己停用的成员（归因不是 human）。
    const reEnabled = await h.tool.updateMember(await freshCtx(h, "call-reenable"), {
      sessionId: "sess-m1",
      enabled: true,
      rationale: "恢复",
    });
    expect(reEnabled).toMatchObject({ enabled: true });
  });

  it("RT09：依赖 A→B 只派发一次，重复终态与重启新 runtime tick 不重复，notifyOnComplete=false 不阻塞，真实轮次 running/delivered 关联", async () => {
    harness = createBHarness();
    const h = harness;
    await h.seedGroup();
    await h.addMember("sess-m1");
    // notifyOnComplete=false 不影响依赖推进。
    await h.addMember("sess-m2", { notifyOnComplete: false });

    const a = await h.tool.delegate(await freshCtx(h, "call-a"), {
      sessionId: "sess-m1",
      task: "先产出接口定义",
      rationale: "第一步",
    });
    const b = await h.tool.delegate(await freshCtx(h, "call-b"), {
      sessionId: "sess-m2",
      task: "根据接口实现页面",
      dependsOn: [a.delegationId],
      rationale: "第二步",
    });
    expect(a.status).toBe("sent");
    expect(b).toMatchObject({ status: "pending", attempt: 1 });
    expect(h.sentOfType("sendText")).toHaveLength(1);

    await h.tick();
    expect(h.sentOfType("sendText")).toHaveLength(1);

    // 真实轮次：摘要提示 + 快照 activeWorks.sourceCommandId 确认 running。
    h.summaries.set(
      "sess-m1",
      makeSummary("sess-m1", { phase: "running", activeInputClientId: COORDINATION_CLIENT_ID }),
    );
    h.snapshots.set("sess-m1", {
      revision: 11,
      logEpoch: "epoch-11",
      control: {
        activeWorks: [{ sourceCommandId: a.commandId!, foregroundExecutionId: "exec-a" }],
      },
      queue: { items: [] },
    });
    h.now.value = FIXTURE_NOW + 1_000;
    await h.tick();
    expect(await h.fixture.repo.getDelegation(a.delegationId)).toMatchObject({
      status: "running",
      executionId: "exec-a",
      startedAt: FIXTURE_NOW + 1_000,
    });

    // 旧/错误 inputId 不匹配当前委派时不改状态。
    await h.emitTerminal("sess-m1", "coord-deleg-unrelated", "succeeded");
    expect((await h.fixture.repo.getDelegation(a.delegationId))?.status).toBe("running");

    // A 终态 delivered → 依赖 B 自动派发一次。
    await h.emitTerminal("sess-m1", a.commandId!, "succeeded");
    const deliveredA = (await h.fixture.repo.getDelegation(a.delegationId))!;
    expect(deliveredA.status).toBe("delivered");
    expect(deliveredA.deliveredAt).toBe(FIXTURE_NOW + 1_000);
    expect(deliveredA.finishedAt).toBe(FIXTURE_NOW + 1_000);
    const acceptedB = (await h.fixture.repo.getDelegation(b.delegationId))!;
    expect(acceptedB).toMatchObject({ status: "accepted", attempt: 1 });
    const sendTexts = h.sentOfType("sendText");
    expect(sendTexts).toHaveLength(2);
    expect(sendTexts[1]).toMatchObject({
      commandId: b.commandId,
      sessionId: "sess-m2",
      payload: { text: "根据接口实现页面", requestedDelivery: "queue" },
    });

    // 重复上报同一终态不重复派发。
    await h.emitTerminal("sess-m1", a.commandId!, "succeeded");
    expect(h.sentOfType("sendText")).toHaveLength(2);
    expect((await h.fixture.repo.getDelegation(b.delegationId))?.status).toBe("accepted");

    // 重启新 runtime 实例并 tick：不重复派发 B。
    await h.restartRuntime("owner-b-restart");
    await h.tick();
    await h.tick();
    expect(h.sentOfType("sendText")).toHaveLength(2);
    expect((await h.fixture.repo.getDelegation(b.delegationId))?.status).toBe("accepted");

    // 依赖 B 的 C 保持 pending，直到 B 真实交付。
    const c = await h.tool.delegate(await freshCtx(h, "call-c"), {
      sessionId: "sess-m2",
      task: "最后联调",
      dependsOn: [b.delegationId],
      rationale: "第三步",
    });
    expect(c.status).toBe("pending");
    await h.tick();
    expect((await h.fixture.repo.getDelegation(c.delegationId))?.status).toBe("pending");
    expect(h.sentOfType("sendText")).toHaveLength(2);

    // 越过成员发送冷却后再交付 B，使 C 能成功派发。
    h.now.value += 31_000;
    await h.emitTerminal("sess-m2", b.commandId!, "succeeded");
    expect((await h.fixture.repo.getDelegation(c.delegationId))?.status).toBe("accepted");
    expect(h.sentOfType("sendText")).toHaveLength(3);

    // 摘要终态兜底：running 委派在快照 activeWorks 无该 commandId 且终态晚于 started_at → delivered。
    const d = await h.tool.delegate(await freshCtx(h, "call-d"), {
      sessionId: "sess-m1",
      task: "摘要兜底任务",
      rationale: "派发",
    });
    h.summaries.set(
      "sess-m1",
      makeSummary("sess-m1", { phase: "running", activeInputClientId: COORDINATION_CLIENT_ID }),
    );
    h.snapshots.set("sess-m1", {
      revision: 12,
      logEpoch: "epoch-12",
      control: {
        activeWorks: [{ sourceCommandId: d.commandId!, foregroundExecutionId: "exec-d" }],
      },
      queue: { items: [] },
    });
    const dStartedAt = h.now.value;
    await h.tick();
    expect(await h.fixture.repo.getDelegation(d.delegationId)).toMatchObject({
      status: "running",
      startedAt: dStartedAt,
    });
    h.summaries.set(
      "sess-m1",
      makeSummary("sess-m1", {
        phase: "completedSuccess",
        lastOutcome: "completed",
        lastActivityAt: dStartedAt + 1_000,
      }),
    );
    h.snapshots.set("sess-m1", {
      revision: 13,
      logEpoch: "epoch-13",
      control: { activeWorks: [] },
      queue: { items: [] },
    });
    h.now.value = dStartedAt + 1_000;
    await h.tick();
    expect(await h.fixture.repo.getDelegation(d.delegationId)).toMatchObject({
      status: "delivered",
      deliveredAt: dStartedAt + 1_000,
    });
  });

  it("RT09：依赖失败时后续委派置 blocked 且不自动重试；removeMember 撤回委派并阻断依赖", async () => {
    harness = createBHarness();
    const h = harness;
    await h.seedGroup();
    await h.addMember("sess-m1");
    await h.addMember("sess-m2");
    const a = await h.tool.delegate(await freshCtx(h, "call-a"), {
      sessionId: "sess-m1",
      task: "失败前置",
      rationale: "派发",
    });
    const b = await h.tool.delegate(await freshCtx(h, "call-b"), {
      sessionId: "sess-m2",
      task: "依赖后续",
      dependsOn: [a.delegationId],
      rationale: "派发",
    });
    await h.tick();
    await h.emitTerminal("sess-m1", a.commandId!, "failed");
    expect((await h.fixture.repo.getDelegation(a.delegationId))?.status).toBe("failed");
    expect(await h.fixture.repo.getDelegation(b.delegationId)).toMatchObject({
      status: "blocked",
      attempt: 1,
    });
    expect(h.sentOfType("sendText")).toHaveLength(1);
    h.now.value = FIXTURE_NOW + 30_000;
    await h.tick();
    expect(h.sentOfType("sendText")).toHaveLength(1);

    // removeMember：先撤回/停止该成员非终态委派（保留历史），依赖未交付的后续置 blocked。
    h.now.value += 31_000;
    const c = await h.tool.delegate(await freshCtx(h, "call-c"), {
      sessionId: "sess-m1",
      task: "将被移出成员的任务",
      rationale: "派发",
    });
    const d = await h.tool.delegate(await freshCtx(h, "call-d"), {
      sessionId: "sess-m2",
      task: "依赖被移出成员的后续",
      dependsOn: [c.delegationId],
      rationale: "派发",
    });
    await h.human.removeMember({
      groupId: FIXTURE_GROUP_ID,
      sessionId: "sess-m1",
      rationale: "移出",
    });
    expect(await h.fixture.repo.getMember(FIXTURE_GROUP_ID, "sess-m1")).toBeNull();
    expect(await h.fixture.repo.getDelegation(c.delegationId)).toMatchObject({
      status: "stopped",
      stoppedBy: "system",
    });
    expect((await h.fixture.repo.getDelegation(d.delegationId))?.status).toBe("blocked");
    expect(await h.fixture.repo.listDelegationsBySession(FIXTURE_GROUP_ID, "sess-m1")).toHaveLength(
      2,
    );
  });

  it("RT07：换统筹递增组版本并撤回/停止旧组长委派，向新组长发送目标与计划摘要；改名不撤权、停用/策略收紧撤权", async () => {
    harness = createBHarness();
    const h = harness;
    await h.seedGroup();
    await h.addMember("sess-m1");
    // 新组长是已有会话：仅登记索引可见，不作为组员占用。
    h.activeSessions.add("sess-leader-2");
    const delegated = await h.tool.delegate(await freshCtx(h, "call-a"), {
      sessionId: "sess-m1",
      task: "旧组长任务",
      rationale: "派发",
    });
    expect(delegated.status).toBe("sent");
    const before = (await h.freshGroup()).authVersion;

    // 换统筹：新组长章程 + 目标摘要；旧组长委派停止。
    h.setAck(() => ({ status: "accepted" }));
    const reassigned = await h.human.reassignLeader({
      groupId: FIXTURE_GROUP_ID,
      leaderSessionId: "sess-leader-2",
      rationale: "换人",
    });
    expect(reassigned.leaderSessionId).toBe("sess-leader-2");
    expect((await h.freshGroup()).authVersion).toBe(before + 1);
    expect(await h.fixture.repo.getDelegation(delegated.delegationId)).toMatchObject({
      status: "stopped",
      stoppedBy: "system",
    });
    const leaderSends = h.sentOfType("sendText").filter((e) => e.sessionId === "sess-leader-2");
    const charter = leaderSends.find((e) => e.commandId.startsWith("coord-charter-"));
    const goal = leaderSends.find((e) => e.commandId.startsWith("coord-goal-"));
    expect(charter).toBeDefined();
    expect(goal?.commandId).toBe(`coord-goal-${FIXTURE_GROUP_ID}-leader-2`);
    expect(String(goal?.payload.text)).toContain("圆桌目标");
    expect(String(goal?.payload.text)).toContain("当前计划摘要");

    // 旧组长委派在 CLI 复核中被拒绝（组版本/组长变化）。
    expect(
      await h.bridge.checkDelegation(FIXTURE_LEADER, {
        sessionId: "sess-m1",
        commandId: delegated.commandId!,
      }),
    ).toMatchObject({ allowed: false, reasonCode: "guard.coordinationRevoked" });

    // 仅改名不递增版本、不撤权。
    const versionBeforeRename = (await h.freshGroup()).authVersion;
    const renamed = await h.human.updateGroup({
      groupId: FIXTURE_GROUP_ID,
      title: "只改标题",
      rationale: "改名",
    });
    expect(renamed.group.authVersion).toBe(versionBeforeRename);

    // 策略收紧递增版本；随后停用并停止在途委派。
    const tightened = await h.human.updateGroup({
      groupId: FIXTURE_GROUP_ID,
      policy: { maxMembers: 4 },
      rationale: "收紧",
    });
    expect(tightened.group.authVersion).toBe(versionBeforeRename + 1);
    const disabled = await h.human.updateGroup({
      groupId: FIXTURE_GROUP_ID,
      enabled: false,
      rationale: "停用",
    });
    expect(disabled.group.authVersion).toBe(versionBeforeRename + 2);
    expect(disabled.group.enabled).toBe(false);
  });

  it("RT06/RT07 复核：Host 刚发出、尚未 ACK 的 pending 委派放行；暂停/恢复重派/移出后旧命令一律拒绝", async () => {
    harness = createBHarness();
    const h = harness;
    await h.seedGroup();

    // 建员：createSession 发出瞬间委派是 pending、成员是 reserved；复核必须放行。
    let createGuard: unknown;
    h.setAck(async (envelope) => {
      if (envelope.type === "createSession") {
        createGuard = await h.bridge.checkDelegation(FIXTURE_LEADER, {
          sessionId: String(envelope.payload.sessionId),
          commandId: envelope.commandId,
        });
      }
      return { status: "accepted" };
    });
    const created = await h.tool.createMember(await freshCtx(h, "call-guard-m"), {
      brief: "负责登录模块",
      operationId: "op-guard-member",
      rationale: "目标需要新成员",
    });
    expect(createGuard).toMatchObject({ allowed: true });
    expect(created.state).toBe("reserved");

    // 索引可见转 active 后派发：sendText 发出瞬间委派仍是 pending，同样放行。
    h.activeSessions.add(created.sessionId);
    h.now.value += 1_000;
    await h.tick();
    let delegateGuard: unknown;
    h.setAck(async (envelope) => {
      if (envelope.type === "sendText") {
        delegateGuard = await h.bridge.checkDelegation(created.sessionId, {
          sessionId: created.sessionId,
          commandId: envelope.commandId,
        });
      }
      return { status: "accepted" };
    });
    const delegated = await h.tool.delegate(await freshCtx(h, "call-guard-d"), {
      sessionId: created.sessionId,
      task: "实现登录接口",
      rationale: "派发",
    });
    expect(delegateGuard).toMatchObject({ allowed: true });
    expect(delegated.status).toBe("sent");

    // 暂停：已入队委派被撤回并标恢复标记；暂停期间旧命令拒绝。
    const paused = await h.human.pauseGroup({
      groupId: FIXTURE_GROUP_ID,
      operationId: "op-guard-pause",
    });
    expect(paused.group.paused).toBe(true);
    expect(
      await h.bridge.checkDelegation(created.sessionId, {
        sessionId: created.sessionId,
        commandId: delegated.commandId!,
      }),
    ).toMatchObject({ allowed: false, reasonCode: "guard.coordinationRevoked" });

    // 恢复重派：同一委派 attempt+1 换新 commandId；旧 commandId 记录已被替换，仍必须拒绝。
    h.now.value += 31_000;
    await h.human.resumeGroup({ groupId: FIXTURE_GROUP_ID, operationId: "op-guard-resume" });
    const resumed = (await h.fixture.repo.getDelegation(delegated.delegationId))!;
    expect(resumed).toMatchObject({ attempt: 2, status: "accepted" });
    expect(resumed.commandId).not.toBe(delegated.commandId);
    expect(
      await h.bridge.checkDelegation(created.sessionId, {
        sessionId: created.sessionId,
        commandId: delegated.commandId!,
      }),
    ).toMatchObject({ allowed: false, reasonCode: "guard.coordinationRevoked" });
    expect(
      await h.bridge.checkDelegation(created.sessionId, {
        sessionId: created.sessionId,
        commandId: resumed.commandId,
      }),
    ).toMatchObject({ allowed: true });

    // 移出成员后旧命令被拒；当前组长收到的目标消息仍放行（无委派记录但不是成员执行）。
    await h.human.removeMember({
      groupId: FIXTURE_GROUP_ID,
      sessionId: created.sessionId,
      rationale: "移出",
    });
    expect(
      await h.bridge.checkDelegation(created.sessionId, {
        sessionId: created.sessionId,
        commandId: resumed.commandId,
      }),
    ).toMatchObject({ allowed: false, reasonCode: "guard.coordinationRevoked" });
    expect(
      await h.bridge.checkDelegation(FIXTURE_LEADER, {
        sessionId: FIXTURE_LEADER,
        commandId: `coord-goal-${FIXTURE_GROUP_ID}`,
      }),
    ).toMatchObject({ allowed: true });
  });
});
