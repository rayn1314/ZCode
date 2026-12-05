// CLI session 常驻池。
//
// 这是容量与生命周期控制器，不拥有 session 内容。宿主提供当前 resident registry、同步
// 安全事实和去激活执行面；pool 只维护 idle TTL、LRU touch、operation lease、堆压力采样与
// deactivation gate。
//
// 两条回收通道：
// - 常态：idle TTL + high/low water LRU，尊重用户热窗口。
// - 堆压力：V8 堆占用比越过阈值时忽略 idle TTL，直接按 LRU 收到 target；回落到解除阈值
//   才恢复 TTL 语义。事故背景与不变式见 spec `session-resident-pool-heap-pressure.md`。

import { getHeapStatistics } from "node:v8";

// 高水位只统计主会话（子代理子会话不占配额，见 SessionResidencyFacts.countsTowardResidentCap），
// 单个常驻主会话约 0.8 GB（完整 ZCodeApp + 内存事件库 + 插件 MCP 宿主），
// 6 个 ≈ 4.8 GB 上限，是「桌面可用内存」与「点回来冷恢复两三秒」之间的取舍点。
export const DEFAULT_SESSION_RESIDENT_TARGET_COUNT = 3;
export const DEFAULT_SESSION_RESIDENT_HIGH_WATER_COUNT = 6;
export const DEFAULT_SESSION_RESIDENT_IDLE_TIMEOUT_MS = 30 * 60 * 1_000;

/**
 * 堆占用比达到该值即忽略 idle TTL 主动回收。V8 堆逼近上限时进程会被 OOM 直接杀掉，
 * 那时再等 30 分钟空闲对用户意味着会话全部丢失；0.85 留出冷恢复与新分配的余量。
 */
export const DEFAULT_SESSION_RESIDENT_HEAP_PRESSURE_RATIO = 0.85;
/**
 * 占用比回落到该值以下才解除压力模式。与进入阈值留 10 个百分点间隔（滞回），
 * 避免在 0.85 附近抖动时反复进入/退出、把刚热起来的会话来回踢。
 */
export const DEFAULT_SESSION_RESIDENT_HEAP_RELEASE_RATIO = 0.75;
/**
 * 两次堆采样最小间隔。`v8.getHeapStatistics()` 有固定开销，rebalance 又会被每个协议
 * 请求的 operation release 触发，不能每次收敛都采样。
 */
export const DEFAULT_SESSION_RESIDENT_HEAP_SAMPLE_INTERVAL_MS = 30_000;

export type SessionDeactivationReason = "heap_pressure_lru" | "high_water_lru" | "idle_timeout";

export interface SessionHeapSample {
  heapLimitBytes: number;
  heapUsedBytes: number;
  /** heapUsed / heapLimit，0..1。 */
  usageRatio: number;
}

/** 堆采样注入点：生产默认实现读 V8；测试注入假实现，业务代码里不散落 process.memoryUsage。 */
export interface SessionResidentPoolHeapSampler {
  /** 采样当前堆占用；采样不可用时返回 null，pool 沿用上一轮已知的压力状态。 */
  sampleHeapUsage(): SessionHeapSample | null;
}

export interface SessionDeactivationDecision {
  highWaterCount: number;
  idleMs: number;
  idleTimeoutMs: number;
  reason: SessionDeactivationReason;
  residentCountBefore: number;
  targetCount: number;
  /** 堆压力触发的回收附带当时的采样值，便于事后对账；TTL / 高水位路径不带。 */
  heap?: SessionHeapSample;
}

/**
 * 一条会话在当前时刻不能被回收的原因。同一会话可以同时命中多条（例如既有订阅者又在跑后台
 * work），因此报告里的各项计数会重叠，不能相加得到会话总数。
 */
export type SessionResidentProtectionReason =
  | "deactivation_in_flight"
  | "legacy_subscriber"
  | "operation_lease"
  | "pending_interaction"
  | "queued_command"
  | "resident_child"
  | "residency_blocking_work"
  | "subscribers"
  | "unpersisted";

/**
 * 压力模式下「本轮什么都没回收」的取证报告。事故里进程静默死掉时最缺的就是这一条：
 * 到底是被哪类保护事实卡住了。
 */
export interface SessionResidentHeapPressureReport {
  capResidentCount: number;
  heapLimitBytes: number;
  heapUsageRatio: number;
  heapUsedBytes: number;
  highWaterCount: number;
  protectedCounts: Record<SessionResidentProtectionReason, number>;
  residentCount: number;
  targetCount: number;
}

export interface SessionResidencyFacts {
  persisted: boolean;
  /**
   * 是否占用常驻配额（高水位计数）。缺省 true。
   *
   * 子代理子会话天然是瞬态的：它们没有自己的进程、只借父 App 的适配器，冷恢复代价也只在
   * 子会话自身。让它们占主会话的额度会把用户想保留的主会话挤掉，所以显式声明不计数。
   */
  countsTowardResidentCap?: boolean;
  hasResidencyBlockingWork: boolean;
  hasPendingInteractions: boolean;
  hasQueuedCommands: boolean;
  hasSubscribers: boolean;
  hasLegacySubscriber: boolean;
  /**
   * 本会话是否有驻留的子代理 record（借用不变式的另一半）：子 runtime 借父 App 的进程内
   * 适配器，父 App 被回收会 dispose 掉它们，所以有驻留子会话的父不可被 idle 回收。
   * 只挡父被回收，不改子会话自己的资格；回收仍单会话、不级联。
   */
  hasResidentChildren: boolean;
  /**
   * 本会话自己的 idle TTL；缺省回落到 pool 的全局值。
   *
   * 子代理子会话的驻留只有父进程里的一份 JS 堆、没有子进程，热窗口价值仅是「刚结束还能
   * 立刻续跑」，不需要普通会话那样的长窗口；而它同时钉住父会话（`hasResidentChildren`），
   * 两段 TTL 串行相加会成倍拉长父会话的回收延迟。见 spec `subagent-idle-release.md`。
   */
  idleTimeoutMs?: number;
  lastActivityAt: number;
}

export interface SessionResidentPoolHost {
  listSessionIds(): string[];
  onOperationsReleased?(sessionId: string): void;
  readResidencyFacts(sessionId: string): SessionResidencyFacts | null;
  /**
   * 首个同步执行片必须把 session 从 resident registry 摘除；返回 Promise 只等待
   * app.close 等异步收尾。
   */
  deactivate(sessionId: string): Promise<void>;
  onDeactivated?(sessionId: string, decision: SessionDeactivationDecision): void;
  onError?(sessionId: string, error: unknown, decision: SessionDeactivationDecision): void;
  /**
   * 压力模式下本轮没有回收任何会话时的取证回调。pool 不做日志，由 host 决定日志事件与
   * 字段格式（与 onDeactivated / onError 同一习语）。
   */
  onHeapPressureBlocked?(report: SessionResidentHeapPressureReport): void;
}

export interface SessionResidentPoolOptions {
  highWaterCount?: number;
  idleTimeoutMs?: number;
  now?: () => number;
  targetCount?: number;
  /** 进入堆压力的占用比阈值，默认 0.85。 */
  heapPressureRatio?: number;
  /** 解除堆压力的占用比阈值，默认 0.75；必须不大于 heapPressureRatio。 */
  heapReleaseRatio?: number;
  /** 两次堆采样最小间隔，默认 30s。 */
  heapSampleIntervalMs?: number;
  /** 堆采样注入点；缺省用 V8 统计实现。 */
  heapSampler?: SessionResidentPoolHeapSampler;
}

interface ResidencyCandidate {
  countsTowardResidentCap: boolean;
  eligibleSinceAt: number;
  idleTimeoutMs: number;
  lastUsedAt: number;
  sessionId: string;
}

/** 默认采样器：只在这里调用 V8 / process API，业务与测试都通过注入点接触不到它们。 */
function createDefaultHeapSampler(): SessionResidentPoolHeapSampler {
  return {
    sampleHeapUsage() {
      const { heap_size_limit: heapLimitBytes } = getHeapStatistics();
      const { heapUsed: heapUsedBytes } = process.memoryUsage();
      if (
        !Number.isFinite(heapLimitBytes) ||
        heapLimitBytes <= 0 ||
        !Number.isFinite(heapUsedBytes) ||
        heapUsedBytes < 0
      ) {
        return null;
      }
      return { heapLimitBytes, heapUsedBytes, usageRatio: heapUsedBytes / heapLimitBytes };
    },
  };
}

/** 保护判据的单一来源：isEligible 与压力取证报告都从这里派生，避免两份规则漂移。 */
const PROTECTION_REASONS: readonly SessionResidentProtectionReason[] = [
  "deactivation_in_flight",
  "legacy_subscriber",
  "operation_lease",
  "pending_interaction",
  "queued_command",
  "resident_child",
  "residency_blocking_work",
  "subscribers",
  "unpersisted",
];

export class SessionResidentPool {
  private readonly highWaterCount: number;
  private readonly idleTimeoutMs: number;
  private readonly now: () => number;
  private readonly targetCount: number;
  private readonly heapPressureRatio: number;
  private readonly heapReleaseRatio: number;
  private readonly heapSampleIntervalMs: number;
  private readonly heapSampler: SessionResidentPoolHeapSampler;
  private readonly eligibleSinceAt = new Map<string, number>();
  private readonly lastTouchedAt = new Map<string, number>();
  private readonly operationLeaseCounts = new Map<string, number>();
  private readonly inFlightDeactivations = new Map<string, Promise<void>>();
  private heapSampleAttemptAt: number | undefined;
  private heapPressureActive = false;
  private heapPressureBlockedLoggedAt: number | undefined;
  private latestHeapSample: SessionHeapSample | null = null;
  private rebalancing = false;

  constructor(
    private readonly host: SessionResidentPoolHost,
    options: SessionResidentPoolOptions = {},
  ) {
    const targetCount = options.targetCount ?? DEFAULT_SESSION_RESIDENT_TARGET_COUNT;
    const highWaterCount = options.highWaterCount ?? DEFAULT_SESSION_RESIDENT_HIGH_WATER_COUNT;
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_SESSION_RESIDENT_IDLE_TIMEOUT_MS;
    const heapPressureRatio =
      options.heapPressureRatio ?? DEFAULT_SESSION_RESIDENT_HEAP_PRESSURE_RATIO;
    const heapReleaseRatio =
      options.heapReleaseRatio ?? DEFAULT_SESSION_RESIDENT_HEAP_RELEASE_RATIO;
    const heapSampleIntervalMs =
      options.heapSampleIntervalMs ?? DEFAULT_SESSION_RESIDENT_HEAP_SAMPLE_INTERVAL_MS;
    if (!Number.isInteger(targetCount) || targetCount < 0) {
      throw new RangeError("session resident targetCount must be a non-negative integer");
    }
    if (!Number.isInteger(highWaterCount) || highWaterCount < targetCount) {
      throw new RangeError(
        "session resident highWaterCount must be an integer greater than or equal to targetCount",
      );
    }
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 0) {
      throw new RangeError("session resident idleTimeoutMs must be a non-negative number");
    }
    if (!Number.isFinite(heapPressureRatio) || heapPressureRatio <= 0 || heapPressureRatio > 1) {
      throw new RangeError("session resident heapPressureRatio must be in (0, 1]");
    }
    if (
      !Number.isFinite(heapReleaseRatio) ||
      heapReleaseRatio < 0 ||
      heapReleaseRatio > heapPressureRatio
    ) {
      throw new RangeError(
        "session resident heapReleaseRatio must be within [0, heapPressureRatio]",
      );
    }
    if (!Number.isFinite(heapSampleIntervalMs) || heapSampleIntervalMs < 0) {
      throw new RangeError("session resident heapSampleIntervalMs must be a non-negative number");
    }
    this.targetCount = targetCount;
    this.highWaterCount = highWaterCount;
    this.idleTimeoutMs = idleTimeoutMs;
    this.now = options.now ?? Date.now;
    this.heapPressureRatio = heapPressureRatio;
    this.heapReleaseRatio = heapReleaseRatio;
    this.heapSampleIntervalMs = heapSampleIntervalMs;
    this.heapSampler = options.heapSampler ?? createDefaultHeapSampler();
  }

  /**
   * 获取协议请求租约。按 session 计数表达精确所有权并参与该 session 的 eligibility；
   * 不再维护进程级计数——单条长操作只能保护它自己持有的 session。
   */
  async acquireOperation(sessionIdsInput?: string | readonly string[]): Promise<() => void> {
    const sessionIds = [
      ...new Set(
        (typeof sessionIdsInput === "string" ? [sessionIdsInput] : (sessionIdsInput ?? [])).filter(
          (sessionId) => sessionId.length > 0,
        ),
      ),
    ];
    for (const sessionId of sessionIds) {
      this.operationLeaseCounts.set(sessionId, (this.operationLeaseCounts.get(sessionId) ?? 0) + 1);
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      for (const sessionId of sessionIds) {
        this.touch(sessionId);
        const next = (this.operationLeaseCounts.get(sessionId) ?? 1) - 1;
        if (next <= 0) {
          this.operationLeaseCounts.delete(sessionId);
          this.host.onOperationsReleased?.(sessionId);
        } else this.operationLeaseCounts.set(sessionId, next);
      }
      this.rebalance();
    };

    try {
      for (const sessionId of sessionIds) {
        await this.waitForDeactivation(sessionId);
        this.touch(sessionId);
      }
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  touch(sessionId: string, usedAt = this.now()): void {
    if (!Number.isFinite(usedAt)) return;
    const previous = this.lastTouchedAt.get(sessionId);
    if (previous === undefined || usedAt > previous) {
      this.lastTouchedAt.set(sessionId, usedAt);
    }
    // idle TTL 表达“最后一次使用后的连续空闲”，协议请求重新使用 session
    // 后必须重新计时，不能沿用 touch 前已经接近到期的 eligible 窗口。
    this.eligibleSinceAt.delete(sessionId);
  }

  /**
   * sampler 与 request-release 共用的收敛入口。
   *
   * 这里只保留「同一次 rebalance 不重入」。曾经还有 `activeOperationCount > 0` 的全局闸门：
   * 一条长操作（跨多轮、长时间持有 lease）会让全进程的 TTL / 高水位回收一起停摆，堆涨到
   * 上限也只能等它结束。每个 session 的 operation lease 与 residency facts 才是权威判据，
   * 逐会话判断即可。进程关闭（`ZCodeProtocolAgentServer.shutdown`）自己按 record 收口，
   * 不依赖 rebalance，也不向 pool 暴露全局关闭/换代状态，所以没有需要保留的全局阻断。
   */
  rebalance(): void {
    if (this.rebalancing) return;
    this.rebalancing = true;
    try {
      const observedAt = this.now();
      const residentIds = this.host.listSessionIds();
      this.pruneMetadata(new Set(residentIds));
      const factsById = this.readResidentFacts(residentIds);
      const candidates = this.readCandidates(factsById, observedAt);
      const heap = this.readHeapPressure(observedAt);

      const expired = this.reclaimIdleExpired(candidates, residentIds.length, observedAt);
      if (heap.active) {
        // 压力通道是叠加而不是替代：已过 TTL 的会话仍由上面那条更严格的通道回收
        // （它允许降到 target 以下）；剩下未到期的也按 LRU 收到 target，不等 30 分钟。
        this.reclaimUnderHeapPressure(
          candidates,
          factsById,
          residentIds.length - expired,
          observedAt,
          heap.sample,
          expired,
        );
        return;
      }

      this.reclaimAboveHighWater(candidates, observedAt);
    } finally {
      this.rebalancing = false;
    }
  }

  waitForDeactivation(sessionId: string): Promise<void> {
    return this.inFlightDeactivations.get(sessionId) ?? Promise.resolve();
  }

  operationCount(sessionId: string): number {
    return this.operationLeaseCounts.get(sessionId) ?? 0;
  }

  /** 采样、节流与滞回的唯一入口；返回本轮生效的压力状态与最近一次可用采样。 */
  private readHeapPressure(observedAt: number): {
    active: boolean;
    sample: SessionHeapSample | null;
  } {
    if (
      this.heapSampleAttemptAt === undefined ||
      observedAt - this.heapSampleAttemptAt >= this.heapSampleIntervalMs
    ) {
      this.heapSampleAttemptAt = observedAt;
      try {
        this.latestHeapSample = this.heapSampler.sampleHeapUsage();
      } catch {
        // 采样失败不能影响回收：沿用上一轮状态；从未采样成功时按无压力处理。
        this.latestHeapSample = null;
      }
    }

    const sample = this.latestHeapSample;
    if (sample && Number.isFinite(sample.usageRatio)) {
      if (sample.usageRatio >= this.heapPressureRatio) {
        if (!this.heapPressureActive) {
          this.heapPressureActive = true;
          // 新的一轮压力：允许立刻记录一次「无可回收对象」的取证日志。
          this.heapPressureBlockedLoggedAt = undefined;
        }
      } else if (sample.usageRatio <= this.heapReleaseRatio) {
        // 低于解除阈值才退出；阈值之间的中间区保持上一轮状态（滞回）。
        this.heapPressureActive = false;
        this.heapPressureBlockedLoggedAt = undefined;
      }
    }
    return { active: this.heapPressureActive, sample };
  }

  /**
   * 压力回收：忽略 idle TTL，按 LRU 收到 target。
   *
   * 与高水位不同，这里的目标是真实内存而不是主会话配额，所以不区分配额：子代理子会话
   * 同样占本进程的 JS 堆，最久未用的会话先走。保护判据一条不改——压力只改变「何时动手」，
   * 不改变「谁能动」。
   */
  private reclaimUnderHeapPressure(
    candidates: readonly ResidencyCandidate[],
    factsById: ReadonlyMap<string, SessionResidencyFacts>,
    residentCount: number,
    observedAt: number,
    sample: SessionHeapSample | null,
    alreadyReclaimed: number,
  ): void {
    const lruOrder = (left: ResidencyCandidate, right: ResidencyCandidate): number =>
      left.lastUsedAt - right.lastUsedAt || left.sessionId.localeCompare(right.sessionId);
    const ordered = [...candidates].sort(lruOrder);

    let remaining = residentCount;
    let deactivated = 0;
    for (const candidate of ordered) {
      if (remaining <= this.targetCount) break;
      // 候选收集与执行之间可能已经发生去激活（例如子 record 消失让父会话失去
      // hasResidentChildren）。执行前重读事实，压力再大也不能用过期快照取消仍在运行的工作。
      const freshFacts = this.host.readResidencyFacts(candidate.sessionId);
      if (!freshFacts || !this.isEligible(candidate.sessionId, freshFacts)) {
        this.eligibleSinceAt.delete(candidate.sessionId);
        continue;
      }
      const eligibleSinceAt = this.eligibleSinceAt.get(candidate.sessionId) ?? observedAt;
      const decision = this.createDecision(
        "heap_pressure_lru",
        remaining,
        observedAt - eligibleSinceAt,
        this.resolveIdleTimeout(freshFacts),
        sample,
      );
      if (this.executeDeactivation(candidate.sessionId, decision)) {
        deactivated += 1;
        remaining -= 1;
      }
    }

    // 本轮（TTL 通道 + 压力通道）一条都没回收：这是事故里最缺的取证信息，
    // 必须能一眼看出被什么卡住。节流到与采样同频，避免每请求一份的日志风暴。
    if (deactivated > 0 || alreadyReclaimed > 0) return;
    if (
      this.heapPressureBlockedLoggedAt !== undefined &&
      observedAt - this.heapPressureBlockedLoggedAt < this.heapSampleIntervalMs
    ) {
      return;
    }
    this.heapPressureBlockedLoggedAt = observedAt;
    this.host.onHeapPressureBlocked?.(
      this.buildHeapPressureReport(sample, factsById, this.host.listSessionIds().length),
    );
  }

  private buildHeapPressureReport(
    sample: SessionHeapSample | null,
    factsById: ReadonlyMap<string, SessionResidencyFacts>,
    residentCount: number,
  ): SessionResidentHeapPressureReport {
    const protectedCounts = Object.fromEntries(
      PROTECTION_REASONS.map((reason) => [reason, 0]),
    ) as Record<SessionResidentProtectionReason, number>;
    let capResidentCount = 0;
    for (const [sessionId, facts] of factsById) {
      if (facts.countsTowardResidentCap !== false) capResidentCount += 1;
      for (const reason of this.protectionReasons(sessionId, facts)) {
        protectedCounts[reason] += 1;
      }
    }
    return {
      capResidentCount,
      // 0 表示最近一次采样不可用，不是「堆为空」。
      heapLimitBytes: sample?.heapLimitBytes ?? 0,
      heapUsageRatio: sample?.usageRatio ?? 0,
      heapUsedBytes: sample?.heapUsedBytes ?? 0,
      highWaterCount: this.highWaterCount,
      protectedCounts,
      residentCount,
      targetCount: this.targetCount,
    };
  }

  /** 返回本轮实际去激活的数量，供压力通道在本轮剩余常驻数上继续收敛。 */
  private reclaimIdleExpired(
    candidates: readonly ResidencyCandidate[],
    residentCount: number,
    observedAt: number,
  ): number {
    const expiredCandidates = candidates
      .filter((candidate) => observedAt - candidate.eligibleSinceAt >= candidate.idleTimeoutMs)
      .sort(
        (left, right) =>
          left.eligibleSinceAt - right.eligibleSinceAt ||
          left.lastUsedAt - right.lastUsedAt ||
          left.sessionId.localeCompare(right.sessionId),
      );

    let remaining = residentCount;
    let deactivated = 0;
    for (const candidate of expiredCandidates) {
      // 候选收集后可能重新订阅或启动后台任务，TTL 到期也不能绕过
      // fresh facts 与 eligibleSince 二次校验。
      const freshFacts = this.host.readResidencyFacts(candidate.sessionId);
      if (!freshFacts || !this.isEligible(candidate.sessionId, freshFacts)) {
        this.eligibleSinceAt.delete(candidate.sessionId);
        continue;
      }
      // TTL 可能随事实变化（例如子会话从派发态转入终态），二次校验用新值而不是候选快照。
      const freshIdleTimeoutMs = this.resolveIdleTimeout(freshFacts);
      const eligibleSinceAt = this.eligibleSinceAt.get(candidate.sessionId);
      if (eligibleSinceAt === undefined || observedAt - eligibleSinceAt < freshIdleTimeoutMs) {
        continue;
      }
      const decision = this.createDecision(
        "idle_timeout",
        remaining,
        observedAt - eligibleSinceAt,
        freshIdleTimeoutMs,
      );
      if (this.executeDeactivation(candidate.sessionId, decision)) {
        remaining -= 1;
        deactivated += 1;
      }
    }
    return deactivated;
  }

  private reclaimAboveHighWater(
    initialCandidates: readonly ResidencyCandidate[],
    observedAt: number,
  ): void {
    // 高水位只统计占配额的会话。子代理子会话天然瞬态（无自己的进程、只借父 App 适配器），
    // 且它们的 lastUsedAt 通常最新——混在一起按 LRU 排，被踢的反而是用户想保留的主会话。
    // 复用本轮的候选快照，不再重复读一遍事实。
    const remainingResidentIdSet = new Set(this.host.listSessionIds());
    const capCandidates = initialCandidates.filter(
      (candidate) =>
        candidate.countsTowardResidentCap && remainingResidentIdSet.has(candidate.sessionId),
    );
    let residentCount = capCandidates.length;
    if (residentCount <= this.highWaterCount) return;

    const highWaterCandidates = capCandidates.sort(
      (left, right) =>
        left.lastUsedAt - right.lastUsedAt || left.sessionId.localeCompare(right.sessionId),
    );

    for (const candidate of highWaterCandidates) {
      if (residentCount <= this.targetCount) break;
      // 候选收集与执行之间可能有订阅/后台任务等新事实。执行前必须重读，
      // 不能让过期 LRU 快照取消仍在运行的 session。
      const freshFacts = this.host.readResidencyFacts(candidate.sessionId);
      if (!freshFacts || !this.isEligible(candidate.sessionId, freshFacts)) {
        this.eligibleSinceAt.delete(candidate.sessionId);
        continue;
      }
      const eligibleSinceAt = this.eligibleSinceAt.get(candidate.sessionId) ?? observedAt;
      const decision = this.createDecision(
        "high_water_lru",
        residentCount,
        observedAt - eligibleSinceAt,
        this.resolveIdleTimeout(freshFacts),
      );
      if (this.executeDeactivation(candidate.sessionId, decision)) {
        residentCount -= 1;
      }
    }
  }

  private isEligible(sessionId: string, facts: SessionResidencyFacts): boolean {
    return this.protectionReasons(sessionId, facts).length === 0;
  }

  private protectionReasons(
    sessionId: string,
    facts: SessionResidencyFacts,
  ): SessionResidentProtectionReason[] {
    const reasons: SessionResidentProtectionReason[] = [];
    if (!facts.persisted) reasons.push("unpersisted");
    if (facts.hasResidencyBlockingWork) reasons.push("residency_blocking_work");
    if (facts.hasPendingInteractions) reasons.push("pending_interaction");
    if (facts.hasQueuedCommands) reasons.push("queued_command");
    if (facts.hasSubscribers) reasons.push("subscribers");
    if (facts.hasLegacySubscriber) reasons.push("legacy_subscriber");
    if (facts.hasResidentChildren) reasons.push("resident_child");
    if ((this.operationLeaseCounts.get(sessionId) ?? 0) > 0) reasons.push("operation_lease");
    if (this.inFlightDeactivations.has(sessionId)) reasons.push("deactivation_in_flight");
    return reasons;
  }

  private readResidentFacts(residentIds: readonly string[]): Map<string, SessionResidencyFacts> {
    const factsById = new Map<string, SessionResidencyFacts>();
    for (const sessionId of residentIds) {
      const facts = this.host.readResidencyFacts(sessionId);
      if (facts) factsById.set(sessionId, facts);
      else this.eligibleSinceAt.delete(sessionId);
    }
    return factsById;
  }

  private readCandidates(
    factsById: ReadonlyMap<string, SessionResidencyFacts>,
    observedAt: number,
  ): ResidencyCandidate[] {
    const candidates: ResidencyCandidate[] = [];
    for (const [sessionId, facts] of factsById) {
      if (!this.isEligible(sessionId, facts)) {
        this.eligibleSinceAt.delete(sessionId);
        continue;
      }
      let eligibleSinceAt = this.eligibleSinceAt.get(sessionId);
      if (eligibleSinceAt === undefined) {
        eligibleSinceAt = observedAt;
        this.eligibleSinceAt.set(sessionId, eligibleSinceAt);
      }
      candidates.push({
        countsTowardResidentCap: facts.countsTowardResidentCap !== false,
        eligibleSinceAt,
        idleTimeoutMs: this.resolveIdleTimeout(facts),
        lastUsedAt: Math.max(
          facts.lastActivityAt,
          this.lastTouchedAt.get(sessionId) ?? Number.NEGATIVE_INFINITY,
        ),
        sessionId,
      });
    }
    return candidates;
  }

  /** 事实级 TTL 覆盖；非法值（负数 / NaN）回落到全局值，不让坏事实永久保活。 */
  private resolveIdleTimeout(facts: SessionResidencyFacts): number {
    const override = facts.idleTimeoutMs;
    return typeof override === "number" && Number.isFinite(override) && override >= 0
      ? override
      : this.idleTimeoutMs;
  }

  private createDecision(
    reason: SessionDeactivationReason,
    residentCountBefore: number,
    idleMs: number,
    idleTimeoutMs: number = this.idleTimeoutMs,
    heap?: SessionHeapSample | null,
  ): SessionDeactivationDecision {
    return {
      highWaterCount: this.highWaterCount,
      idleMs: Math.max(0, idleMs),
      idleTimeoutMs,
      reason,
      residentCountBefore,
      targetCount: this.targetCount,
      ...(heap
        ? {
            heap: {
              heapLimitBytes: heap.heapLimitBytes,
              heapUsedBytes: heap.heapUsedBytes,
              usageRatio: heap.usageRatio,
            },
          }
        : {}),
    };
  }

  private executeDeactivation(sessionId: string, decision: SessionDeactivationDecision): boolean {
    let pending: Promise<void>;
    try {
      pending = this.host.deactivate(sessionId);
    } catch (error) {
      this.host.onError?.(sessionId, error, decision);
      return false;
    }

    const tracked = pending
      .then(() => this.host.onDeactivated?.(sessionId, decision))
      .catch((error: unknown) => this.host.onError?.(sessionId, error, decision))
      .finally(() => {
        if (this.inFlightDeactivations.get(sessionId) === tracked) {
          this.inFlightDeactivations.delete(sessionId);
        }
      });
    this.inFlightDeactivations.set(sessionId, tracked);
    this.eligibleSinceAt.delete(sessionId);
    this.lastTouchedAt.delete(sessionId);
    return true;
  }

  private pruneMetadata(residentIds: ReadonlySet<string>): void {
    for (const sessionId of this.lastTouchedAt.keys()) {
      if (
        !residentIds.has(sessionId) &&
        !this.inFlightDeactivations.has(sessionId) &&
        !this.operationLeaseCounts.has(sessionId)
      ) {
        this.lastTouchedAt.delete(sessionId);
      }
    }
    for (const sessionId of this.eligibleSinceAt.keys()) {
      if (!residentIds.has(sessionId) && !this.inFlightDeactivations.has(sessionId)) {
        this.eligibleSinceAt.delete(sessionId);
      }
    }
  }
}
