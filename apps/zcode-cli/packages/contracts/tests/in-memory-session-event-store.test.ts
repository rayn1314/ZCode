import { describe, expect, it } from "vitest";

import {
  InMemorySessionEventStore,
  SessionEventType,
  createSessionEventRetentionPolicy,
  type SessionEvent,
  type SessionEventStorePort,
  type SessionId,
} from "../src/index.js";

let eventCounter = 0;
function event(
  sessionId: string,
  type: SessionEventType,
  turnId?: string,
  sequenceNumber = 0,
): SessionEvent {
  eventCounter += 1;
  return {
    id: `evt_${eventCounter}`,
    sessionId,
    type,
    turnId,
    timestamp: new Date(eventCounter),
    traceId: "trace",
    sequenceNumber,
    payload: {},
  } as unknown as SessionEvent;
}

const S = "session_a" as SessionId;

async function runTwoTurns(
  store: SessionEventStorePort,
  deltasPerTurn = 3,
): Promise<SessionEvent[]> {
  const appended: SessionEvent[] = [];
  const push = async (e: SessionEvent) => {
    appended.push(await store.append(e));
  };
  await push(event(S, SessionEventType.SessionCreated));
  await push(event(S, SessionEventType.TurnStarted, "t1"));
  for (let i = 0; i < deltasPerTurn; i += 1) {
    await push(event(S, SessionEventType.ModelStreaming, "t1"));
  }
  await push(event(S, SessionEventType.ModelComplete, "t1"));
  await push(event(S, SessionEventType.TurnComplete, "t1"));
  await push(event(S, SessionEventType.TurnStarted, "t2"));
  for (let i = 0; i < deltasPerTurn; i += 1) {
    await push(event(S, SessionEventType.ModelStreaming, "t2"));
  }
  return appended;
}

describe("InMemorySessionEventStore", () => {
  it("RET-002 序号严格递增，淘汰后 getLatestSequenceNumber 不回退，getEvents 按 seq 有序", async () => {
    const store = new InMemorySessionEventStore();
    const appended = await runTwoTurns(store);
    const seqs = appended.map((e) => e.sequenceNumber);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));

    const retained = await store.getEvents(S);
    // turn 1 的 3 条 delta 已淘汰，其余全部保留；顺序仍按 seq。
    expect(retained.map((e) => e.sequenceNumber)).toEqual(seqs.filter((seq) => seq < 3 || seq > 5));
    expect(await store.getLatestSequenceNumber(S)).toBe(seqs.length);
    // 淘汰后追加仍从计数器继续，不会复用 seq。
    const next = await store.append(event(S, SessionEventType.ModelComplete, "t2"));
    expect(next.sequenceNumber).toBe(seqs.length + 1);
  });

  it("RET-003 getEventsAfter 只含窗口内瞬态与全部非瞬态；deleteSession 后统计归零", async () => {
    const store = new InMemorySessionEventStore();
    await runTwoTurns(store);
    const after = await store.getEventsAfter(S, 1);
    expect(after.some((e) => e.turnId === "t1" && e.type === SessionEventType.ModelStreaming)).toBe(
      false,
    );
    expect(
      after.filter((e) => e.turnId === "t2" && e.type === SessionEventType.ModelStreaming),
    ).toHaveLength(3);
    expect(after.some((e) => e.type === SessionEventType.ModelComplete)).toBe(true);

    // 11 条追加（SessionCreated + 2×TurnStarted + 6 delta + ModelComplete + TurnComplete），淘汰 turn 1 的 3 条 delta。
    expect(store.getStats()).toEqual({
      sessions: 1,
      events: 8,
      evictedEvents: 3,
      mergedEvents: 0,
      retainedTransient: 3,
    });
    await store.deleteSession(S);
    expect(store.getStats()).toEqual({
      sessions: 0,
      events: 0,
      evictedEvents: 0,
      mergedEvents: 0,
      retainedTransient: 0,
    });
    expect(await store.getLatestSequenceNumber(S)).toBe(0);
  });

  it("RET-004 unbounded 与 turn-window 对同一序列产生完全相同的非瞬态事件与 seq", async () => {
    const bounded = new InMemorySessionEventStore();
    const unbounded = new InMemorySessionEventStore({ retention: "unbounded" });
    eventCounter = 0;
    const a = await runTwoTurns(bounded);
    eventCounter = 0;
    const b = await runTwoTurns(unbounded);
    expect(a.map((e) => e.sequenceNumber)).toEqual(b.map((e) => e.sequenceNumber));

    const nonTransient = (events: SessionEvent[]) =>
      events
        .filter((e) => e.type !== SessionEventType.ModelStreaming)
        .map((e) => [e.type, e.turnId, e.sequenceNumber]);
    expect(nonTransient(await bounded.getEvents(S))).toEqual(
      nonTransient(await unbounded.getEvents(S)),
    );
    expect((await unbounded.getEvents(S)).length).toBe((await bounded.getEvents(S)).length + 3);
    expect(unbounded.getStats().evictedEvents).toBe(0);
  });

  it("RET-005 多 turn 长会话下驻留事件数有界：非瞬态 + 最多两个 turn 的瞬态", async () => {
    const store = new InMemorySessionEventStore();
    const turns = 50;
    const deltas = 200;
    for (let t = 1; t <= turns; t += 1) {
      await store.append(event(S, SessionEventType.TurnStarted, `t${t}`));
      for (let i = 0; i < deltas; i += 1) {
        await store.append(event(S, SessionEventType.ModelStreaming, `t${t}`));
      }
      await store.append(event(S, SessionEventType.ModelComplete, `t${t}`));
      await store.append(event(S, SessionEventType.TurnComplete, `t${t}`));
    }
    const stats = store.getStats();
    const nonTransient = turns * 3;
    expect(stats.events).toBeLessThanOrEqual(nonTransient + 2 * deltas);
    expect(stats.retainedTransient).toBe(deltas);
    expect(stats.evictedEvents).toBe((turns - 1) * deltas);
    expect(await store.getLatestSequenceNumber(S)).toBe(turns * (deltas + 3));
  });

  it("显式 sequenceNumber 优先，计数器取最大值", async () => {
    const store = new InMemorySessionEventStore();
    await store.append(event(S, SessionEventType.SessionCreated, undefined, 10));
    const next = await store.append(event(S, SessionEventType.TurnStarted, "t1"));
    expect(next.sequenceNumber).toBe(11);
  });

  it("接受自定义策略工厂，每个 session 各自一份状态", async () => {
    let created = 0;
    const store = new InMemorySessionEventStore({
      retention: () => {
        created += 1;
        return { onAppend: () => [], collectExpired: () => [] };
      },
    });
    await store.append(event("a", SessionEventType.SessionCreated));
    await store.append(event("b", SessionEventType.SessionCreated));
    await store.append(event("a", SessionEventType.TurnStarted, "t1"));
    expect(created).toBe(2);
  });
});

describe("InMemorySessionEventStore · pruneTransientEvents", () => {
  it("RET-009 一次性 session 的瞬态事件在 grace 后被时间兜底淘汰，序号不回退", async () => {
    let nowMs = 0;
    const store = new InMemorySessionEventStore({ now: () => nowMs });
    const child = "sess_subagent_child" as SessionId;
    await store.append(event(child, SessionEventType.TurnStarted, "c1"));
    for (let i = 0; i < 5; i += 1) {
      await store.append(event(child, SessionEventType.ModelStreaming, "c1"));
    }
    await store.append(event(child, SessionEventType.ModelComplete, "c1"));
    nowMs = 10_000;
    await store.append(event(child, SessionEventType.TurnComplete, "c1"));

    expect(store.pruneTransientEvents(60_000)).toBe(0);
    expect(store.getStats().retainedTransient).toBe(5);
    expect(store.pruneTransientEvents(130_000)).toBe(5);
    expect(store.getStats()).toMatchObject({ events: 3, evictedEvents: 5, retainedTransient: 0 });
    expect(await store.getLatestSequenceNumber(child)).toBe(8);
    expect(store.pruneTransientEvents(200_000)).toBe(0);
  });

  it("RET-009 进行中 turn 的瞬态事件不受时间兜底影响", async () => {
    const store = new InMemorySessionEventStore({ now: () => 0 });
    await store.append(event(S, SessionEventType.TurnStarted, "t1"));
    await store.append(event(S, SessionEventType.ModelStreaming, "t1"));
    // 时间兜底只处理 reclaimed 的已终态轮；未终态轮有独立的 30 分钟静默期（见 RET-040）。
    expect(store.pruneTransientEvents(29 * 60_000)).toBe(0);
    expect(store.getStats().retainedTransient).toBe(1);
  });
});

describe("InMemorySessionEventStore · model_request 元数据瘦身", () => {
  function modelRequest(turnId: string, messageCount: number): SessionEvent {
    const base = event(S, SessionEventType.ModelRequest, turnId);
    return {
      ...base,
      payload: {
        messages: Array.from({ length: messageCount }, (_, i) => ({
          role: "user",
          content: `m${i}`,
        })),
        providerId: "p",
        modelId: "m",
        querySource: "repl_main_thread",
        toolCount: 3,
      },
    } as unknown as SessionEvent;
  }

  async function runTwoTurnsWithRequests(store: SessionEventStorePort) {
    const appended: SessionEvent[] = [];
    const push = async (e: SessionEvent) => {
      appended.push(await store.append(e));
    };
    await push(event(S, SessionEventType.TurnStarted, "t1"));
    await push(modelRequest("t1", 4));
    await push(event(S, SessionEventType.TurnComplete, "t1"));
    await push(event(S, SessionEventType.TurnStarted, "t2"));
    await push(modelRequest("t2", 6));
    return appended;
  }

  it("RET-011 下一 turn 开始后淘汰的 turn 只保留 messageCount，进行中 turn 与 append 返回值保持完整", async () => {
    const store = new InMemorySessionEventStore();
    const appended = await runTwoTurnsWithRequests(store);
    const requests = (await store.getEvents(S)).filter(
      (e) => e.type === SessionEventType.ModelRequest,
    );
    expect(requests).toHaveLength(2);
    const [sealed, open] = requests;
    expect(sealed?.sequenceNumber).toBe(appended[1]?.sequenceNumber);
    expect(sealed?.payload).toEqual({
      messageCount: 4,
      providerId: "p",
      modelId: "m",
      querySource: "repl_main_thread",
      toolCount: 3,
    });
    expect((open?.payload as { messages: unknown[] }).messages).toHaveLength(6);
    // live sink 拿到的是 append 返回值，必须仍含完整上下文（debug JSONL 依赖）。
    expect((appended[1]?.payload as { messages: unknown[] }).messages).toHaveLength(4);
  });

  it("RET-011 时间兜底淘汰一次性 session 时同样瘦身（会话级空闲清理前）", async () => {
    let now = 0;
    const store = new InMemorySessionEventStore({ now: () => now });
    await store.append(event(S, SessionEventType.TurnStarted, "t1"));
    await store.append(modelRequest("t1", 2));
    await store.append(event(S, SessionEventType.TurnComplete, "t1"));
    // 超过瞬态 grace（120s）但远未到会话空闲阈值：只瘦身，不整轮删。
    now = 130_000;
    store.pruneTransientEvents();
    const [request] = (await store.getEvents(S)).filter(
      (e) => e.type === SessionEventType.ModelRequest,
    );
    expect(request?.payload).not.toHaveProperty("messages");
    expect(request?.payload).toMatchObject({ messageCount: 2 });
    // 会话整体空闲超过 10 分钟后，轮次事件全部清掉（正文由 sqlite transcript 兜底）。
    now = 11 * 60_000;
    expect(store.pruneTransientEvents()).toBe(3);
    expect(await store.getEvents(S)).toEqual([]);
  });

  it("RET-011 unbounded 模式不瘦身", async () => {
    const store = new InMemorySessionEventStore({ retention: "unbounded" });
    await runTwoTurnsWithRequests(store);
    const requests = (await store.getEvents(S)).filter(
      (e) => e.type === SessionEventType.ModelRequest,
    );
    expect(requests.map((e) => (e.payload as { messages: unknown[] }).messages.length)).toEqual([
      4, 6,
    ]);
  });
});

describe("InMemorySessionEventStore · 单 turn 行数兜底", () => {
  const LONG = "long";

  function delta(text: string): SessionEvent {
    const base = event(S, SessionEventType.ModelStreaming, LONG);
    return {
      ...base,
      payload: {
        kind: "text_delta",
        delta: text,
        done: false,
        assistantMessageId: "m1",
        partId: "p1",
      },
    } as unknown as SessionEvent;
  }

  function status(): SessionEvent {
    return event(S, SessionEventType.ModelNetworkStatus, LONG);
  }

  it("RET-018 长 turn 灌 5000 条 delta：驻留行数封顶、文本逐字保留、seq 不回退", async () => {
    const store = new InMemorySessionEventStore();
    await store.append(event(S, SessionEventType.TurnStarted, LONG));
    const total = 5_000;
    for (let i = 0; i < total; i += 1) {
      await store.append(delta("x"));
    }
    await store.append(event(S, SessionEventType.ModelComplete, LONG));

    const retained = await store.getEvents(S);
    const deltas = retained.filter((e) => e.type === SessionEventType.ModelStreaming);
    // 单 turn 瞬态驻留被上限封顶，而不是随 turn 时长无限涨。
    expect(store.getStats().retainedTransient).toBeLessThanOrEqual(2_000);
    expect(deltas.length).toBeGreaterThan(0);
    // 全部保留 delta 拼接 === 全量文本（合并只减行、不减内容）。
    const text = deltas
      .slice()
      .sort((a, b) => a.sequenceNumber - b.sequenceNumber)
      .map((e) => (e.payload as { delta: string }).delta)
      .join("");
    expect(text).toBe("x".repeat(total));
    // 非瞬态一行不少，顺序仍按 seq 递增。
    expect(retained.filter((e) => e.type !== SessionEventType.ModelStreaming)).toHaveLength(2);
    const seqs = retained.map((e) => e.sequenceNumber);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(store.getStats().mergedEvents).toBeGreaterThan(0);
    expect(await store.getLatestSequenceNumber(S)).toBe(total + 2);
    const next = await store.append(event(S, SessionEventType.ModelComplete, LONG));
    expect(next.sequenceNumber).toBe(total + 3);
    // 继续灌更久（模拟数小时的重试 turn），行数仍封顶、文本仍完整。
    for (let i = 0; i < 4_000; i += 1) {
      await store.append(delta("y"));
    }
    const after = await store.getEvents(S);
    expect(store.getStats().retainedTransient).toBeLessThanOrEqual(2_000);
    const text2 = after
      .filter((e) => e.type === SessionEventType.ModelStreaming)
      .slice()
      .sort((a, b) => a.sequenceNumber - b.sequenceNumber)
      .map((e) => (e.payload as { delta: string }).delta)
      .join("");
    expect(text2).toBe("x".repeat(total) + "y".repeat(4_000));
  });

  it("RET-019 状态类瞬态灌爆时按上限收敛，最新状态与 delta 文本都在", async () => {
    const store = new InMemorySessionEventStore();
    await store.append(event(S, SessionEventType.TurnStarted, LONG));
    for (let i = 0; i < 100; i += 1) {
      await store.append(delta("y"));
    }
    for (let i = 0; i < 2_500; i += 1) {
      await store.append(status());
    }
    const retained = await store.getEvents(S);
    const statuses = retained.filter((e) => e.type === SessionEventType.ModelNetworkStatus);
    const deltas = retained.filter((e) => e.type === SessionEventType.ModelStreaming);
    // 单 turn 的瞬态驻留被上限封顶（观察到的 2500 条不会全部留下）。
    expect(store.getStats().retainedTransient).toBeLessThanOrEqual(2_000);
    expect(statuses.length).toBeLessThan(2_500);
    expect(store.getStats().evictedEvents).toBeGreaterThan(0);
    // 保留的是最新的一批状态；最旧的已淘汰。
    expect(statuses.at(-1)?.sequenceNumber).toBe(2_601);
    expect(statuses[0]?.sequenceNumber).toBeGreaterThan(102);
    // delta 已合并成一行，文本完整。
    expect(deltas).toHaveLength(1);
    expect((deltas[0]?.payload as { delta: string }).delta).toBe("y".repeat(100));
  });

  it("RET-020 unbounded 模式不做单 turn 行数兜底（对照测试要求逐行保真）", async () => {
    const store = new InMemorySessionEventStore({ retention: "unbounded" });
    await store.append(event(S, SessionEventType.TurnStarted, LONG));
    const total = 5_000;
    for (let i = 0; i < total; i += 1) {
      await store.append(delta("x"));
    }
    const stats = store.getStats();
    expect(stats.retainedTransient).toBe(total);
    expect(stats.events).toBe(total + 1);
    expect(stats.mergedEvents).toBe(0);
    expect(stats.evictedEvents).toBe(0);
  });
});

describe("InMemorySessionEventStore · 非瞬态整轮淘汰", () => {
  function turnEvents(turnId: string): SessionEvent[] {
    return [
      event(S, SessionEventType.TurnStarted, turnId),
      event(S, SessionEventType.ModelComplete, turnId),
      event(S, SessionEventType.ToolCallScheduled, turnId),
      event(S, SessionEventType.ModelComplete, turnId),
      event(S, SessionEventType.TurnComplete, turnId),
    ];
  }

  function createTinyStore(): InMemorySessionEventStore {
    return new InMemorySessionEventStore({
      retention: () =>
        createSessionEventRetentionPolicy("turn-window", {
          retainedTurnLimit: 10,
          retainedTurnTarget: 6,
        }),
    });
  }

  it("RET-034 越线时整轮移除旧轮，保留首轮/最后一轮/未终态轮；序号不回退且截断水位可读", async () => {
    const store = createTinyStore();
    const t1 = turnEvents("t1");
    const t2 = turnEvents("t2");
    for (const e of [...t1, ...t2]) await store.append(e);
    // t3 开轮：11 行 > 10，t2（非首轮、非最后一轮、已终态）被整轮淘汰。
    const t3Start = await store.append(event(S, SessionEventType.TurnStarted, "t3"));
    expect(t3Start.sequenceNumber).toBe(11);

    const retained = await store.getEvents(S);
    expect(retained.map((e) => e.turnId)).toEqual(["t1", "t1", "t1", "t1", "t1", "t3"]);
    // 淘汰不会让序号回退：后续 append 继续使用高水位。
    expect(await store.getLatestSequenceNumber(S)).toBe(11);
    const next = await store.append(event(S, SessionEventType.ModelComplete, "t3"));
    expect(next.sequenceNumber).toBe(12);
    // 截断水位 = 被整轮删除事件里的最大 seq，消费者据此识别内存事件的连续性边界。
    expect(store.getPrunedBeforeSequenceNumber(S)).toBe(10);
  });

  it("RET-035 最后一轮（未终态）永远不会被整轮淘汰", async () => {
    const store = createTinyStore();
    for (const e of [...turnEvents("t1"), ...turnEvents("t2")]) await store.append(e);
    // t1 是首轮、t2 是最后一轮：超限也没有可淘汰对象；继续追加仍在 t2 的长轮也无害。
    for (let i = 0; i < 20; i += 1) {
      await store.append(event(S, SessionEventType.ModelComplete, "t2"));
    }
    const retained = await store.getEvents(S);
    expect(retained.filter((e) => e.turnId === "t1")).toHaveLength(5);
    expect(retained.filter((e) => e.turnId === "t2")).toHaveLength(25);
    expect(store.getPrunedBeforeSequenceNumber(S)).toBe(0);
  });

  it("RET-036 unbounded 模式不做整轮淘汰（逐行保真对照）", async () => {
    const store = new InMemorySessionEventStore({ retention: "unbounded" });
    for (let turn = 0; turn < 5; turn += 1) {
      for (const e of turnEvents(`t${turn}`)) await store.append(e);
    }
    expect((await store.getEvents(S)).length).toBe(25);
    expect(store.getPrunedBeforeSequenceNumber(S)).toBe(0);
  });
});

describe("InMemorySessionEventStore · 会话级空闲清理", () => {
  function singleTurn(turnId: string, messageCount: number): SessionEvent[] {
    return [
      event(S, SessionEventType.TurnStarted, turnId),
      ...Array.from({ length: messageCount }, () =>
        event(S, SessionEventType.ModelComplete, turnId),
      ),
      event(S, SessionEventType.TurnComplete, turnId),
    ];
  }

  it("RET-037 一次性单轮会话（subagent child）空闲超过阈值后整轮清空，序号不回退", async () => {
    let nowMs = 0;
    const store = new InMemorySessionEventStore({ now: () => nowMs });
    const events = singleTurn("child-turn", 40);
    for (const e of events) await store.append(e);
    expect((await store.getEvents(S)).length).toBe(42);

    // 未到空闲阈值：保留（行数上限不会动首轮/最后一轮）。
    expect(store.pruneTransientEvents(9 * 60_000)).toBe(0);
    expect((await store.getEvents(S)).length).toBe(42);

    // 超过 10 分钟空闲：整个会话的轮次事件一起清掉，正文仍由 sqlite transcript 兜底。
    expect(store.pruneTransientEvents(11 * 60_000)).toBe(42);
    expect(await store.getEvents(S)).toEqual([]);
    expect(await store.getLatestSequenceNumber(S)).toBe(42);
    expect(store.getPrunedBeforeSequenceNumber(S)).toBe(42);
  });

  it("RET-038 未终态轮或运行中后台任务阻止会话级清理", async () => {
    let nowMs = 0;
    const store = new InMemorySessionEventStore({ now: () => nowMs });
    await store.append(event(S, SessionEventType.TurnStarted, "open-turn"));
    await store.append({
      ...event(S, SessionEventType.BackgroundTaskStarted, "open-turn"),
      payload: { taskId: "bg-1", status: "running" },
    } as SessionEvent);
    expect(store.pruneTransientEvents(11 * 60_000)).toBe(0);
    expect((await store.getEvents(S)).length).toBe(2);

    await store.append({
      ...event(S, SessionEventType.BackgroundTaskCompleted, "open-turn"),
      payload: { taskId: "bg-1", status: "completed" },
    } as SessionEvent);
    // 后台任务结束后轮次仍未终态：未到未终态轮的额外静默期（30 分钟），依旧不清。
    expect(store.pruneTransientEvents(29 * 60_000)).toBe(0);

    await store.append(event(S, SessionEventType.TurnComplete, "open-turn"));
    // 终态后重新累计空闲（最后一次 append 是 TurnComplete）：31 分钟 > 阈值 → 整轮清空。
    expect(store.pruneTransientEvents(31 * 60_000)).toBe(4);
    expect(await store.getEvents(S)).toEqual([]);
  });

  it("RET-040 被遗弃的子代理轮次（永不 TurnComplete）在会话静默 30 分钟后随会话一起清空", async () => {
    let nowMs = 0;
    const store = new InMemorySessionEventStore({ now: () => nowMs });
    // 崩溃 / 被遗弃的 child 只会留下 TurnStarted 与中途事件，永远没有 TurnComplete；
    // 若无条件保护未终态轮，这些行会一直驻留（事故现场 126 个 child 的成因）。
    await store.append(event(S, SessionEventType.TurnStarted, "abandoned-child"));
    for (let i = 0; i < 30; i += 1) {
      await store.append(event(S, SessionEventType.ModelComplete, "abandoned-child"));
    }
    expect((await store.getEvents(S)).length).toBe(31);

    expect(store.pruneTransientEvents(29 * 60_000)).toBe(0);
    expect(store.pruneTransientEvents(31 * 60_000)).toBe(31);
    expect(await store.getEvents(S)).toEqual([]);
  });
});

describe("InMemorySessionEventStore · 空闲清理的队列保护", () => {
  it("RET-039 有未消费的排队输入时不做会话级清理，drain 之后才清理", async () => {
    let now = 0;
    const store = new InMemorySessionEventStore({ now: () => now });
    await store.append(event(S, SessionEventType.TurnStarted, "t1"));
    await store.append(event(S, SessionEventType.TurnComplete, "t1"));
    await store.append({
      ...event(S, SessionEventType.TurnSteerQueued, "t2"),
      payload: { pendingInputId: "p1", input: "next question" },
    } as SessionEvent);
    expect(store.pruneTransientEvents(11 * 60_000)).toBe(0);
    expect((await store.getEvents(S)).length).toBe(3);

    await store.append({
      ...event(S, SessionEventType.TurnSteerDrained, "t2"),
      payload: { pendingInputIds: ["p1"], targetTurnId: "t2", injectedMessageIds: [] },
    } as SessionEvent);
    // 最后一次 append 是 drain：重新累计空闲后整体清理（含 drain 事件自身）。
    expect(store.pruneTransientEvents(30 * 60_000)).toBe(4);
    expect(await store.getEvents(S)).toEqual([]);
  });
});
