import type { ModelStreamingKind, ModelStreamingPayload, SessionEvent } from "./session.events.js";
import { SessionEventType } from "./session.events.js";

/**
 * 与消息流同频的瞬态事件。
 * 它们仍经 event store 分配 seq 并交给 live sink，但 turn 结束并被下一 turn 取代后即可从内存淘汰：
 * 已完成 turn 的文本由持久化消息重新合成，reducer / rewind / fork / checkpoint 不消费这些类型。
 */
export const TRANSIENT_SESSION_EVENT_TYPES: ReadonlySet<SessionEventType> = new Set([
  SessionEventType.ModelStreaming,
  SessionEventType.ToolCallProgress,
  SessionEventType.StreamingToolLedgerUpdated,
  SessionEventType.ModelNetworkStatus,
]);

/**
 * sealed turn 没有后继 turn 时的时间兜底。
 * subagent 子 session 只有一个 turn，永远等不到下一个 turn_started，
 * 真机上一次子 session 留下约 1 万条 delta 直到 record 被池子回收；
 * 由 60s 采样节拍调用 `collectExpired`，超过 grace 的 sealed turn 一并淘汰。
 */
export const SEALED_TURN_TRANSIENT_GRACE_MS = 120_000;

export function isTransientSessionEvent(event: Pick<SessionEvent, "type">): boolean {
  return TRANSIENT_SESSION_EVENT_TYPES.has(event.type);
}

/**
 * sealed turn 淘汰时 `model_request` 驻留副本的元数据瘦身（spec 同上"model_request 元数据瘦身"）。
 * Bug 根因：`messages` 是每次模型请求的完整上下文，每个工具迭代一条且作为非瞬态永久驻留；
 * compact 只截断后续请求，不回收已驻留事件，长会话实测 event store 驻留随轮次线性涨约 150MB。
 * 内存 store 的读者只用 `messages.length`，live sink（debug JSONL）拿的是 append 返回的完整对象，
 * 因此只把驻留副本换成 `messageCount`，事件 id / seq / 其它 payload 字段保持不变。
 */
export function slimRetainedModelRequest(event: SessionEvent): SessionEvent {
  if (event.type !== SessionEventType.ModelRequest) {
    return event;
  }
  const payload = event.payload as { messages?: unknown } | null | undefined;
  if (!payload || !Array.isArray(payload.messages)) {
    return event;
  }
  const { messages, ...metadata } = payload;
  return { ...event, payload: { ...metadata, messageCount: messages.length } } as SessionEvent;
}

export type SessionEventRetentionMode = "unbounded" | "turn-window";

/**
 * 非瞬态事件的每会话整轮上限（spec: bootstrap/spec/v4-detached-publisher-and-event-retention.md）。
 * 瞬态事件已有 turn 窗口与单 turn 行数兜底；非瞬态（tool result / model complete / 轮边界 /
 * permission / background task 等）此前只增不减，21 个常驻会话实测驻留 18.4 万行。
 *
 * 淘汰不能按行随机切：一行 tool result 与它所在的轮次、后续轮的重放顺序耦合。所以单位是整轮：
 * 只淘汰已终态、已被后续 TurnStarted 证明持久化完成、且不是会话首轮/最后一轮的轮次。
 * 每会话保留上限 4000、淘汰目标 3200（80%）留滞回，避免每来一行就全表扫描。
 */
export const RETAINED_EVENT_TURN_LIMIT = 4_000;
export const RETAINED_EVENT_TURN_TARGET = 3_200;
/** 一次扫描没能腾出空间（例如可淘汰轮次全被保护区挡住）时，多攒这么多行再扫一次，避免 O(n²)。 */
const RETAINED_TURN_RESCAN_STEP = 1_000;

/**
 * 会话级空闲整轮清理阈值（spec 同名“收窄优化”）。
 *
 * 行数上限只保护「首轮 / 最后一轮 / 未终态轮」，所以一次性 subagent child（单轮）与刚结束的
 * 会话永远不满足整轮淘汰条件。但 detached child 的事件按 child sessionId 落在父 record 的
 * event store 里，publisher 释放（v4-gateway 的 idle 回收）不会顺带删这些行——
 * 126 个 child × 每 child 上千行就是这样累积的。
 *
 * 因此补一条更窄的路径：整个会话 10 分钟没有新 append、所有轮次都已终态、没有运行中的
 * 后台任务 → 把这一个 session 的全部轮次事件一起清掉。正文以 sqlite transcript 为准，
 * 冷恢复可完整重建；已连接订阅者读的是 publisher 投影，不读 event store，所以对在线界面无感。
 * 这条路径是「会话已不活跃」的收窄实现，与行数上限的保护规则互不替代。
 */
export const RETAINED_EVENT_SESSION_IDLE_MS = 10 * 60_000;

/**
 * 未终态轮次的额外静默期：会话整体连续这么久没有任何 append，才允许连「未终态轮」一起清。
 *
 * 未终态轮通常就是「正在跑」，10 分钟静默不足以判死。但崩溃 / 被遗弃的子代理不会再产生
 * TurnComplete，无条件保护等于让它们留下的行永远无法回收——事故现场 126 个 child publisher
 * 就是这样累积到 18.4 万行。所以给未终态轮一条更长的静默期，代价是「真正跑了 30 分钟以上
 * 且中途完全无事件的工具」的驻留事件会被清掉（正文以 sqlite transcript 为准，在线订阅者读
 * publisher 投影，memory-only 事实由后台任务 / 排队输入两条保护单独兜住）。
 */
export const RETAINED_EVENT_STALE_OPEN_TURN_MS = 30 * 60_000;

export interface SessionEventRetentionLimits {
  /** 非瞬态整轮淘汰的触发上限；缺省 {@link RETAINED_EVENT_TURN_LIMIT}。 */
  retainedTurnLimit?: number;
  /** 淘汰目标；缺省 {@link RETAINED_EVENT_TURN_TARGET}。 */
  retainedTurnTarget?: number;
  /** 会话级空闲清理阈值；缺省 {@link RETAINED_EVENT_SESSION_IDLE_MS}。 */
  sessionIdlePurgeMs?: number;
  /** 未终态轮的额外静默期；缺省 {@link RETAINED_EVENT_STALE_OPEN_TURN_MS}。 */
  staleOpenTurnMs?: number;
}

/**
 * 单 turn 驻留行数上限（spec 同上"单 turn 行数兜底"）。
 * turn 窗口只保证"最多两个 turn 的瞬态"，不限制单个 turn 有多长：重试退避会把一个 turn
 * 拖到数小时（真机实测单个 turn 9798s），期间流式 delta / 网络状态 / 工具进度只进不出，
 * 进程内 15 个 session 叠加实测 eventStore 驻留 27 万行 / 堆 380MB。
 */
export const TRANSIENT_TURN_ROW_LIMIT = 2_000;
/** 裁剪目标：低于触发线留滞后，避免每条 delta 都触发一次 O(n) 扫描。 */
export const TRANSIENT_TURN_ROW_TARGET = 1_000;

/**
 * 可合并的流式增量 kind。`start` / `text_start` / `text_end` 等边界 kind 不参与：
 * 冷恢复与子代理观察靠它们判断"这条消息有完整 live 流"。
 */
const MERGEABLE_STREAMING_KINDS: ReadonlySet<ModelStreamingKind> = new Set([
  "text_delta",
  "reasoning_delta",
  "tool_input_delta",
]);

function mergeableStreamingDelta(event: SessionEvent): ModelStreamingPayload | undefined {
  if (event.type !== SessionEventType.ModelStreaming) {
    return undefined;
  }
  const payload = event.payload as ModelStreamingPayload | null | undefined;
  if (!payload || payload.done === true || typeof payload.delta !== "string") {
    return undefined;
  }
  if (!payload.kind || !MERGEABLE_STREAMING_KINDS.has(payload.kind)) {
    return undefined;
  }
  return payload;
}

function sameStream(a: ModelStreamingPayload, b: ModelStreamingPayload): boolean {
  return (
    a.kind === b.kind &&
    a.assistantMessageId === b.assistantMessageId &&
    a.partId === b.partId &&
    a.toolCallId === b.toolCallId
  );
}

export interface OversizedTurnRowTrim {
  evictedEvents: number;
  /** 锚点事件 id → 合并后的事件；锚点本身的 seq / timestamp 不变。 */
  mergedByEventId: Map<string, SessionEvent>;
  mergedEvents: number;
  /** 被合并走或直接淘汰的事件 id。 */
  removedEventIds: Set<string>;
  turnId: string;
}

interface TurnTrimPlan {
  mergedByEventId: Map<string, SessionEvent>;
  removedEventIds: Set<string>;
  mergedEvents: number;
  evictedEvents: number;
}

/**
 * 单个 turn 的驻留行数兜底（纯函数，无 IO）。
 *
 * 两级处理，先保文本、后丢冗余：
 * 1. 把同一 part 的连续 delta 合并成一条（`delta` 拼接，文本不变）——重试拉长的 turn 里
 *    行数的大头是逐个 token 的 delta，合并后一个 part 只剩一行。
 * 2. 合并后仍超目标行数时，从最旧侧淘汰瞬态事件：先淘汰状态类（网络状态 / 工具进度 /
 *    runtime 账本，都是"最新态覆盖旧态"的冗余行），最后才动合并后的 delta 行。
 *
 * 非瞬态事件与 seq 计数器一律不动；被移除的行留下的 seq 空洞与既有淘汰一致（消费者按
 * `getLatestSequenceNumber` / `record.lastSeq` 取游标，不回退）。
 */
export function trimOversizedTurns(
  events: readonly SessionEvent[],
  limit: number = TRANSIENT_TURN_ROW_LIMIT,
  target: number = TRANSIENT_TURN_ROW_TARGET,
): OversizedTurnRowTrim[] {
  const plan = new Map<string, TurnTrimPlan>();
  const rowsByTurn = new Map<string, number>();
  for (const event of events) {
    if (!event.turnId || !isTransientSessionEvent(event)) {
      continue;
    }
    rowsByTurn.set(event.turnId, (rowsByTurn.get(event.turnId) ?? 0) + 1);
  }
  for (const [turnId, rows] of rowsByTurn) {
    if (rows <= limit) {
      continue;
    }
    const turnEvents: SessionEvent[] = [];
    for (const event of events) {
      if (event.turnId === turnId) {
        turnEvents.push(event);
      }
    }
    plan.set(turnId, planTurnTrim(turnEvents, target));
  }
  if (plan.size === 0) {
    return [];
  }
  return [...plan].map(([turnId, entry]) => ({ turnId, ...entry }));
}

function planTurnTrim(turnEvents: readonly SessionEvent[], target: number): TurnTrimPlan {
  const mergedByEventId = new Map<string, SessionEvent>();
  const removedEventIds = new Set<string>();
  let mergedEvents = 0;
  // 合并后仍存活的行（锚点或未参与合并的事件），按原顺序。
  const survivors: SessionEvent[] = [];

  let index = 0;
  while (index < turnEvents.length) {
    const event = turnEvents[index]!;
    const payload = mergeableStreamingDelta(event);
    if (!payload) {
      survivors.push(event);
      index += 1;
      continue;
    }
    let end = index + 1;
    let delta = payload.delta;
    while (end < turnEvents.length) {
      const next = turnEvents[end]!;
      const nextPayload = mergeableStreamingDelta(next);
      if (!nextPayload || !sameStream(nextPayload, payload)) {
        break;
      }
      delta += nextPayload.delta;
      removedEventIds.add(String(next.id));
      mergedEvents += 1;
      end += 1;
    }
    survivors.push(end - index > 1 ? { ...event, payload: { ...payload, delta } } : event);
    if (end - index > 1) {
      mergedByEventId.set(String(event.id), survivors[survivors.length - 1]!);
    }
    index = end;
  }

  // 仍超目标：先淘汰状态类瞬态，再淘汰 delta 行；都从最旧侧开始。
  let evictedEvents = 0;
  let remainingTransient = survivors.filter(isTransientSessionEvent).length;
  const overTarget = (): boolean => remainingTransient > target;
  for (const allowStreaming of [false, true]) {
    for (let i = 0; i < survivors.length && overTarget(); i += 1) {
      const candidate = survivors[i]!;
      if (removedEventIds.has(String(candidate.id))) {
        continue;
      }
      if (!isTransientSessionEvent(candidate)) {
        continue;
      }
      if (!allowStreaming && candidate.type === SessionEventType.ModelStreaming) {
        continue;
      }
      removedEventIds.add(String(candidate.id));
      mergedByEventId.delete(String(candidate.id));
      evictedEvents += 1;
      remainingTransient -= 1;
    }
  }

  return { mergedByEventId, removedEventIds, mergedEvents, evictedEvents };
}

export interface SessionEventRetentionPolicy {
  /**
   * 每次 append 后调用一次。返回值是应从内存淘汰其瞬态事件的 turnId 列表；空数组表示不淘汰。
   * 策略只看事件序列本身，不依赖持久化结果。
   */
  onAppend(
    event: Pick<SessionEvent, "type" | "turnId"> & { payload?: unknown },
    nowMs: number,
  ): readonly string[];
  /**
   * 时间兜底：返回在 `nowMs - graceMs` 之前就已结束、且至今没有后继 turn 的 sealed turnId 列表，
   * 并把它们从待淘汰集合移除。由低频 tick 调用。
   */
  collectExpired(nowMs: number, graceMs: number): readonly string[];
  /**
   * 单 turn 瞬态行数兜底：返回需要按行裁剪的 turn（超 `TRANSIENT_TURN_ROW_LIMIT`）。
   * turn 窗口只封顶"几个 turn"，不封顶"一个 turn 有多长"；退避重试能把一个 turn 拖数小时。
   * `unbounded` 不实现（对照测试要求它逐行保真）。
   */
  trimOversizedTurns?(events: readonly SessionEvent[]): OversizedTurnRowTrim[];
  /**
   * 非瞬态事件整轮淘汰：会话驻留行数越过 `retainedTurnLimit` 时，返回应按从旧到新整轮移除的
   * turnId；空数组表示本轮不淘汰或没有可淘汰的轮次。
   *
   * 不变式（调用方必须整轮移除这些 turn 的全部事件）：
   * - 只淘汰已终态的轮次：崩溃/parked 的未终态轮次永远保留，避免把「正在跑」的轮清掉；
   * - 最后一轮与会话首轮永远保留：最后一轮是用户当前上下文，首轮用于定位会话起点；
   * - 有运行中后台任务的轮次保留：`background_task_*` 是 memory-only 事实，冷恢复没有其它来源；
   * - 只淘汰「已有后继 TurnStarted」的轮次：后继轮开始意味着上一轮已经持久化，
   *   冷恢复可以从 sqlite transcript 完整重建（证据见 spec）；
   * - 同一轮内的瞬态行由既有 turn 窗口/行数兜底独立处理，这里只算非瞬态行。
   * `unbounded` 不实现（对照测试要求它逐行保真）。
   */
  collectRetainedTurnOverflow?(): readonly string[];
  /**
   * 会话级空闲清理：整个会话超过 `sessionIdlePurgeMs` 没有 append、所有轮次已终态、
   * 没有运行中后台任务、没有未消费的排队输入时，返回该会话全部 turnId（包括首轮与最后一轮），
   * 调用方整轮移除。
   *
   * 这是行数上限的补充而不是替代：行数上限在会话活跃时也生效，但必须保留首轮/最后一轮；
   * 本路径只处理「已经静止的老会话」（detached child 与切走后不再更新的会话），
   * 是全量释放 child 事件的唯一入口。由低频 tick 调用。
   */
  collectIdleSessionTurns?(nowMs: number): readonly string[];
}

const NO_EVICTION: readonly string[] = [];

function createUnboundedRetention(): SessionEventRetentionPolicy {
  return { onAppend: () => NO_EVICTION, collectExpired: () => NO_EVICTION };
}

interface BackgroundTaskRef {
  status: string;
  taskId: string;
}

function backgroundTaskRef(event: {
  type: SessionEventType;
  payload?: unknown;
}): BackgroundTaskRef | null {
  if (
    event.type !== SessionEventType.BackgroundTaskStarted &&
    event.type !== SessionEventType.BackgroundTaskUpdated &&
    event.type !== SessionEventType.BackgroundTaskCompleted
  ) {
    return null;
  }
  const payload = event.payload as { taskId?: unknown; status?: unknown } | null | undefined;
  if (!payload || typeof payload.taskId !== "string" || typeof payload.status !== "string") {
    return null;
  }
  return { taskId: payload.taskId, status: payload.status };
}

function payloadString(event: { payload?: unknown }, key: string): string | null {
  const payload = event.payload as Record<string, unknown> | null | undefined;
  const value = payload?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function payloadStringArray(event: { payload?: unknown }, key: string): readonly string[] {
  const payload = event.payload as Record<string, unknown> | null | undefined;
  const value = payload?.[key];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
}

/**
 * turn 窗口策略：`turn_complete` / `turn_error` 只把 turn 标为已结束（sealed），
 * 等下一个 `turn_started` 到达时再一次性淘汰所有 sealed turn 的瞬态事件（一 turn 滞后）。
 * 滞后的原因：turn 刚结束时消息可能尚未落盘，冷恢复仍要靠内存瞬态事件拼文本；
 * 下一 turn 开始意味着用户又发了消息，上一 turn 必定已持久化。
 */
function createTurnWindowRetention(
  limits: SessionEventRetentionLimits = {},
): SessionEventRetentionPolicy {
  const openTurns = new Set<string>();
  const sealedAt = new Map<string, number>();
  /**
   * 整轮淘汰用的终态集合。不能复用 `sealedAt`：后者在下一个 TurnStarted 时会被整体清空
   * （只服务瞬态事件的一 turn 滞后），而整轮淘汰恰恰只发生在有后继轮之后。
   */
  const retainedSealedTurns = new Set<string>();
  // ── 非瞬态整轮淘汰的状态（每次 append O(1) 维护，只在越线时线性规划一次）──
  const retainedTurnLimit = limits.retainedTurnLimit ?? RETAINED_EVENT_TURN_LIMIT;
  const retainedTurnTarget = Math.min(
    limits.retainedTurnTarget ?? RETAINED_EVENT_TURN_TARGET,
    retainedTurnLimit,
  );
  const sessionIdlePurgeMs = Math.max(
    0,
    limits.sessionIdlePurgeMs ?? RETAINED_EVENT_SESSION_IDLE_MS,
  );
  const staleOpenTurnMs = Math.max(
    sessionIdlePurgeMs,
    limits.staleOpenTurnMs ?? RETAINED_EVENT_STALE_OPEN_TURN_MS,
  );
  /** 首见顺序；最后一轮与首轮都按它判断（合成/旧会话没有 TurnStarted 时也能兜住）。 */
  const turnOrder: string[] = [];
  const knownTurns = new Set<string>();
  const rowsByTurn = new Map<string, number>();
  let retainedRows = 0;
  let nextOverflowScanAt = retainedTurnLimit + 1;
  /** 会话级空闲清理的时钟：最后一次 append；从未 append 过不做清理。 */
  let lastAppendAt = 0;
  let hasAppended = false;
  /** 运行中的后台任务 → 拥有它的轮次；这些轮次是 memory-only 事实的来源，不能整轮删。 */
  const openBackgroundTaskTurns = new Map<string, string>();
  /**
   * 仍在队列里的用户输入（`TurnSteerQueued` 未 drain/discard/promote）。
   * 队列项只存在于内存事件里（冷恢复靠 `queueStateEventIndexes` 从内存事件重建），
   * 会话级空闲清理必须让路，否则用户排好的输入会在界面上凭空消失。
   */
  const pendingInputIds = new Set<string>();

  return {
    onAppend(event, nowMs) {
      hasAppended = true;
      lastAppendAt = nowMs;
      const turnId = event.turnId ? String(event.turnId) : null;
      if (turnId) {
        if (!knownTurns.has(turnId)) {
          knownTurns.add(turnId);
          turnOrder.push(turnId);
        }
        if (!isTransientSessionEvent(event)) {
          rowsByTurn.set(turnId, (rowsByTurn.get(turnId) ?? 0) + 1);
          retainedRows += 1;
        }
      }
      const backgroundTask = backgroundTaskRef(event);
      if (backgroundTask) {
        // 后台任务的生命周期可以跨轮：只有终态才解除对拥有轮的保护区。
        if (backgroundTask.status === "running") {
          const owner = turnId ?? turnOrder[turnOrder.length - 1];
          if (owner) openBackgroundTaskTurns.set(backgroundTask.taskId, owner);
        } else if (openBackgroundTaskTurns.delete(backgroundTask.taskId)) {
          // 保护区刚释放：允许下一轮 append 立即重扫，不必等攒满退避步长。
          if (retainedRows > retainedTurnLimit) nextOverflowScanAt = retainedRows;
        }
      }
      // 队列项是 memory-only 事实：跟踪未完成的 pendingInputId，保护会话级空闲清理。
      if (event.type === SessionEventType.TurnSteerQueued) {
        const id = payloadString(event, "pendingInputId");
        if (id) pendingInputIds.add(id);
      } else if (
        event.type === SessionEventType.TurnSteerDrained ||
        event.type === SessionEventType.TurnSteerDiscarded
      ) {
        for (const id of payloadStringArray(event, "pendingInputIds")) pendingInputIds.delete(id);
      } else if (event.type === SessionEventType.SessionInputPromoted) {
        const id = payloadString(event, "pendingInputId");
        if (id) pendingInputIds.delete(id);
      }
      if (!turnId) {
        return NO_EVICTION;
      }
      switch (event.type) {
        case SessionEventType.TurnStarted: {
          const evict = [...sealedAt.keys()].filter((sealed) => sealed !== turnId);
          sealedAt.clear();
          openTurns.add(turnId);
          retainedSealedTurns.delete(turnId);
          // 「最后一轮」移动了：上一轮现在可淘汰，立即允许重扫。
          if (retainedRows > retainedTurnLimit) nextOverflowScanAt = retainedRows;
          return evict;
        }
        case SessionEventType.TurnComplete:
        case SessionEventType.TurnError: {
          openTurns.delete(turnId);
          retainedSealedTurns.add(turnId);
          if (!sealedAt.has(turnId)) {
            sealedAt.set(turnId, nowMs);
          }
          return NO_EVICTION;
        }
        default:
          return NO_EVICTION;
      }
    },
    collectExpired(nowMs, graceMs) {
      const expired: string[] = [];
      for (const [turnId, at] of sealedAt) {
        if (nowMs - at >= graceMs) {
          expired.push(turnId);
        }
      }
      for (const turnId of expired) {
        sealedAt.delete(turnId);
      }
      return expired;
    },
    // 与 turn 生命周期无关，只看行数：进行中的长 turn 同样受此上限约束。
    trimOversizedTurns(events) {
      return trimOversizedTurns(events, TRANSIENT_TURN_ROW_LIMIT, TRANSIENT_TURN_ROW_TARGET);
    },
    collectRetainedTurnOverflow() {
      if (retainedRows <= retainedTurnLimit || retainedRows < nextOverflowScanAt) {
        return NO_EVICTION;
      }
      const firstTurnId = turnOrder[0];
      const latestTurnId = turnOrder[turnOrder.length - 1];
      const protectedTurnIds = new Set(openBackgroundTaskTurns.values());
      const evicted: string[] = [];
      let projectedRows = retainedRows;
      for (const turnId of turnOrder) {
        if (projectedRows <= retainedTurnTarget) break;
        // 首轮（定位起点）与最后一轮（用户当前上下文）永远保留。
        if (turnId === firstTurnId || turnId === latestTurnId) continue;
        // 未终态轮永远保留；只认显式 TurnStarted→TurnComplete/TurnError。
        if (openTurns.has(turnId) || !retainedSealedTurns.has(turnId)) continue;
        if (protectedTurnIds.has(turnId)) continue;
        const rows = rowsByTurn.get(turnId) ?? 0;
        if (rows === 0) continue;
        evicted.push(turnId);
        projectedRows -= rows;
      }
      if (evicted.length === 0) {
        // 没有可淘汰的轮次：退到「再攒一批」再扫，避免每条 append 都全表规划。
        nextOverflowScanAt = retainedRows + RETAINED_TURN_RESCAN_STEP;
        return NO_EVICTION;
      }
      const evictedSet = new Set(evicted);
      for (const turnId of evicted) {
        retainedRows -= rowsByTurn.get(turnId) ?? 0;
        rowsByTurn.delete(turnId);
        // 已整轮移除，不再需要终态标记（同时避免两个集合无限增长）。
        retainedSealedTurns.delete(turnId);
        sealedAt.delete(turnId);
        knownTurns.delete(turnId);
      }
      // 从顺序表摘除已淘汰轮次：turnOrder 只保留存活轮次，避免长会话按历史轮次数增长；
      // 首轮永不淘汰，所以 firstTurnId 语义不变。
      for (let index = turnOrder.length - 1; index >= 0; index -= 1) {
        if (evictedSet.has(turnOrder[index]!)) turnOrder.splice(index, 1);
      }
      // 腾到目标以下：下次越线是新的 retainedTurnLimit；仍有保护区挡住时继续退避。
      nextOverflowScanAt =
        retainedRows > retainedTurnLimit
          ? retainedRows + RETAINED_TURN_RESCAN_STEP
          : retainedTurnLimit + 1;
      return evicted;
    },
    collectIdleSessionTurns(nowMs) {
      if (!hasAppended) return NO_EVICTION;
      if (nowMs - lastAppendAt < sessionIdlePurgeMs) return NO_EVICTION;
      // 未终态轮默认视为「正在跑」，但崩溃 / 被遗弃的子代理不会再有 TurnComplete；给它们
      // 一条更长的静默期，否则这些行永远回收不掉（126 个 child 的成因）。
      if (openTurns.size > 0 && nowMs - lastAppendAt < staleOpenTurnMs) return NO_EVICTION;
      if (openBackgroundTaskTurns.size > 0) return NO_EVICTION;
      // 队列里还有未消费的用户输入：清掉队列事件会让界面上的排队项消失。
      if (pendingInputIds.size > 0) return NO_EVICTION;
      if (turnOrder.length === 0) return NO_EVICTION;
      const evict = [...turnOrder];
      // 整轮清空后这些轮次在内存里已不存在：未终态标记必须一起清，否则后续 TurnComplete
      // 会为一条没有行的轮次建记账（openTurns 也会永久非空，阻塞下一次清理）。
      openTurns.clear();
      for (const turnId of evict) {
        retainedRows -= rowsByTurn.get(turnId) ?? 0;
        rowsByTurn.delete(turnId);
        retainedSealedTurns.delete(turnId);
        sealedAt.delete(turnId);
        knownTurns.delete(turnId);
      }
      turnOrder.length = 0;
      nextOverflowScanAt = retainedTurnLimit + 1;
      return evict;
    },
  };
}

export function createSessionEventRetentionPolicy(
  mode: SessionEventRetentionMode,
  limits: SessionEventRetentionLimits = {},
): SessionEventRetentionPolicy {
  return mode === "unbounded" ? createUnboundedRetention() : createTurnWindowRetention(limits);
}
