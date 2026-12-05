import type { SessionEventStorePort, SessionEventStoreStats } from "../interfaces/session.port.js";
import type { SessionId } from "../interfaces/shared.js";
import type { SessionEvent } from "./session.events.js";
import {
  createSessionEventRetentionPolicy,
  isTransientSessionEvent,
  SEALED_TURN_TRANSIENT_GRACE_MS,
  slimRetainedModelRequest,
  TRANSIENT_TURN_ROW_LIMIT,
  type SessionEventRetentionMode,
  type SessionEventRetentionPolicy,
} from "./session-event-retention.js";

export interface InMemorySessionEventStoreOptions {
  /** 默认 `turn-window`；`unbounded` 供回滚与对照测试。也可注入自定义策略工厂（按 session 创建）。 */
  retention?: SessionEventRetentionMode | (() => SessionEventRetentionPolicy);
  /** 供测试注入的时钟；生产用 Date.now。 */
  now?: () => number;
}

interface SessionEventState {
  events: SessionEvent[];
  latestSequenceNumber: number;
  policy: SessionEventRetentionPolicy;
  evictedEvents: number;
  mergedEvents: number;
  /** 每 turn 瞬态行数（O(1) 增量维护）：单 turn 行数兜底的触发器，避免每条 delta 全表扫描。 */
  transientRowsByTurn: Map<string, number>;
  /**
   * 非瞬态整轮淘汰的水位：被整轮删掉的事件里最大的 sequenceNumber。
   * 保留下来供重放消费者识别「内存事件从这个 seq 之后才是连续的」；over-the-wire snapshot
   * 不受影响（正文由 sqlite transcript 重建，见 spec）。
   */
  prunedBeforeSeq: number;
}

/**
 * 进程内 session event store。
 *
 * 它是 live / replay / snapshot 序号的唯一来源，因此所有事件都经 `append` 分配 seq；
 * 但瞬态事件只按 turn 窗口驻留，已完成并被下一 turn 取代的桶会从内存淘汰。
 * append 若每次全量拷贝数组且永不淘汰，长会话内存就会按 token 线性增长。
 */
export class InMemorySessionEventStore implements SessionEventStorePort {
  private readonly sessions = new Map<SessionId, SessionEventState>();
  private readonly createPolicy: () => SessionEventRetentionPolicy;
  private readonly now: () => number;

  constructor(options: InMemorySessionEventStoreOptions = {}) {
    const retention = options.retention ?? "turn-window";
    this.createPolicy =
      typeof retention === "function"
        ? retention
        : () => createSessionEventRetentionPolicy(retention);
    this.now = options.now ?? (() => Date.now());
  }

  private stateFor(sessionId: SessionId): SessionEventState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = {
        events: [],
        latestSequenceNumber: 0,
        policy: this.createPolicy(),
        evictedEvents: 0,
        mergedEvents: 0,
        transientRowsByTurn: new Map(),
        prunedBeforeSeq: 0,
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  async append(event: SessionEvent): Promise<SessionEvent> {
    const state = this.stateFor(event.sessionId);
    const sequenceNumber =
      event.sequenceNumber > 0 ? event.sequenceNumber : state.latestSequenceNumber + 1;
    // 计数器只增不减：淘汰不能让后续 getLatestSequenceNumber()+1 生成重复 seq。
    state.latestSequenceNumber = Math.max(state.latestSequenceNumber, sequenceNumber);
    const storedEvent = { ...event, sequenceNumber };
    state.events.push(storedEvent);
    const evictTurnIds = state.policy.onAppend(storedEvent, this.now());
    if (evictTurnIds.length > 0) {
      this.evictTransientEvents(state, new Set(evictTurnIds));
    }
    // 只有瞬态事件可能让某个 turn 的瞬态行数越线；非瞬态 append 走快路径，不做扫描。
    if (isTransientSessionEvent(storedEvent)) {
      if (storedEvent.turnId) {
        state.transientRowsByTurn.set(
          String(storedEvent.turnId),
          (state.transientRowsByTurn.get(String(storedEvent.turnId)) ?? 0) + 1,
        );
      }
      this.trimOversizedTurnRows(state);
    }
    // 非瞬态整轮上限：策略内部 O(1) 判断是否越线，越线时才做一次线性规划。
    this.pruneRetainedTurns(state);
    return storedEvent;
  }

  /**
   * 非瞬态事件整轮淘汰。淘汰单位是轮次而不是行：一轮的 tool result / 轮边界与重放顺序耦合，
   * 按行切会留下孤儿行。策略只交出「已终态、有后继轮证明已持久化、非首轮/最后一轮、
   * 无运行中后台任务」的 turnId（不变式见 session-event-retention.ts）。
   */
  private pruneRetainedTurns(state: SessionEventState): void {
    const evictTurnIds = state.policy.collectRetainedTurnOverflow?.();
    if (evictTurnIds && evictTurnIds.length > 0) this.evictTurnEvents(state, evictTurnIds);
  }

  /**
   * 会话级空闲清理（低频 tick）：整个会话长时间没有 append、全部轮次已终态、无运行中后台任务
   * 时，把该会话全部轮次事件清掉。行数上限保护首轮/最后一轮，清理不到一次性 subagent child；
   * 而 detached child 的事件按 child sessionId 落在父 record 的 event store 里，publisher 释放
   * 不会带走它们，只能靠这条路径收敛（见 session-event-retention.ts 的常量注释）。
   */
  private pruneIdleSessionTurns(state: SessionEventState, nowMs: number): void {
    const evictTurnIds = state.policy.collectIdleSessionTurns?.(nowMs);
    if (evictTurnIds && evictTurnIds.length > 0) this.evictTurnEvents(state, evictTurnIds);
  }

  /** 整轮移除给定 turn 的全部事件；返回移除行数（0 = 没有匹配到事件）。 */
  private evictTurnEvents(state: SessionEventState, evictTurnIds: readonly string[]): number {
    const turnIds = new Set(evictTurnIds);
    const retained: SessionEvent[] = [];
    let prunedBeforeSeq = state.prunedBeforeSeq;
    let removed = 0;
    for (const event of state.events) {
      if (event.turnId && turnIds.has(String(event.turnId))) {
        state.evictedEvents += 1;
        prunedBeforeSeq = Math.max(prunedBeforeSeq, event.sequenceNumber);
        removed += 1;
        continue;
      }
      retained.push(event);
    }
    if (removed === 0) return 0;
    state.events = retained;
    state.prunedBeforeSeq = prunedBeforeSeq;
    this.recomputeTransientRowsByTurn(state);
    return removed;
  }

  /**
   * 单 turn 瞬态行数兜底：同一 part 的连续 delta 合并成一条（`delta` 拼接，文本不变），
   * 合并后仍超目标的 turn 从最旧侧淘汰冗余瞬态行。规则见 `trimOversizedTurns`。
   *
   * 用 `transientRowsByTurn` 做 O(1) 触发器：任何 turn 的瞬态行数 > 上限才全表扫描；
   * 快路径（正常会话）每条 append 只摊一个 Map get/set。
   */
  private trimOversizedTurnRows(state: SessionEventState): void {
    if (state.policy.trimOversizedTurns === undefined) {
      return;
    }
    let oversizedTurnExists = false;
    for (const rows of state.transientRowsByTurn.values()) {
      if (rows > TRANSIENT_TURN_ROW_LIMIT) {
        oversizedTurnExists = true;
        break;
      }
    }
    if (!oversizedTurnExists) {
      return;
    }
    const plans = state.policy.trimOversizedTurns(state.events);
    if (plans.length === 0) {
      return;
    }
    const mergedByEventId = new Map<string, SessionEvent>();
    const removedEventIds = new Set<string>();
    for (const plan of plans) {
      for (const [id, merged] of plan.mergedByEventId) {
        mergedByEventId.set(id, merged);
      }
      for (const id of plan.removedEventIds) {
        removedEventIds.add(id);
      }
      state.evictedEvents += plan.evictedEvents;
      state.mergedEvents += plan.mergedEvents;
    }
    const retained: SessionEvent[] = [];
    for (const event of state.events) {
      const id = String(event.id);
      if (removedEventIds.has(id)) {
        continue;
      }
      retained.push(mergedByEventId.get(id) ?? event);
    }
    state.events = retained;
    this.recomputeTransientRowsByTurn(state);
  }

  /** 全表重建后（淘汰 / 合并）同步每 turn 瞬态行数。 */
  private recomputeTransientRowsByTurn(state: SessionEventState): void {
    state.transientRowsByTurn.clear();
    for (const event of state.events) {
      if (isTransientSessionEvent(event) && event.turnId) {
        state.transientRowsByTurn.set(
          String(event.turnId),
          (state.transientRowsByTurn.get(String(event.turnId)) ?? 0) + 1,
        );
      }
    }
  }

  /**
   * 时间兜底（由 60s 低频 tick 调用）：淘汰结束超过 grace 且没有后继 turn 的 sealed turn 的瞬态事件。
   * 覆盖 subagent 子 session 这类一次性 session。返回本次淘汰条数。
   *
   * 同一节拍顺带跑一次非瞬态整轮淘汰：升级前已经越线、之后不再有新 append 的老会话
   * 只能靠这个 tick 收敛（append 路径的 trigger 见 `pruneRetainedTurns`）。
   */
  pruneTransientEvents(
    nowMs: number = this.now(),
    graceMs: number = SEALED_TURN_TRANSIENT_GRACE_MS,
  ): number {
    let evicted = 0;
    for (const state of this.sessions.values()) {
      const expired = state.policy.collectExpired(nowMs, graceMs);
      if (expired.length > 0) {
        const before = state.evictedEvents;
        this.evictTransientEvents(state, new Set(expired));
        evicted += state.evictedEvents - before;
      }
      const beforeRetained = state.evictedEvents;
      this.pruneRetainedTurns(state);
      // 同一节拍再清「已经整体静止」的会话（一次性 subagent child 的唯一收敛路径）。
      this.pruneIdleSessionTurns(state, nowMs);
      evicted += state.evictedEvents - beforeRetained;
    }
    return evicted;
  }

  private evictTransientEvents(state: SessionEventState, turnIds: ReadonlySet<string>): void {
    const retained: SessionEvent[] = [];
    for (const event of state.events) {
      if (isTransientSessionEvent(event) && event.turnId && turnIds.has(event.turnId)) {
        state.evictedEvents += 1;
        continue;
      }
      // 同一淘汰节拍：已 sealed 且已持久化的 turn，其 model_request 只需保留元数据。
      retained.push(
        event.turnId && turnIds.has(event.turnId) ? slimRetainedModelRequest(event) : event,
      );
    }
    state.events = retained;
    this.recomputeTransientRowsByTurn(state);
  }

  async getEvents(sessionId: SessionId): Promise<SessionEvent[]> {
    return [...(this.sessions.get(sessionId)?.events ?? [])];
  }

  async getEventsAfter(sessionId: SessionId, sequenceNumber: number): Promise<SessionEvent[]> {
    return (this.sessions.get(sessionId)?.events ?? []).filter(
      (event) => event.sequenceNumber > sequenceNumber,
    );
  }

  async getLatestSequenceNumber(sessionId: SessionId): Promise<number> {
    return this.sessions.get(sessionId)?.latestSequenceNumber ?? 0;
  }

  async deleteSession(sessionId: SessionId): Promise<void> {
    this.sessions.delete(sessionId);
  }

  /**
   * 内存事件被整轮淘汰的 seq 水位（0 = 未淘汰过）。给重放/诊断消费者识别连续性边界：
   * `getEvents` 里小于等于该水位的事件可能缺失，正文以持久化 transcript 为准。
   * 不是 wire 字段——客户端可见的快照由 transcript 重建，不因淘汰而截断。
   */
  getPrunedBeforeSequenceNumber(sessionId: SessionId): number {
    return this.sessions.get(sessionId)?.prunedBeforeSeq ?? 0;
  }

  /** 供内存诊断日志读取驻留规模；只数长度，不拷贝。 */
  getStats(): SessionEventStoreStats {
    let events = 0;
    let evictedEvents = 0;
    let mergedEvents = 0;
    let retainedTransient = 0;
    for (const state of this.sessions.values()) {
      events += state.events.length;
      evictedEvents += state.evictedEvents;
      mergedEvents += state.mergedEvents;
      for (const event of state.events) {
        if (isTransientSessionEvent(event)) {
          retainedTransient += 1;
        }
      }
    }
    return { sessions: this.sessions.size, events, evictedEvents, mergedEvents, retainedTransient };
  }
}

export function createInMemorySessionEventStore(
  options?: InMemorySessionEventStoreOptions,
): InMemorySessionEventStore {
  return new InMemorySessionEventStore(options);
}
