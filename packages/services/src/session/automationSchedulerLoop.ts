// 定时任务调度循环（进程无关）：桌面 scheduler utility process 与后续云机 Core 共用同一份实现。
// 本模块只回答三件事——什么时候该跑（claimDue）、该跑谁（认领到的行）、跑完怎么结算（状态机回写）；
// 「把这一次派发送到目标环境」由调用方注入的 executor 完成，因此这里不认识 Electron 消息通道、
// 不碰 UI 与 agent runtime，也不预设派发链是「desktop → main → host」还是「云机进程内直连」。
// 契约与不变量见 packages/services/spec/automation-scheduler-loop.md。
import { computeAutomationNextRunAt, isOneShotAutomation } from "./automationCron.js";
import { cleanupCompletedOneShotBestEffort } from "./automationRunLifecycle.js";
import type { AutomationRepo } from "./automationRepo.js";
import type { OffPeakTaskRepo } from "./offPeakTaskRepo.js";
import type { AutomationDispatchEntitlement } from "./automationModelSelection.js";
import {
  resolveWorkspaceKey,
  type ModelSelection,
  type ZCodeAutomation,
  type ZCodeAutomationTrigger,
  type ZCodeOffPeakTask,
} from "@zcode/shared";

/** 轮询间隔：cron 最小粒度是分钟，20s 轮询足以按时命中且开销低。 */
export const AUTOMATION_SCHEDULER_POLL_INTERVAL_MS = 20_000;
/**
 * misfire 宽限：next_run_at 早于 now 超过该值，视为「关机/休眠/退出期间错过的窗口」→ 记 skipped 不补跑。
 * 取值需明显大于一次正常轮询延迟（避免把正常到点误判成 misfire），又能覆盖短暂卡顿。
 */
export const AUTOMATION_SCHEDULER_MISFIRE_GRACE_MS = 5 * 60_000;
/** 闲时任务派发失败退避：30s 起、指数翻倍、上限 15 分钟；与 automation 的退避常量各自独立。 */
export const OFF_PEAK_DISPATCH_RETRY_BASE_MS = 30_000;
export const OFF_PEAK_DISPATCH_RETRY_CAP_MS = 15 * 60_000;

/**
 * Start Plan 生效窗口感知的时间边界（spec automation-start-plan-window-dispatch.md D5，
 * 2026-11-30 裁决值）。生效时刻真源是服务端下发的 effectiveAt，这里只定义等待行为的边界：
 * - 激活宽限：到 effectiveAt 仍 pending 时，宽限内按重检档顺延（不计失败次数），超宽限 permanent；
 * - 重检档：宽限期内每 2 分钟重新预检一次（依赖 AccountProviderService 到点自动重查，不主动 refresh）；
 * - 等待上限：防异常快照把一次性任务挂死超过 30 天。
 */
export const ENTITLEMENT_ACTIVATION_GRACE_MS = 30 * 60_000;
export const ENTITLEMENT_RECHECK_MS = 2 * 60_000;
export const MAX_ENTITLEMENT_WAIT_MS = 30 * 24 * 60 * 60_000;

export type AutomationSchedulerLogLevel = "info" | "warn" | "error";

export type AutomationSchedulerLog = (level: AutomationSchedulerLogLevel, message: string) => void;

/** 一次 cron / manual 派发：循环已认领并写好 run 台账，executor 只负责把它送到目标环境。 */
export interface AutomationDispatchRequest {
  automation: ZCodeAutomation;
  runId: string;
  trigger: ZCodeAutomationTrigger;
  /** run 台账已固定的模型选择；缺省时由目标 Host 首次形成 Submission 时固定。 */
  modelSelection?: ModelSelection;
}

/**
 * 派发结果三态：成功、可恢复失败（退避重试）、确定性失败（直接终态）。
 * executor 在「派发结果可达」时 resolve，不等任务执行完成。
 */
export type AutomationDispatchResult =
  | { ok: true; sessionId?: string | null }
  | { ok: false; error?: string; failureKind?: "transient" | "permanent" };

/** 一次闲时任务派发：modelSelection 由循环保证非空。 */
export interface OffPeakDispatchRequest {
  task: ZCodeOffPeakTask;
  modelSelection: ModelSelection;
}

export type OffPeakDispatchResult =
  | {
      ok: true;
      /** Host 在放行 CLI 生命周期通知前已落 running：只清退避，不得覆写新票等待或接管状态。 */
      lifecycleManaged?: true;
      conversationId?: string;
      sessionId?: string;
    }
  | { ok: false; error?: string; failureKind?: "transient" | "permanent" };

export interface AutomationSchedulerExecutor {
  dispatchAutomation(request: AutomationDispatchRequest): Promise<AutomationDispatchResult>;
  /**
   * 派发前预检（spec automation-start-plan-window-dispatch.md D3）：在建 run 行之前解析
   * 模型选择权益，Start Plan 待生效时返回 defer 让循环顺延。未实现视为 ok（兼容旧宿主，
   * 行为与无预检时一致）；桌面 scheduler 经 main→host RPC 实现，云机进程内直连实现。
   */
  preflightAutomation?(request: {
    automation: ZCodeAutomation;
    modelSelection?: ModelSelection;
  }): Promise<AutomationDispatchEntitlement>;
  /** 只有装配了 offPeakRepo 的宿主才需要实现；云机不跑闲时任务（spec D4）。 */
  dispatchOffPeakTask?(request: OffPeakDispatchRequest): Promise<OffPeakDispatchResult>;
}

/** 循环用到的仓储方法面：只取实际调用到的，测试可以只实现这些。 */
type AutomationLoopRepo = Pick<
  AutomationRepo,
  | "ensureReady"
  | "claimDue"
  | "claimManualRuns"
  | "upsertRunClaimed"
  | "getRun"
  | "skipAndReschedule"
  | "get"
  | "markRunDispatch"
  | "markDispatched"
  | "markDispatchFailed"
  | "markManualRunDispatched"
  | "releaseClaim"
  | "releaseManualClaim"
  | "deferDispatchUntil"
  | "cleanupCompletedOneShot"
>;

type OffPeakLoopRepo = Pick<
  OffPeakTaskRepo,
  | "claimDue"
  | "releaseClaim"
  | "markRunning"
  | "markTerminal"
  | "countActive"
  | "recoverInterrupted"
>;

interface AutomationSchedulerLoopBaseDeps {
  automationRepo: AutomationLoopRepo;
  executor: AutomationSchedulerExecutor;
  log: AutomationSchedulerLog;
  /** 时钟唯一来源：到期判定与结算时间戳都取它。默认 Date.now。 */
  now?: () => number;
  /** 闲时任务执行中计数变化（桌面据此 + 设置决定 powerSaveBlocker）；仅在值变化时回调。 */
  onOffPeakActiveCountChanged?: (count: number) => void;
}

/**
 * off-peak 可选：缺省时整段闲时任务逻辑跳过（云机不跑闲时任务，spec D4）。
 * 传入 offPeakRepo 时必须同时实现 dispatchOffPeakTask——联合类型让「给了 repo 却没有派发器」
 * 直接成为编译错误，而不是运行时静默丢任务。
 */
export type AutomationSchedulerLoopDeps = AutomationSchedulerLoopBaseDeps &
  (
    | { offPeakRepo?: undefined }
    | {
        offPeakRepo: OffPeakLoopRepo;
        executor: AutomationSchedulerExecutor & {
          dispatchOffPeakTask(request: OffPeakDispatchRequest): Promise<OffPeakDispatchResult>;
        };
      }
  );

export interface AutomationSchedulerLoop {
  /** 就绪 → off-peak 中断恢复 → 首轮 tick → 按轮询间隔持续 tick。重复调用无副作用。 */
  start(): Promise<void>;
  /**
   * 跑一轮：认领 → 派发 → （结果回来时）结算。
   * 不含就绪门控与轮询合流，供测试或自有时钟的调用方驱动；派发不等待结果，因此本方法很快返回。
   */
  runTick(): Promise<void>;
  /** 请求一轮：忙碌时合流到本轮之后立即补跑，避免用户白等一次轮询间隔。 */
  requestTick(): void;
  /** 等在途派发与结算全部结束（测试与优雅退出用）。 */
  idle(): Promise<void>;
  /** 停轮询并释放本实例在途认领（退出路径尽力而为，幂等）。 */
  dispose(): Promise<void>;
}

type InFlight = {
  automationId: string;
  workspaceKey: string;
  trigger: ZCodeAutomationTrigger;
};

/** 派发时间戳：优先用 next_run_at（重试期间不变，保证 runId 稳定），退到 retry_at / now。 */
function resolveScheduledAt(automation: ZCodeAutomation, now: number): number {
  return automation.nextRunAt ?? automation.retryAt ?? now;
}

/** runId 是派发幂等边界：同一个 automation 的同一个计划时刻只会有一行 run 台账。 */
function buildRunId(automationId: string, scheduledAt: number): string {
  return `${automationId}:${scheduledAt}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createAutomationSchedulerLoop(
  deps: AutomationSchedulerLoopDeps,
): AutomationSchedulerLoop {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log;

  // off-peak 装配是可选段：没有 repo 的宿主（云机）连同计数回调/中断恢复一起跳过，
  // 不在运行时判断「有没有方法」，而是编译期就要求「有 repo 必有派发器」。
  type OffPeakWiring = {
    repo: OffPeakLoopRepo;
    dispatch(request: OffPeakDispatchRequest): Promise<OffPeakDispatchResult>;
  };
  const offPeak: OffPeakWiring | null = deps.offPeakRepo
    ? {
        repo: deps.offPeakRepo,
        dispatch: (request) => deps.executor.dispatchOffPeakTask(request),
      }
    : null;

  let ticking = false;
  let tickRequested = false;
  let starting = false;
  let ready = false;
  let disposed = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  /** runId → 在途派发上下文；退出时据此释放认领。进程崩溃丢表时靠 claimDue 的僵尸回收兜底。 */
  const inFlight = new Map<string, InFlight>();
  /** 进程内退避表：offPeakTaskId → 下次允许派发时间/已失败次数。进程重启即重置，无害。 */
  const offPeakRetryAt = new Map<string, number>();
  const offPeakRetryAttempts = new Map<string, number>();
  /** 在途派发集合：仅用于退出时释放认领；迟到结果凭 offPeakTaskId 即可结算，不依赖它。 */
  const offPeakInFlight = new Set<string>();
  /** 未结算的派发 promise：只为让心跳/测试能等到归零，以及避免 unhandled rejection。 */
  const pendingDispatches = new Set<Promise<void>>();
  let lastOffPeakActiveCount = -1;

  function trackDispatch(task: Promise<void>): void {
    pendingDispatches.add(task);
    void task.finally(() => pendingDispatches.delete(task));
  }

  async function reportOffPeakActiveCount(): Promise<void> {
    if (!offPeak) return;
    try {
      const count = await offPeak.repo.countActive();
      if (count === lastOffPeakActiveCount) return;
      lastOffPeakActiveCount = count;
      deps.onOffPeakActiveCountChanged?.(count);
    } catch (error) {
      log("warn", `off-peak active count report failed: ${errorMessage(error)}`);
    }
  }

  /** 派发后异步结算：结算完成再请求一轮（manual 可能刚因 single-flight 锁被挡住）。 */
  function startAutomationDispatch(request: AutomationDispatchRequest): void {
    const settleTask = (async () => {
      try {
        const result = await deps.executor.dispatchAutomation(request);
        await settleAutomationDispatchResult(request, result);
      } catch (error) {
        log(
          "error",
          `settle dispatch result failed runId=${request.runId}: ${errorMessage(error)}`,
        );
      }
      requestTick();
    })();
    trackDispatch(settleTask);
  }

  /**
   * 预检 defer 的顺延决策（spec D5 行为与时间边界）。
   * 输入的 effectiveAt 是 Unix 秒（服务端下发生效时刻真源），这里换算为毫秒。
   */
  async function deferForEntitlement(
    automation: ZCodeAutomation,
    defer: { effectiveAt: number; reason: string },
    context: { at: number; runId: string; workspaceKey: string; scheduledAt: number },
  ): Promise<void> {
    const automationId = automation.automationId;
    const effectiveAtMs = defer.effectiveAt * 1000;
    const formatTime = (ts: number) => new Date(ts).toLocaleString();

    // 任务截止早于套餐生效：等待注定等不到，一次性与重复任务同口径立即 permanent。
    if (automation.endAt !== undefined && automation.endAt < effectiveAtMs) {
      await deps.automationRepo.markDispatchFailed(automationId, {
        failedAt: context.at,
        kind: "permanent",
        error: `套餐生效时间（${formatTime(effectiveAtMs)}）晚于任务截止时间（${formatTime(automation.endAt)}），无法等待套餐生效后执行`,
      });
      return;
    }

    // 重复任务不进入等待：本轮记 skipped 推进下一周期，窗口开后正常跑，不改相位。
    if (!isOneShotAutomation(automation)) {
      await deps.automationRepo.skipAndReschedule({
        automationId,
        runId: context.runId,
        workspaceKey: context.workspaceKey,
        scheduledAt: context.scheduledAt,
        reason: "entitlement-pending",
        nextRunAt: computeAutomationNextRunAt(automation, context.at),
      });
      log(
        "info",
        `skip dispatch, entitlement pending automation=${automationId} scheduledAt=${context.scheduledAt} effectiveAt=${defer.effectiveAt}`,
      );
      return;
    }

    // 异常快照防护：生效时刻远得离谱（超过等待上限）时立即 permanent，防止任务被挂死。
    if (effectiveAtMs - context.at > MAX_ENTITLEMENT_WAIT_MS) {
      await deps.automationRepo.markDispatchFailed(automationId, {
        failedAt: context.at,
        kind: "permanent",
        error: `套餐生效时间（${formatTime(effectiveAtMs)}）超出最大等待上限（${Math.round(MAX_ENTITLEMENT_WAIT_MS / 86_400_000)} 天），已终止等待`,
      });
      return;
    }

    if (effectiveAtMs <= context.at) {
      // 已到生效时刻但权益仍 pending：不主动 refresh（依赖 AccountProviderService 到点自动重查），
      // 激活宽限内按固定档重检且不计失败次数；超宽限按 permanent 终态并写明诊断。
      if (context.at <= effectiveAtMs + ENTITLEMENT_ACTIVATION_GRACE_MS) {
        await deferAndWait({
          automation,
          nextRunAt: context.at + ENTITLEMENT_RECHECK_MS,
          defer,
          at: context.at,
          waitKind: "entitlement-recheck",
        });
        return;
      }
      await deps.automationRepo.markDispatchFailed(automationId, {
        failedAt: context.at,
        kind: "permanent",
        error: `套餐在 ${formatTime(effectiveAtMs + ENTITLEMENT_ACTIVATION_GRACE_MS)} 后仍未生效（额度未同步），请检查套餐状态后重启任务`,
      });
      log(
        "warn",
        `entitlement activation grace exceeded automation=${automationId} effectiveAt=${defer.effectiveAt}`,
      );
      return;
    }

    // 首次 defer：一次性任务顺延到生效时刻；跨休眠按「补跑」语义由 claimDue 保留等待标记。
    await deferAndWait({
      automation,
      nextRunAt: effectiveAtMs,
      defer,
      at: context.at,
      waitKind: "entitlement-pending",
    });
  }

  /** 写入等待态并记日志；owner 守卫失败（changes=0）说明认领已被接管，只记 warn 不覆盖。 */
  async function deferAndWait(params: {
    automation: ZCodeAutomation;
    nextRunAt: number;
    defer: { effectiveAt: number; reason: string };
    at: number;
    waitKind: "entitlement-pending" | "entitlement-recheck";
  }): Promise<void> {
    const automationId = params.automation.automationId;
    const deferred = await deps.automationRepo.deferDispatchUntil({
      automationId,
      nextRunAt: params.nextRunAt,
      reason: params.defer.reason,
      now: params.at,
    });
    if (!deferred) {
      log(
        "warn",
        `defer dispatch lost claim automation=${automationId} waitKind=${params.waitKind}`,
      );
      return;
    }
    log(
      "info",
      `defer dispatch until entitlement effective automation=${automationId} waitKind=${params.waitKind} nextRunAt=${params.nextRunAt} effectiveAt=${params.defer.effectiveAt}`,
    );
  }

  async function dispatchClaimedAutomation(automation: ZCodeAutomation, at: number): Promise<void> {
    const scheduledAt = resolveScheduledAt(automation, at);
    const runId = buildRunId(automation.automationId, scheduledAt);
    const workspaceKey = resolveWorkspaceKey({
      workspacePath: automation.workspacePath,
      workspaceIdentity: automation.workspaceIdentity,
    });
    const isRetry = automation.dispatchAttempts > 0;
    // 等待型任务从 waiting_entitlement 被唤醒（next_run_at=生效时刻/重检档）。按 spec D3-D5，
    // 它属于「补跑」语义：跳过 misfire 判定，否则 App 恰好睡过生效点会把预约任务永久终结。
    const waitingEntitlement = automation.dispatchStatus === "waiting_entitlement";

    // misfire：首轮（非重试）且计划触发时间已远早于 now → 认定错过窗口。
    // 任务级 catchUpMissed=true 时不跳过：照常派发一次，scheduledAt 仍用原计划时刻，
    // runId 的幂等边界不变；补跑结束后按正常结算推进（一次性任务随之进入终态）。
    const missed =
      !isRetry &&
      !waitingEntitlement &&
      automation.nextRunAt != null &&
      automation.nextRunAt <= at - AUTOMATION_SCHEDULER_MISFIRE_GRACE_MS;
    if (missed && automation.catchUpMissed === true) {
      log(
        "info",
        `catch-up missed window automation=${automation.automationId} scheduledAt=${scheduledAt} lateMs=${at - scheduledAt}`,
      );
    }
    if (missed && automation.catchUpMissed !== true) {
      // 纯一次性任务（如 delayMinutes 落成的 minute scheduleRule）错过窗口后，
      // 通用重算会给出 anchorAt + k*interval 的下一周期，让“只跑一次”的提醒在后续周期
      // 继续执行。一次性语义是确定的目标时刻，错过即终态，不得再排程新的执行承诺。
      const finalize = isOneShotAutomation(automation);
      const nextRunAt = finalize ? null : computeAutomationNextRunAt(automation, at);
      await deps.automationRepo.skipAndReschedule({
        automationId: automation.automationId,
        runId,
        workspaceKey,
        scheduledAt,
        reason: "computer_asleep_or_app_not_running",
        nextRunAt,
        finalize,
      });
      // skip finalize 是不经 turn 的真终态收口：其 skipped run 没有后续回写，收口后立即回收整行，
      // 不必等下次 initialize/扫表（清理谓词由仓储统一守，失败只 warn）。
      if (finalize) {
        await cleanupCompletedOneShotBestEffort({
          automationId: automation.automationId,
          runId,
          repo: deps.automationRepo,
          logWarn: (message, error) =>
            log("warn", error ? `${message}: ${errorMessage(error)}` : message),
        });
      }
      log(
        "info",
        `skip missed window automation=${automation.automationId} scheduledAt=${scheduledAt}${finalize ? " finalized=one-shot" : ""}`,
      );
      return;
    }

    // 已有 run 台账的重试跳过预检（spec D3 第 3 步）：固定执行事实不能被当前权益重新解释。
    // 预检阶段的失败不建 run 行，因此「attempts>0 但无 run 行」仍按首轮走预检。
    const existingRun = isRetry ? await deps.automationRepo.getRun(runId) : null;
    let preflight: AutomationDispatchEntitlement | { ok: true; selection?: undefined };
    if (existingRun) {
      preflight = { ok: true };
    } else if (deps.executor.preflightAutomation) {
      preflight = await deps.executor.preflightAutomation({
        automation,
        ...(automation.modelSelection ? { modelSelection: automation.modelSelection } : {}),
      });
    } else {
      // 旧宿主未实现预检：视为 ok，行为与无预检时一致（spec D3 第 5 步）。
      preflight = { ok: true };
    }

    if (!preflight.ok) {
      if (preflight.kind === "defer") {
        await deferForEntitlement(automation, preflight, { at, runId, workspaceKey, scheduledAt });
        return;
      }
      // 预检 transient/permanent 失败：不建 run 行，直接按 automation 行结算
      // （markDispatchFailed 不依赖 run 台账，spec D3 第 7 步）。
      await deps.automationRepo.markDispatchFailed(automation.automationId, {
        failedAt: at,
        error: preflight.error,
        kind: preflight.kind,
        // transient 达上限后循环任务跳下一个正常 next_run_at。
        nextRunAt: await deps.automationRepo
          .get(automation.automationId)
          .then((row) => (row ? computeAutomationNextRunAt(row, at) : null)),
      });
      log(
        preflight.kind === "permanent" ? "warn" : "info",
        `preflight ${preflight.kind} failure automation=${automation.automationId} runId=${runId}: ${preflight.error}`,
      );
      return;
    }

    // ok：先落/更新 run 台账（claimed），再把请求交给 executor。预检返回的 selection 与派发
    // 解析同源，随 runId 冻结（COALESCE 只填空行），保证预检与真正派发是同一份选择
    // （spec D3 第 8 步）；旧宿主无 selection 时保持原语义，由目标 Host 首次派发时固定。
    const preflightSelection = preflight.selection;
    await deps.automationRepo.upsertRunClaimed({
      runId,
      automationId: automation.automationId,
      workspaceKey,
      scheduledAt,
      trigger: "schedule",
      ...(preflightSelection ? { modelSelection: preflightSelection } : {}),
    });
    inFlight.set(runId, {
      automationId: automation.automationId,
      workspaceKey,
      trigger: "schedule",
    });
    const run = await deps.automationRepo.getRun(runId);
    const modelSelection = preflightSelection ?? run?.modelSelection ?? automation.modelSelection;
    startAutomationDispatch({
      automation,
      runId,
      trigger: "schedule",
      ...(modelSelection ? { modelSelection } : {}),
    });
  }

  function dispatchClaimedManual(
    automation: ZCodeAutomation,
    run: { runId: string; modelSelection?: ModelSelection },
  ): void {
    inFlight.set(run.runId, {
      automationId: automation.automationId,
      workspaceKey: resolveWorkspaceKey({
        workspacePath: automation.workspacePath,
        workspaceIdentity: automation.workspaceIdentity,
      }),
      trigger: "manual",
    });
    startAutomationDispatch({
      automation,
      runId: run.runId,
      trigger: "manual",
      ...(run.modelSelection ? { modelSelection: run.modelSelection } : {}),
    });
  }

  async function settleAutomationDispatchResult(
    request: AutomationDispatchRequest,
    result: AutomationDispatchResult,
  ): Promise<void> {
    const { automation, runId, trigger } = request;
    const automationId = automation.automationId;
    // workspaceKey 与认领时写入 run 台账的值同源（resolveWorkspaceKey 是纯函数），
    // 因此结算路径不依赖在途上下文存活。
    const workspaceKey = resolveWorkspaceKey({
      workspacePath: automation.workspacePath,
      workspaceIdentity: automation.workspaceIdentity,
    });
    inFlight.delete(runId);
    const at = now();

    if (result.ok) {
      if (trigger === "manual") {
        await deps.automationRepo.markManualRunDispatched({
          runId,
          sessionId: result.sessionId ?? null,
          dispatchedAt: at,
        });
        // host ok 只表示 prompt accepted/queued，真实终态由 host subscription 收口，
        // 因此这里不释放 manual claim。
        return;
      }
      await deps.automationRepo.markRunDispatch({
        runId,
        dispatchStatus: "dispatched",
        sessionId: result.sessionId ?? null,
      });
      const automationRow = await deps.automationRepo.get(automationId);
      const nextRunAt = automationRow ? computeAutomationNextRunAt(automationRow, at) : null;
      await deps.automationRepo.markDispatched(automationId, { dispatchedAt: at, nextRunAt });
      return;
    }

    await deps.automationRepo.markRunDispatch({
      runId,
      dispatchStatus: "failed_to_dispatch",
      error: result.error ?? "dispatch failed",
    });
    if (trigger === "manual") {
      // host 只回报 accepted/queued 是否成功：派发失败说明没有可等待的 turn，必须放开 single-flight 锁。
      await releaseManualClaimForSettledRun({ automationId, runId, workspaceKey });
      return;
    }
    const kind = result.failureKind ?? "transient";
    await deps.automationRepo.markDispatchFailed(automationId, {
      failedAt: at,
      error: result.error ?? "dispatch failed",
      kind,
      // transient 达上限后循环任务跳下一个正常 next_run_at。
      nextRunAt: await deps.automationRepo
        .get(automationId)
        .then((row) => (row ? computeAutomationNextRunAt(row, at) : null)),
    });
  }

  /**
   * 释放 manual single-flight 锁。`workspaceKey` 正常来自在途上下文；
   * 缺失时依次回退 run 台账与 automation（防御性，与历史行为一致）。
   */
  async function releaseManualClaimForSettledRun(params: {
    automationId: string;
    runId: string;
    workspaceKey?: string;
  }): Promise<void> {
    const releaseWorkspaceKey =
      params.workspaceKey ??
      (await deps.automationRepo.getRun(params.runId).then((run) => run?.workspaceKey)) ??
      (await deps.automationRepo
        .get(params.automationId)
        .then((automation) => automation?.workspaceKey));
    if (!releaseWorkspaceKey) {
      log(
        "error",
        `manual claim release skipped: workspaceKey missing automation=${params.automationId} runId=${params.runId}`,
      );
      return;
    }
    await deps.automationRepo.releaseManualClaim(params.automationId, releaseWorkspaceKey);
  }

  /**
   * 认领后派发闲时任务。退避中的任务立即释放认领等下轮（进程内退避表；每轮 claim+release
   * 两次写，任务数小、WAL 下开销可忽略——若退避任务成规模再把退避下沉进 claimDue）。
   */
  async function dispatchClaimedOffPeakTask(
    wiring: OffPeakWiring,
    task: ZCodeOffPeakTask,
    at: number,
  ): Promise<void> {
    const retryAt = offPeakRetryAt.get(task.offPeakTaskId) ?? 0;
    if (retryAt > at) {
      await wiring.repo.releaseClaim(task.offPeakTaskId, { now: at });
      return;
    }
    if (!task.modelSelection) {
      // 仓库只认领 schedulable=1 的任务，而清空 Selection 时会同步写 schedulable=0，
      // 所以这里理论上不可达；保留守卫是为了不把"待修复"任务派发成无模型的 run。
      await wiring.repo.releaseClaim(task.offPeakTaskId, { now: at });
      log(
        "warn",
        `off-peak task claimed without model selection, released task=${task.offPeakTaskId}`,
      );
      return;
    }
    offPeakInFlight.add(task.offPeakTaskId);
    startOffPeakDispatch(wiring, { task, modelSelection: task.modelSelection });
    log("info", `off-peak dispatch requested task=${task.offPeakTaskId}`);
  }

  function startOffPeakDispatch(wiring: OffPeakWiring, request: OffPeakDispatchRequest): void {
    const offPeakTaskId = request.task.offPeakTaskId;
    const settleTask = (async () => {
      try {
        const result = await wiring.dispatch(request);
        offPeakInFlight.delete(offPeakTaskId);
        await settleOffPeakDispatchResult(wiring, offPeakTaskId, result);
      } catch (error) {
        log(
          "error",
          `settle off-peak dispatch result failed task=${offPeakTaskId}: ${errorMessage(error)}`,
        );
      }
    })();
    trackDispatch(settleTask);
  }

  /**
   * 闲时任务派发结果结算。
   *
   * 不能忽略 failureKind：缺模型/凭证等确定性配置错误若也无限退避，
   * 导致任务永久显示等待算力并反复消耗服务端 ticket。只有 transient 才允许回 queued。
   */
  async function settleOffPeakDispatchResult(
    wiring: OffPeakWiring,
    offPeakTaskId: string,
    result: OffPeakDispatchResult,
  ): Promise<void> {
    const at = now();
    if (result.ok) {
      offPeakRetryAt.delete(offPeakTaskId);
      offPeakRetryAttempts.delete(offPeakTaskId);
      if (result.lifecycleManaged) return;
      const updated = await wiring.repo.markRunning(offPeakTaskId, {
        startedAt: at,
        ...(result.conversationId ? { conversationId: result.conversationId } : {}),
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
      });
      if (!updated) {
        await wiring.repo.releaseClaim(offPeakTaskId, { now: at });
        log(
          "warn",
          `off-peak dispatch result dropped (task no longer queued) task=${offPeakTaskId}`,
        );
      }
      return;
    }

    const error = result.error ?? "dispatch failed";
    if (result.failureKind === "permanent") {
      offPeakRetryAt.delete(offPeakTaskId);
      offPeakRetryAttempts.delete(offPeakTaskId);
      const failed = await wiring.repo.markTerminal(offPeakTaskId, {
        status: "failed",
        endedAt: at,
        failureReason: error,
        dispatchError: error,
      });
      if (!failed) {
        await wiring.repo.releaseClaim(offPeakTaskId, { now: at });
        log(
          "warn",
          `off-peak permanent dispatch result dropped (task already changed) task=${offPeakTaskId}`,
        );
        return;
      }
      log("warn", `off-peak dispatch permanently failed task=${offPeakTaskId}: ${error}`);
      return;
    }

    const attempts = (offPeakRetryAttempts.get(offPeakTaskId) ?? 0) + 1;
    offPeakRetryAttempts.set(offPeakTaskId, attempts);
    const backoff = Math.min(
      OFF_PEAK_DISPATCH_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1),
      OFF_PEAK_DISPATCH_RETRY_CAP_MS,
    );
    offPeakRetryAt.set(offPeakTaskId, at + backoff);
    await wiring.repo.releaseClaim(offPeakTaskId, { error, now: at });
    log(
      "warn",
      `off-peak dispatch failed task=${offPeakTaskId} attempts=${attempts} retryIn=${backoff}ms: ${error}`,
    );
  }

  /** 单轮本体：顺序与拆分前的 tick 逐条一致。 */
  async function runTickOnce(): Promise<void> {
    const at = now();
    // claimDue 内部会把 end_at 过期行转 completed，但这类行不在本轮认领返回里、也不经任何 turn 收口：
    // 每轮 tick 后全表扫一次即时回收已终态的一次性行（胜过等下次列表/初始化）；
    // 失败只 warn——下轮 tick 与初始化扫表都会重试。放在认领派发之后，避免刚转 completed 的行
    // 在派发环里被当成在途对象碰到。
    const claimed = await deps.automationRepo.claimDue(at);
    for (const automation of claimed) {
      await dispatchClaimedAutomation(automation, at);
    }
    const manualRuns = await deps.automationRepo.claimManualRuns(at);
    for (const manualRun of manualRuns) {
      dispatchClaimedManual(manualRun.automation, manualRun.run);
    }
    const offPeakClaimed = offPeak ? await offPeak.repo.claimDue(at) : [];
    if (offPeak) {
      for (const task of offPeakClaimed) {
        await dispatchClaimedOffPeakTask(offPeak, task, at);
      }
      await reportOffPeakActiveCount();
    }
    try {
      await deps.automationRepo.cleanupCompletedOneShot();
    } catch (error) {
      log("warn", `自动清理已完成的一次性定时任务失败: ${errorMessage(error)}`);
    }
  }

  async function tick(): Promise<void> {
    if (disposed || !ready || ticking) return;
    ticking = true;
    try {
      do {
        tickRequested = false;
        try {
          await runTickOnce();
        } catch (error) {
          log("error", `tick failed: ${errorMessage(error)}`);
        }
        // manual run 的唤醒可能与当前 tick 重叠；因 ticking=true 直接丢弃会让
        // 用户仍需等待下一轮轮询。记录 pending，并在本轮完成后立即补跑。
      } while (tickRequested && !disposed);
    } finally {
      ticking = false;
    }
  }

  function requestTick(): void {
    if (disposed) return;
    if (!ready || ticking) {
      tickRequested = true;
      return;
    }
    void tick();
  }

  async function start(): Promise<void> {
    if (ready || starting || disposed) return;
    starting = true;
    try {
      await deps.automationRepo.ensureReady();
      // 闲时任务中断恢复：本循环是 app 级单例、先于任何派发启动——此刻 DB 里的
      // running 必属上一个 app 实例残留，安全置回 queued（session 保留供 resume 续跑）。
      // 云机不装配 off-peak，这一段整体跳过。
      if (offPeak) {
        try {
          const recovered = await offPeak.repo.recoverInterrupted(now());
          if (recovered > 0) {
            log("info", `off-peak recovered ${recovered} interrupted task(s) back to queued`);
          }
        } catch (error) {
          log("error", `off-peak recoverInterrupted failed: ${errorMessage(error)}`);
        }
      }
      ready = true;
      log("info", "cron scheduler started");
      requestTick();
      pollTimer = setInterval(requestTick, AUTOMATION_SCHEDULER_POLL_INTERVAL_MS);
    } finally {
      starting = false;
    }
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    // 释放本实例仍在途的认领，避免下次启动等到租约（CLAIM_LEASE_MS）到期才回收。
    for (const [, context] of inFlight) {
      try {
        if (context.trigger === "manual") {
          await deps.automationRepo.releaseManualClaim(context.automationId, context.workspaceKey);
        } else {
          await deps.automationRepo.releaseClaim(context.automationId);
        }
      } catch {
        // 忽略：退出路径尽力而为。
      }
    }
    inFlight.clear();
    if (offPeak) {
      for (const offPeakTaskId of offPeakInFlight) {
        try {
          await offPeak.repo.releaseClaim(offPeakTaskId);
        } catch {
          // 忽略：退出路径尽力而为。
        }
      }
    }
    offPeakInFlight.clear();
  }

  return {
    start,
    runTick: runTickOnce,
    requestTick,
    async idle(): Promise<void> {
      while (pendingDispatches.size > 0) {
        await Promise.all(pendingDispatches);
      }
    },
    dispose,
  };
}
