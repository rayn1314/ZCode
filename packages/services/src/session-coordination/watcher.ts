import { COORDINATION_SUBSCRIBER_SCOPE } from "@zcode/shared";
import {
  TopicWireFrameAssembler,
  sessionsIndexTopic,
  sessionsIndexTopicFrameSchema,
  type SessionSummary,
  type SessionsIndexTopicFrame,
  type SessionsIndexTopicWireCandidate,
  type TopicWireAssemblyEvent,
} from "@zcode/shared/zcode-protocol-v4";
import type { ZCodeSessionEvent } from "@zcode/shared";
import type {
  ZCodeAgentConversationResyncParams,
  ZCodeAgentConversationUnsubscribeParams,
  ZCodeAgentReadSessionEventsParams,
  ZCodeAgentRuntimeExitedEvent,
  ZCodeAgentRuntimeLifecycleEvent,
  ZCodeAgentSessionsIndexSubscribeParams,
  ZCodeAgentWorkspaceTarget,
} from "#src/zcode-agent/zcodeAgent.js";

const MAX_STAGING_FRAMES = 1024;
const MAX_STAGING_BYTES = 32 * 1024 * 1024;
const DEFAULT_FALLBACK_MS = 30_000;
const DEFAULT_RETRY_MS = 1_000;
const RUNTIME_EXIT_WINDOW_MS = 10 * 60_000;

type DisposableLike = { dispose(): void } | (() => void) | undefined;

function disposeLike(value: DisposableLike): void {
  if (!value) return;
  try {
    if (typeof value === "function") value();
    else value.dispose();
  } catch {
    // 退订/释放失败不影响其他资源清理
  }
}

function workspaceKeyOf(target: ZCodeAgentWorkspaceTarget): string {
  return target.workspaceIdentity?.trim() || target.workspacePath;
}

export interface CoordinationWatcherSummaryChange {
  sessionId: string;
  summary: SessionSummary | null;
  previous: SessionSummary | null;
  removed: boolean;
  baseline: boolean;
}

export interface CoordinationWatcherAgentPort {
  subscribeSessionsIndexV4(
    params: ZCodeAgentSessionsIndexSubscribeParams,
  ): Promise<{ ack: { subscriptionId: string; logEpoch?: string; mode?: string } }>;
  resyncSessionsIndexV4(
    params: ZCodeAgentConversationResyncParams,
  ): Promise<{ ack: { subscriptionId: string; mode?: string } }>;
  unsubscribeSessionsIndexV4(params: ZCodeAgentConversationUnsubscribeParams): Promise<void>;
  onDynamicSessionsIndexFrame(
    params: ZCodeAgentWorkspaceTarget,
  ): (listener: (frame: SessionsIndexTopicWireCandidate) => void) => DisposableLike;
  readSessionEvents(params: ZCodeAgentReadSessionEventsParams): Promise<ZCodeSessionEvent[]>;
  onAgentRuntimeLifecycle?(
    listener: (event: ZCodeAgentRuntimeLifecycleEvent) => void,
  ): DisposableLike;
  onAgentRuntimeExited?(listener: (event: ZCodeAgentRuntimeExitedEvent) => void): DisposableLike;
}

export interface CoordinationWatcherLogger {
  debug?(message: string, data?: unknown): void;
  info?(message: string, data?: unknown): void;
  warn?(message: string, data?: unknown): void;
}

export interface CreateCoordinationWatcherOptions {
  agentService: CoordinationWatcherAgentPort;
  onSummariesChanged?: (input: {
    target: ZCodeAgentWorkspaceTarget;
    workspaceKey: string;
    changes: CoordinationWatcherSummaryChange[];
    summaries: Map<string, SessionSummary>;
  }) => void | Promise<void>;
  onRuntimeExited?: (input: {
    target: ZCodeAgentWorkspaceTarget;
    workspaceKey: string;
    event: ZCodeAgentRuntimeExitedEvent;
    recentCountIn10m: number;
  }) => void | Promise<void>;
  onRuntimeLifecycle?: (event: ZCodeAgentRuntimeLifecycleEvent) => void | Promise<void>;
  onRecoveryResubscribe?: (workspaceKey: string) => void | Promise<void>;
  logger?: CoordinationWatcherLogger;
  now?: () => number;
  fallbackIntervalMs?: number;
  retryDelayMs?: number;
  assemblyTimeoutMs?: number;
  maxStagingFrames?: number;
  maxStagingBytes?: number;
}

interface PendingFrames {
  generation: number;
  frames: SessionsIndexTopicWireCandidate[];
  stagedBytes: number;
  recoveryNeeded: boolean;
}

interface WorkspaceWatchState {
  target: ZCodeAgentWorkspaceTarget;
  workspaceKey: string;
  topic: string;
  subscriptionId: string | null;
  subscriptionGeneration: number;
  pending: PendingFrames | null;
  runtimeGeneration: number | null;
  logEpoch: string | null;
  seq: number;
  hasAppliedBase: boolean;
  seeded: boolean;
  summaries: Map<string, SessionSummary>;
  assembler: TopicWireFrameAssembler<SessionsIndexTopicFrame>;
  assemblyTimer: ReturnType<typeof setTimeout> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  frameListenerInstalled: boolean;
  frameListenerDisposables: DisposableLike[];
  recoveryInFlight: boolean;
  recoveryGeneration: number;
}

export interface CoordinationWatcher {
  watchWorkspace(target: ZCodeAgentWorkspaceTarget): void;
  unwatchWorkspace(target: ZCodeAgentWorkspaceTarget): void;
  getSummaries(target: ZCodeAgentWorkspaceTarget): Map<string, SessionSummary>;
  getSummary(target: ZCodeAgentWorkspaceTarget, sessionId: string): SessionSummary | undefined;
  readSessionEvents(
    target: ZCodeAgentWorkspaceTarget,
    sessionId: string,
    afterSeq?: number,
  ): Promise<ZCodeSessionEvent[]>;
  resubscribe(target: ZCodeAgentWorkspaceTarget): Promise<void>;
  dispose(): void;
  /** 测试/受控注入帧入口；与 emitter 收到帧走同一 ownership/staging/assembly 管线。 */
  handleWireFrame(wire: SessionsIndexTopicWireCandidate): void;
}

export function createCoordinationWatcher(
  options: CreateCoordinationWatcherOptions,
): CoordinationWatcher {
  const now = options.now ?? (() => Date.now());
  const maxStagingFrames = options.maxStagingFrames ?? MAX_STAGING_FRAMES;
  const maxStagingBytes = options.maxStagingBytes ?? MAX_STAGING_BYTES;
  const states = new Map<string, WorkspaceWatchState>();
  const exitTimesByWorkspace = new Map<string, number[]>();
  const disposables: DisposableLike[] = [];
  let disposed = false;
  let fallbackTimer: ReturnType<typeof setInterval> | null = null;

  const frameBytes = (frame: SessionsIndexTopicWireCandidate): number =>
    new TextEncoder().encode(JSON.stringify(frame)).byteLength;

  function scheduleAssemblyExpiry(state: WorkspaceWatchState): void {
    if (state.assemblyTimer) clearTimeout(state.assemblyTimer);
    state.assemblyTimer = null;
    const next = state.assembler.nextExpiryAt;
    if (next === null) return;
    const timer = setTimeout(
      () => {
        state.assemblyTimer = null;
        if (disposed) return;
        const events = state.assembler.expire(now());
        handleAssemblyEvents(state, events);
        scheduleAssemblyExpiry(state);
      },
      Math.max(0, next - now()),
    );
    timer.unref?.();
    state.assemblyTimer = timer;
  }

  function handleAssemblyEvents(
    state: WorkspaceWatchState,
    events: TopicWireAssemblyEvent<SessionsIndexTopicFrame>[],
  ): void {
    const faults = events.filter(
      (
        event,
      ): event is Extract<TopicWireAssemblyEvent<SessionsIndexTopicFrame>, { kind: "fault" }> =>
        event.kind === "fault",
    );
    if (faults.length > 0) {
      for (const event of faults) {
        state.assembler.abort(event.fault.topic, event.fault.subscriptionId);
        if (event.fault.subscriptionId === state.subscriptionId) {
          requestResync(state, true);
        }
      }
      return;
    }
    for (const event of events) {
      if (event.kind !== "complete") continue;
      if (event.frame.topic !== state.topic) continue;
      applyFrame(state, event.frame, event.deliveryKind);
    }
  }

  function requestResync(state: WorkspaceWatchState, forceSnapshot: boolean): void {
    if (disposed || !state.subscriptionId) return;
    if (state.recoveryInFlight) return;
    const subscriptionId = state.subscriptionId;
    const generation = ++state.recoveryGeneration;
    const effectiveForce = forceSnapshot || !state.hasAppliedBase || state.logEpoch === null;
    const base = effectiveForce ? null : { logEpoch: state.logEpoch!, seq: state.seq };
    state.recoveryInFlight = true;
    void options.agentService
      .resyncSessionsIndexV4({
        ...state.target,
        subscriptionId,
        base,
        runtimePolicy: "existing-only",
        ...(effectiveForce ? { forceSnapshot: true } : {}),
      })
      .then((result) => {
        if (disposed || state.recoveryGeneration !== generation) return;
        if (result.ack.subscriptionId !== state.subscriptionId) {
          state.recoveryInFlight = false;
          void subscribe(state, "resync-ack-mismatch", true);
          return;
        }
        state.recoveryInFlight = false;
        options.logger?.debug?.("统筹：sessions-index resync 已受理", {
          workspaceKey: state.workspaceKey,
          mode: result.ack.mode,
        });
      })
      .catch((error) => {
        if (disposed || state.recoveryGeneration !== generation) return;
        state.recoveryInFlight = false;
        options.logger?.warn?.("统筹：sessions-index resync 失败，改重订", error);
        void subscribe(state, "resync-failed", true);
      });
  }

  function emitChanges(
    state: WorkspaceWatchState,
    changes: CoordinationWatcherSummaryChange[],
  ): void {
    if (changes.length === 0 || !options.onSummariesChanged) return;
    try {
      void Promise.resolve(
        options.onSummariesChanged({
          target: state.target,
          workspaceKey: state.workspaceKey,
          changes,
          summaries: new Map(state.summaries),
        }),
      ).catch((error) => options.logger?.warn?.("统筹：摘要变更回调失败", error));
    } catch (error) {
      options.logger?.warn?.("统筹：摘要变更回调同步抛错", error);
    }
  }

  function applyFrame(
    state: WorkspaceWatchState,
    frame: SessionsIndexTopicFrame,
    deliveryKind: "initial" | "online" | "recovery",
  ): void {
    if (disposed) return;
    if (frame.payload.kind === "snapshot") {
      if (deliveryKind === "online" && state.hasAppliedBase && frame.toSeq <= state.seq) return;
      const next = new Map<string, SessionSummary>();
      for (const summary of frame.payload.snapshot.sessions) {
        next.set(summary.sessionId, summary);
      }
      const previous = state.summaries;
      state.logEpoch = frame.payload.snapshot.logEpoch;
      state.seq = frame.toSeq;
      state.hasAppliedBase = true;
      if (!state.seeded) {
        // 首帧静默基线：只建基线，不把存量 completedSuccess 当成新完成去写 E5 知会。
        state.summaries = next;
        state.seeded = true;
        const changes: CoordinationWatcherSummaryChange[] = [];
        for (const summary of next.values()) {
          changes.push({
            sessionId: summary.sessionId,
            summary,
            previous: null,
            removed: false,
            baseline: true,
          });
        }
        emitChanges(state, changes);
        return;
      }
      state.summaries = new Map();
      const changes: CoordinationWatcherSummaryChange[] = [];
      for (const summary of next.values()) {
        const prev = previous.get(summary.sessionId) ?? null;
        state.summaries.set(summary.sessionId, summary);
        if (!prev || JSON.stringify(prev) !== JSON.stringify(summary)) {
          changes.push({
            sessionId: summary.sessionId,
            summary,
            previous: prev,
            removed: false,
            baseline: false,
          });
        }
      }
      for (const [sessionId, prev] of previous) {
        if (!next.has(sessionId)) {
          changes.push({
            sessionId,
            summary: null,
            previous: prev,
            removed: true,
            baseline: false,
          });
        }
      }
      emitChanges(state, changes);
      return;
    }

    if (!state.hasAppliedBase) {
      requestResync(state, true);
      return;
    }
    if (frame.toSeq <= state.seq) return;
    if (frame.fromSeq !== state.seq) {
      requestResync(state, true);
      return;
    }
    const changes: CoordinationWatcherSummaryChange[] = [];
    for (const delta of frame.payload.deltas) {
      if (delta.op === "session.upserted") {
        const prev = state.summaries.get(delta.session.sessionId) ?? null;
        state.summaries.set(delta.session.sessionId, delta.session);
        if (!prev || JSON.stringify(prev) !== JSON.stringify(delta.session)) {
          changes.push({
            sessionId: delta.session.sessionId,
            summary: delta.session,
            previous: prev,
            removed: false,
            baseline: false,
          });
        }
      } else {
        const prev = state.summaries.get(delta.sessionId) ?? null;
        if (prev) {
          state.summaries.delete(delta.sessionId);
          changes.push({
            sessionId: delta.sessionId,
            summary: null,
            previous: prev,
            removed: true,
            baseline: false,
          });
        }
      }
    }
    state.seq = frame.toSeq;
    emitChanges(state, changes);
  }

  function stagePendingFrame(
    state: WorkspaceWatchState,
    pending: PendingFrames,
    wire: SessionsIndexTopicWireCandidate,
  ): void {
    if (pending.recoveryNeeded) return;
    const bytes = frameBytes(wire);
    if (
      pending.frames.length + 1 > maxStagingFrames ||
      pending.stagedBytes + bytes > maxStagingBytes
    ) {
      pending.frames.length = 0;
      pending.stagedBytes = 0;
      pending.recoveryNeeded = true;
      options.logger?.warn?.("统筹：sessions-index ACK 前 staging 溢出，ACK 后重订", {
        workspaceKey: state.workspaceKey,
      });
      return;
    }
    pending.frames.push(wire);
    pending.stagedBytes += bytes;
  }

  function handleWire(state: WorkspaceWatchState, wire: SessionsIndexTopicWireCandidate): void {
    if (disposed || wire.topic !== state.topic) return;
    if (state.subscriptionId === null) {
      if (state.pending) stagePendingFrame(state, state.pending, wire);
      return;
    }
    if (wire.subscriptionId !== state.subscriptionId) return;
    const events = state.assembler.accept(wire, now());
    handleAssemblyEvents(state, events);
    scheduleAssemblyExpiry(state);
  }

  function ensureFrameListener(state: WorkspaceWatchState): void {
    if (state.frameListenerInstalled) return;
    const disposablesForListener: DisposableLike[] = [];
    const subscribeFrame = options.agentService.onDynamicSessionsIndexFrame(state.target);
    const result = subscribeFrame((frame) => handleWire(state, frame));
    disposablesForListener.push(result);
    state.frameListenerDisposables = disposablesForListener;
    state.frameListenerInstalled = true;
  }

  async function unsubscribe(state: WorkspaceWatchState, subscriptionId: string): Promise<void> {
    try {
      await options.agentService.unsubscribeSessionsIndexV4({
        ...state.target,
        subscriptionId,
        runtimePolicy: "existing-only",
      });
    } catch (error) {
      options.logger?.warn?.("统筹：取消 sessions-index 订阅失败", error);
    }
  }

  async function subscribe(
    state: WorkspaceWatchState,
    reason: string,
    unsubscribeActive: boolean,
  ): Promise<void> {
    if (disposed) return;
    if (state.retryTimer) clearTimeout(state.retryTimer);
    state.retryTimer = null;
    ensureFrameListener(state);
    const generation = ++state.subscriptionGeneration;
    const previous = state.subscriptionId;
    state.subscriptionId = null;
    state.recoveryInFlight = false;
    if (state.pending) {
      state.pending.frames.length = 0;
      state.pending = null;
    }
    state.assembler.clear();
    if (unsubscribeActive && previous) {
      await unsubscribe(state, previous);
      if (disposed || generation !== state.subscriptionGeneration) return;
    }
    const pending: PendingFrames = {
      generation,
      frames: [],
      stagedBytes: 0,
      recoveryNeeded: false,
    };
    state.pending = pending;
    try {
      const result = await options.agentService.subscribeSessionsIndexV4({
        ...state.target,
        visibility: "background",
        subscriberScope: COORDINATION_SUBSCRIBER_SCOPE,
        runtimePolicy: "existing-only",
      });
      if (
        disposed ||
        state.subscriptionGeneration !== generation ||
        states.get(state.workspaceKey) !== state
      ) {
        if (state.subscriptionId !== result.ack.subscriptionId)
          await unsubscribe(state, result.ack.subscriptionId);
        return;
      }
      if (state.pending === pending) state.pending = null;
      if (pending.recoveryNeeded) {
        await unsubscribe(state, result.ack.subscriptionId);
        if (!disposed && generation === state.subscriptionGeneration)
          void subscribe(state, "pre-ack-overflow", false);
        return;
      }
      state.subscriptionId = result.ack.subscriptionId;
      state.logEpoch = result.ack.logEpoch ?? null;
      state.seq = 0;
      state.hasAppliedBase = false;
      state.recoveryInFlight = false;
      const frames = [...pending.frames];
      pending.frames.length = 0;
      pending.stagedBytes = 0;
      for (const frame of frames) {
        if (frame.subscriptionId === state.subscriptionId) handleWire(state, frame);
      }
      options.logger?.debug?.("统筹：sessions-index 已订阅", {
        workspaceKey: state.workspaceKey,
        reason,
        subscriptionId: state.subscriptionId,
      });
    } catch (error) {
      if (disposed || state.subscriptionGeneration !== generation) return;
      if (state.pending === pending) state.pending = null;
      options.logger?.warn?.("统筹：sessions-index 订阅失败，稍后重试", error);
      const delay = options.retryDelayMs ?? DEFAULT_RETRY_MS;
      const timer = setTimeout(() => {
        state.retryTimer = null;
        if (!disposed && state.subscriptionId === null) void subscribe(state, "retry", false);
      }, delay);
      timer.unref?.();
      state.retryTimer = timer;
    }
  }

  function clearLocalOwnershipAfterUnavailable(state: WorkspaceWatchState): void {
    state.subscriptionGeneration += 1;
    state.recoveryGeneration += 1;
    if (state.retryTimer) clearTimeout(state.retryTimer);
    state.retryTimer = null;
    if (state.assemblyTimer) clearTimeout(state.assemblyTimer);
    state.assemblyTimer = null;
    state.pending = null;
    state.assembler.clear();
    state.subscriptionId = null;
    state.hasAppliedBase = false;
    state.recoveryInFlight = false;
  }

  const lifecycleDisposable = options.agentService.onAgentRuntimeLifecycle?.((event) => {
    if (disposed) return;
    const state = states.get(event.workspaceKey);
    if (event.state === "unavailable") {
      if (state) clearLocalOwnershipAfterUnavailable(state);
      void options.onRuntimeLifecycle?.(event);
      return;
    }
    if (state) {
      const changed = state.runtimeGeneration !== event.runtimeIdentity.generation;
      state.runtimeGeneration = event.runtimeIdentity.generation;
      if (changed || state.subscriptionId === null) {
        // runtime 换代：旧订阅已随进程销毁，直接重新订阅，不发旧 unsubscribe。
        void subscribe(state, "runtime-available", false);
      }
    }
    void options.onRuntimeLifecycle?.(event);
  });
  if (lifecycleDisposable) disposables.push(lifecycleDisposable);

  const exitedDisposable = options.agentService.onAgentRuntimeExited?.((event) => {
    if (disposed) return;
    const state = states.get(event.workspaceKey);
    if (!state) return;
    const nowMs = now();
    const times = (exitTimesByWorkspace.get(event.workspaceKey) ?? []).filter(
      (time) => nowMs - time <= RUNTIME_EXIT_WINDOW_MS,
    );
    times.push(nowMs);
    exitTimesByWorkspace.set(event.workspaceKey, times);
    void options.onRuntimeExited?.({
      target: state.target,
      workspaceKey: event.workspaceKey,
      event,
      recentCountIn10m: times.length,
    });
  });
  if (exitedDisposable) disposables.push(exitedDisposable);

  function ensureFallbackTimer(): void {
    if (fallbackTimer || disposed) return;
    const interval = options.fallbackIntervalMs ?? DEFAULT_FALLBACK_MS;
    fallbackTimer = setInterval(() => {
      if (disposed) return;
      for (const state of states.values()) {
        if (state.subscriptionId === null && !state.retryTimer) {
          void subscribe(state, "fallback-check", false);
        }
      }
    }, interval);
    fallbackTimer.unref?.();
  }

  function watchWorkspace(target: ZCodeAgentWorkspaceTarget): void {
    if (disposed) return;
    const key = workspaceKeyOf(target);
    if (states.has(key)) return;
    const normalized: ZCodeAgentWorkspaceTarget = {
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    };
    const state: WorkspaceWatchState = {
      target: normalized,
      workspaceKey: key,
      topic: sessionsIndexTopic(key),
      subscriptionId: null,
      subscriptionGeneration: 0,
      pending: null,
      runtimeGeneration: null,
      logEpoch: null,
      seq: 0,
      hasAppliedBase: false,
      seeded: false,
      summaries: new Map(),
      assembler: new TopicWireFrameAssembler<SessionsIndexTopicFrame>(
        sessionsIndexTopicFrameSchema,
        ...(options.assemblyTimeoutMs ? [{ timeoutMs: options.assemblyTimeoutMs }] : []),
      ),
      assemblyTimer: null,
      retryTimer: null,
      frameListenerInstalled: false,
      frameListenerDisposables: [],
      recoveryInFlight: false,
      recoveryGeneration: 0,
    };
    states.set(key, state);
    ensureFallbackTimer();
    void subscribe(state, "initial", false);
  }

  function unwatchWorkspace(target: ZCodeAgentWorkspaceTarget): void {
    const key = workspaceKeyOf(target);
    const state = states.get(key);
    if (!state) return;
    const subId = state.subscriptionId;
    state.subscriptionId = null;
    if (state.retryTimer) clearTimeout(state.retryTimer);
    if (state.assemblyTimer) clearTimeout(state.assemblyTimer);
    state.retryTimer = null;
    state.assemblyTimer = null;
    for (const disposable of state.frameListenerDisposables) disposeLike(disposable);
    state.frameListenerDisposables = [];
    state.frameListenerInstalled = false;
    state.assembler.clear();
    states.delete(key);
    if (subId) void unsubscribe(state, subId);
  }

  return {
    watchWorkspace,
    unwatchWorkspace,
    getSummaries(target) {
      const state = states.get(workspaceKeyOf(target));
      return state ? new Map(state.summaries) : new Map();
    },
    getSummary(target, sessionId) {
      return states.get(workspaceKeyOf(target))?.summaries.get(sessionId);
    },
    async readSessionEvents(target, sessionId, afterSeq) {
      return options.agentService.readSessionEvents({
        workspacePath: target.workspacePath,
        ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
        sessionId,
        ...(afterSeq !== undefined ? { afterSeq } : {}),
        runtimePolicy: "existing-only",
      });
    },
    async resubscribe(target) {
      const state = states.get(workspaceKeyOf(target));
      if (!state) {
        watchWorkspace(target);
        return;
      }
      await subscribe(state, "manual-resubscribe", true);
    },
    handleWireFrame(wire) {
      for (const state of states.values()) {
        if (wire.topic === state.topic) {
          handleWire(state, wire);
          return;
        }
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (fallbackTimer) clearInterval(fallbackTimer);
      fallbackTimer = null;
      for (const disposable of disposables) disposeLike(disposable);
      for (const state of states.values()) {
        if (state.retryTimer) clearTimeout(state.retryTimer);
        if (state.assemblyTimer) clearTimeout(state.assemblyTimer);
        for (const disposable of state.frameListenerDisposables) disposeLike(disposable);
        state.assembler.clear();
        // dispose 不强行发 unsubscribe RPC；CLI 内订阅随进程/连接释放，Host 侧由生命周期清理。
        state.subscriptionId = null;
      }
      states.clear();
    },
  };
}

export { RUNTIME_EXIT_WINDOW_MS };
