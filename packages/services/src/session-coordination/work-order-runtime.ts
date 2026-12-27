import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  CoordinationExecutionIsolationPort,
  CoordinationIsolationReconcileResult,
  CoordinationIsolationRunResult,
  CoordinationResourceAdmissionPort,
  CoordinationResourceLeaseRef,
} from "@zcode/shared";
import { CoordinationError } from "#src/session-coordination/errors.js";
import {
  DEFAULT_WORK_ORDER_RESOURCE_POOL,
  isTerminalWorkOrderStatus,
} from "#src/session-coordination/execution-contracts.js";
import { resolveCoordinationPolicy } from "#src/session-coordination/policy.js";
import type {
  CoordinationGroupRow,
  CoordinationLeaderWorkspaceRow,
  CoordinationRepo,
  CoordinationWorkOrderRow,
  CoordinationWorkOrderRunRow,
} from "#src/session-coordination/repo.js";
import type { CoordinationWorkOrderEngine } from "#src/session-coordination/work-order-engine.js";
import type { CoordinationIntegrationEngine } from "#src/session-coordination/integration-engine.js";
import { summaryJson, writeWorkOrderStepLog } from "#src/session-coordination/work-order-logs.js";
import {
  classifyWorkOrderStepOutcomeWithIntegration,
  effectiveTimeoutMsForStep,
  parseWorkOrderStepArgv,
  resultParserForStep,
} from "#src/session-coordination/work-order-step-settlement.js";

const DEFAULT_LEASE_TTL_MS = 60_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const TICK_SETTLE_WAIT_MS = 30;

export interface CoordinationWorkOrderRuntimeOptions {
  repo: CoordinationRepo;
  engine: CoordinationWorkOrderEngine;
  executionIsolation?: CoordinationExecutionIsolationPort;
  resourceAdmission?: CoordinationResourceAdmissionPort;
  isLeaseHeld?: (groupId: string) => Promise<boolean>;
  leaseTtlMs?: number;
  heartbeatIntervalMs?: number;
  tempRoot?: string;
  integrationEngine?: CoordinationIntegrationEngine;
  now?: () => number;
  logger?: {
    debug?(message: string, data?: unknown): void;
    warn?(message: string, data?: unknown): void;
  };
}

interface PendingUnconfirmedRun {
  runResult: CoordinationIsolationRunResult;
  order: CoordinationWorkOrderRow;
  run: CoordinationWorkOrderRunRow;
  argv: string[];
  cwd: string;
  leaseRef: CoordinationResourceLeaseRef;
}

interface ActiveExecution {
  workOrderId: string;
  groupId: string;
  abort: AbortController;
  cancelRequested: boolean;
  unconfirmed: boolean;
  leaseRef?: CoordinationResourceLeaseRef;
  heartbeatTimer?: ReturnType<typeof setInterval>;
  promise?: Promise<void>;
  pendingRun?: PendingUnconfirmedRun;
  runToken?: string;
  tempDir?: string;
}

export interface CoordinationWorkOrderRuntime {
  tickGroup(group: CoordinationGroupRow, at: number): Promise<void>;
  dispose(): void;
}

function raceTickSettle(promise: Promise<void>, ms = TICK_SETTLE_WAIT_MS): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    promise.then(finish, finish);
  });
}

/**
 * 工单执行器：持组租约的 tick 按入队顺序推进，每步单独申请/释放资源租约；
 * 隔离执行端口保证整棵进程树结束后才结算步骤终态。
 */
export function createWorkOrderRuntime(
  options: CoordinationWorkOrderRuntimeOptions,
): CoordinationWorkOrderRuntime {
  const now = options.now ?? (() => Date.now());
  const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const ownerToken = `work-order-runtime:${process.pid}:${randomUUID()}`;
  const tempRoot = options.tempRoot ?? os.tmpdir();
  const active = new Map<string, ActiveExecution>();
  let disposed = false;

  const admission = (): CoordinationResourceAdmissionPort | undefined => options.resourceAdmission;
  const isolation = (): CoordinationExecutionIsolationPort | undefined =>
    options.executionIsolation ?? options.engine.executionIsolation;

  function stopHeartbeat(entry: ActiveExecution): void {
    if (entry.heartbeatTimer) {
      clearInterval(entry.heartbeatTimer);
      entry.heartbeatTimer = undefined;
    }
  }

  function startHeartbeat(entry: ActiveExecution, leaseRef: CoordinationResourceLeaseRef): void {
    stopHeartbeat(entry);
    const port = admission();
    if (!port) return;
    const timer = setInterval(() => {
      void port.heartbeat(leaseRef).catch((error) => {
        options.logger?.warn?.("统筹：工单步骤续租心跳失败", error);
      });
    }, heartbeatIntervalMs);
    timer.unref?.();
    entry.heartbeatTimer = timer;
  }

  async function cleanupEntryTempDir(entry: ActiveExecution): Promise<void> {
    if (!entry.tempDir) return;
    const dir = entry.tempDir;
    entry.tempDir = undefined;
    try {
      await rm(dir, { recursive: true, force: true });
    } catch (error) {
      options.logger?.warn?.("统筹：清理工单步骤临时目录失败", error);
    }
  }

  function cleanupEntry(entry: ActiveExecution): void {
    stopHeartbeat(entry);
    if (active.get(entry.workOrderId) === entry) active.delete(entry.workOrderId);
    options.engine.unregisterExecution(entry.workOrderId);
    void cleanupEntryTempDir(entry);
  }

  /**
   * 释放步骤租约（带 fencing）并按统一口径写日志与步骤/工单终态。
   * 返回是否应继续推进后续步骤（结算已应用且分类判定还有剩余步骤）。
   */
  async function completeStepFromResult(input: {
    entry: ActiveExecution;
    order: CoordinationWorkOrderRow;
    run: CoordinationWorkOrderRunRow;
    argv: string[];
    cwd: string;
    leaseRef: CoordinationResourceLeaseRef;
    runResult: CoordinationIsolationRunResult;
    cancelled: boolean;
    at: number;
  }): Promise<boolean> {
    const { entry, order, run, argv, cwd, leaseRef, runResult, cancelled, at } = input;
    try {
      await admission()?.release(leaseRef);
    } catch (error) {
      options.logger?.warn?.("统筹：释放工单资源租约失败", error);
    }
    if (entry.leaseRef === leaseRef) entry.leaseRef = undefined;
    const parser = resultParserForStep(order, run.stepIndex);
    const runs = await options.repo.listWorkOrderRuns(order.workOrderId);
    const hasRemainingSteps = runs.some(
      (item) => item.stepIndex > run.stepIndex && item.status !== "succeeded",
    );
    const outcome = await classifyWorkOrderStepOutcomeWithIntegration({
      integrationEngine: options.integrationEngine,
      order,
      runResult,
      parser,
      cancelled,
      kind: order.kind,
      hasRemainingSteps,
      at,
    });
    const log = await writeWorkOrderStepLog({
      row: order,
      run,
      argv,
      cwd,
      result: runResult,
      finalStatus: outcome.status,
      resultCode: outcome.resultCode,
      engineLogRoot: options.engine.workOrderLogRoot,
      logger: options.logger,
    });
    const result = await options.repo.completeWorkOrderStep({
      workOrderId: order.workOrderId,
      runId: run.runId,
      status: outcome.status,
      at,
      exitCode: runResult.exitCode,
      resultCode: outcome.resultCode,
      logPath: log.logPath,
      logBytes: log.logBytes,
      summaryJson: summaryJson(outcome.summary),
      // 结算必须带本步骤租约的 fencing token，租约被回收后的迟到结果由仓储层丢弃。
      fencingToken: leaseRef.fencingToken,
      ...(outcome.workOrder ? { workOrder: outcome.workOrder } : {}),
    });
    await cleanupEntryTempDir(entry);
    return result.applied && outcome.continueNext === true;
  }

  async function reconcileUnconfirmed(
    group: CoordinationGroupRow,
    entry: ActiveExecution,
    at: number,
  ): Promise<void> {
    if (!entry.unconfirmed) return;
    const port = isolation();
    const pending = entry.pendingRun;
    const runToken = entry.runToken ?? pending?.runResult.runToken;
    if (!port?.reconcile || !runToken || !pending) return;
    let verdict: CoordinationIsolationReconcileResult = "unknown";
    try {
      verdict = await port.reconcile({ runToken });
    } catch (error) {
      options.logger?.warn?.("统筹：复查隔离执行进程树失败", error);
      return;
    }
    if (verdict !== "exited") return;
    stopHeartbeat(entry);
    entry.unconfirmed = false;
    entry.pendingRun = undefined;
    entry.runToken = undefined;
    const cancelled = entry.cancelRequested || pending.runResult.status === "cancelled";
    let shouldContinue = false;
    try {
      shouldContinue = await completeStepFromResult({
        entry,
        order: pending.order,
        run: pending.run,
        argv: pending.argv,
        cwd: pending.cwd,
        leaseRef: pending.leaseRef,
        runResult: pending.runResult,
        cancelled,
        at,
      });
    } catch (error) {
      options.logger?.warn?.("统筹：复查确认退出后结算步骤失败", error);
      await options.repo.markWorkOrderNeedsReview({
        workOrderId: entry.workOrderId,
        at,
        waitingReason: "orphaned_run",
        summary: "复查确认进程树退出后结算失败，等待人工核实",
        lease: pending.leaseRef,
      });
      cleanupEntry(entry);
      return;
    }
    if (shouldContinue && !disposed && !entry.cancelRequested) {
      await raceTickSettle(runEntry(group, entry));
      return;
    }
    cleanupEntry(entry);
  }

  /** 全部步骤已成功（崩溃/重启恢复）时补写工单成功终态；不改步骤状态，也不做环境探测。 */
  async function finalizeWorkOrderSuccess(
    kind: string,
    lastRun: CoordinationWorkOrderRunRow,
    at: number,
  ): Promise<void> {
    await options.repo.setWorkOrderStatus({
      workOrderId: lastRun.workOrderId,
      status: "succeeded",
      waitingReason: null,
      resultCode: null,
      resultJson: JSON.stringify({
        evidenceKind: kind === "check" ? "check_passed" : "diagnostic",
      }),
      finishedAt: lastRun.finishedAt ?? at,
    });
  }

  async function markEnvironmentFailure(
    workOrderId: string,
    unfinishedRun: CoordinationWorkOrderRunRow | undefined,
    summary: string,
  ): Promise<void> {
    if (!unfinishedRun) {
      await options.repo.markWorkOrderNeedsReview({
        workOrderId,
        at: now(),
        waitingReason: "isolation_unavailable",
        resultCode: "isolation_unavailable",
        summary,
      });
      return;
    }
    // 修复原因：环境失败只收口第一个非 succeeded 步骤，已成功的步骤必须保持 succeeded，
    // 不能因为重启/环境探测失败把之前的成功步骤覆盖成 isolation_unavailable。
    await options.repo.completeWorkOrderStep({
      workOrderId,
      runId: unfinishedRun.runId,
      status: "needs_review",
      at: now(),
      exitCode: null,
      resultCode: "isolation_unavailable",
      logPath: null,
      logBytes: null,
      summaryJson: summaryJson(summary),
      workOrder: {
        status: "needs_review",
        waitingReason: "isolation_unavailable",
        resultJson: JSON.stringify({ resultCode: "isolation_unavailable" }),
        finishedAt: now(),
      },
    });
  }

  async function abortEntry(entry: ActiveExecution): Promise<void> {
    entry.cancelRequested = true;
    entry.abort.abort();
    if (!entry.unconfirmed) return;
    // 先复查一次进程树：明确已退出则按取消正常收口并释放租约，否则维持原语义等待 TTL。
    const port = isolation();
    const pending = entry.pendingRun;
    const runToken = entry.runToken ?? pending?.runResult.runToken;
    if (port?.reconcile && runToken && pending) {
      let verdict: CoordinationIsolationReconcileResult = "unknown";
      try {
        verdict = await port.reconcile({ runToken });
      } catch (error) {
        options.logger?.warn?.("统筹：取消前复查隔离执行进程树失败", error);
      }
      if (verdict === "exited") {
        stopHeartbeat(entry);
        entry.unconfirmed = false;
        entry.pendingRun = undefined;
        entry.runToken = undefined;
        try {
          await completeStepFromResult({
            entry,
            order: pending.order,
            run: pending.run,
            argv: pending.argv,
            cwd: pending.cwd,
            leaseRef: pending.leaseRef,
            runResult: pending.runResult,
            cancelled: true,
            at: now(),
          });
        } catch (error) {
          options.logger?.warn?.("统筹：取消时复查确认退出后结算失败", error);
        }
        cleanupEntry(entry);
        return;
      }
    }
    // port 曾返回 processTreeExited=false 且无法确认退出：不释放租约，转 needs_review 并停止续租等待回收。
    stopHeartbeat(entry);
    await options.repo.markWorkOrderNeedsReview({
      workOrderId: entry.workOrderId,
      at: now(),
      waitingReason: "process_tree_not_exited",
      summary: "取消时无法确认进程树已结束，保持租约等待过期回收",
      // 带本步骤租约 fencing 收口：若租约已被回收或步骤已推进，不误标新步骤。
      ...(entry.leaseRef ? { lease: entry.leaseRef } : {}),
    });
    cleanupEntry(entry);
  }

  async function executeWorkOrder(
    group: CoordinationGroupRow,
    workOrderId: string,
    entry: ActiveExecution,
  ): Promise<void> {
    const row = await options.repo.getWorkOrder(workOrderId);
    if (!row || isTerminalWorkOrderStatus(row.status)) return;
    const runsBefore = [...(await options.repo.listWorkOrderRuns(workOrderId))].sort(
      (left, right) => left.stepIndex - right.stepIndex,
    );
    // 修复原因：全部步骤已成功（崩溃后尚未补写工单终态）时直接补写成功终态，不做环境探测，
    // 否则环境不可用会把已 succeeded 的步骤覆盖成 isolation_unavailable。
    if (runsBefore.length > 0 && runsBefore.every((run) => run.status === "succeeded")) {
      await finalizeWorkOrderSuccess(row.kind, runsBefore[runsBefore.length - 1]!, now());
      return;
    }
    // 第一个非 succeeded 步骤：环境失败时只收口它，已成功的前序步骤保持不变。
    const firstUnfinishedRun = runsBefore.find((run) => run.status !== "succeeded");
    const isolationPort = isolation();
    const admissionPort = admission();
    if (!isolationPort || !admissionPort) {
      await markEnvironmentFailure(workOrderId, firstUnfinishedRun, "执行隔离或资源准入端口未配置");
      return;
    }
    const probe = await options.engine.probeExecution();
    if (!probe.available) {
      await markEnvironmentFailure(workOrderId, firstUnfinishedRun, "隔离执行探针不可用");
      return;
    }
    let workspace: CoordinationLeaderWorkspaceRow;
    try {
      workspace = await options.engine.ensureLeaderWorkspace(group);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      await markEnvironmentFailure(workOrderId, firstUnfinishedRun, `受管副本不可用：${reason}`);
      return;
    }

    for (;;) {
      if (disposed) return;
      const currentRow = await options.repo.getWorkOrder(workOrderId);
      if (!currentRow || isTerminalWorkOrderStatus(currentRow.status)) return;
      const runs = [...(await options.repo.listWorkOrderRuns(workOrderId))].sort(
        (left, right) => left.stepIndex - right.stepIndex,
      );
      if (runs.length === 0) {
        await options.repo.markWorkOrderNeedsReview({
          workOrderId,
          at: now(),
          waitingReason: "orphaned_run",
          summary: "工单没有任何步骤记录，等待人工核实",
        });
        return;
      }
      const currentRun = runs.find((run) => run.status !== "succeeded");
      if (entry.cancelRequested) {
        // 步骤间隙收到取消：没有在跑的子进程，直接把当前步骤与工单收口为 cancelled。
        if (currentRun) {
          await options.repo.completeWorkOrderStep({
            workOrderId,
            runId: currentRun.runId,
            status: "cancelled",
            at: now(),
            exitCode: null,
            resultCode: "cancelled",
            logPath: null,
            logBytes: null,
            summaryJson: summaryJson("已取消"),
            workOrder: {
              status: "cancelled",
              waitingReason: null,
              resultJson: JSON.stringify({ resultCode: "cancelled" }),
              finishedAt: now(),
            },
          });
        } else {
          await options.repo.setWorkOrderStatus({
            workOrderId,
            status: "cancelled",
            waitingReason: null,
            resultCode: "cancelled",
            finishedAt: now(),
          });
        }
        return;
      }
      if (!currentRun) {
        // 全部步骤已成功（如崩溃后恢复）：补写成功终态与证据类型，不改写步骤状态。
        await finalizeWorkOrderSuccess(currentRow.kind, runs[runs.length - 1]!, now());
        return;
      }
      if (
        currentRun.status === "failed" ||
        currentRun.status === "needs_review" ||
        currentRun.status === "cancelled"
      ) {
        return;
      }
      const freshGroup = (await options.repo.getGroup(group.groupId)) ?? group;
      if (!freshGroup.enabled || freshGroup.status !== "active" || freshGroup.mode === "advisory") {
        await options.repo.markWorkOrderNeedsReview({
          workOrderId,
          at: now(),
          waitingReason: "revoked",
          summary: "圆桌状态已变更，工单停止推进",
        });
        return;
      }
      if (freshGroup.pausedAt !== null) {
        // 暂停只停止推进下一步与启动新工单，当前已执行步骤可收尾。
        return;
      }

      const timeoutMs = effectiveTimeoutMsForStep(currentRow, currentRun.stepIndex, freshGroup);
      const policy = resolveCoordinationPolicy(JSON.stringify(freshGroup.policy));
      if (currentRun.stepIndex >= policy.maxWorkOrderSteps) {
        await options.repo.completeWorkOrderStep({
          workOrderId,
          runId: currentRun.runId,
          status: "failed",
          at: now(),
          exitCode: null,
          resultCode: "spawn_failed",
          logPath: null,
          logBytes: null,
          summaryJson: summaryJson("步骤数超过当前策略上限"),
          workOrder: {
            status: "failed",
            waitingReason: null,
            resultJson: JSON.stringify({ resultCode: "spawn_failed" }),
            finishedAt: now(),
          },
        });
        return;
      }

      let acquired;
      try {
        acquired = await admissionPort.acquire({
          pool: currentRow.resourcePool || DEFAULT_WORK_ORDER_RESOURCE_POOL,
          ownerToken,
          workOrderId,
          groupId: group.groupId,
          timeoutMs,
        });
      } catch (error) {
        options.logger?.warn?.("统筹：申请工单资源失败", error);
        acquired = { granted: false as const, reason: "rejected" as const, retryable: true };
      }
      if (!acquired.granted) {
        const resultCode =
          acquired.reason === "budget_exhausted" ? "budget_exhausted" : "resource_rejected";
        if (acquired.reason === "budget_exhausted" || acquired.retryable) {
          // 预算不足不写步骤失败，下一次 tick 重新准入。
          await options.repo.setWorkOrderStatus({
            workOrderId,
            status: "waiting_resource",
            waitingReason: resultCode,
            resultCode,
          });
        } else {
          await options.repo.completeWorkOrderStep({
            workOrderId,
            runId: currentRun.runId,
            status: "needs_review",
            at: now(),
            exitCode: null,
            resultCode: "resource_rejected",
            logPath: null,
            logBytes: null,
            summaryJson: summaryJson("资源准入被拒绝且不可重试"),
            workOrder: {
              status: "needs_review",
              waitingReason: "resource_rejected",
              resultJson: JSON.stringify({ resultCode: "resource_rejected" }),
              finishedAt: now(),
            },
          });
        }
        return;
      }
      const leaseRef: CoordinationResourceLeaseRef = {
        slot: acquired.slot,
        fencingToken: acquired.fencingToken,
      };
      entry.leaseRef = leaseRef;
      const startedAt = now();
      let started: CoordinationWorkOrderRow | null;
      try {
        started = await options.repo.startWorkOrderStep({
          workOrderId,
          runId: currentRun.runId,
          lease: leaseRef,
          at: startedAt,
        });
      } catch (error) {
        await admissionPort.release(leaseRef).catch(() => undefined);
        entry.leaseRef = undefined;
        throw error;
      }
      if (!started) {
        await admissionPort.release(leaseRef).catch(() => undefined);
        entry.leaseRef = undefined;
        return;
      }
      startHeartbeat(entry, leaseRef);

      const argv = parseWorkOrderStepArgv(currentRun);
      const cwd = currentRun.cwd ?? workspace.leaderWorkspacePath;
      const runTempDir = path.join(
        tempRoot,
        "coordination",
        "work-orders",
        workOrderId,
        `${currentRun.stepIndex}-${randomUUID().slice(0, 8)}`,
      );
      try {
        await mkdir(runTempDir, { recursive: true });
        entry.tempDir = runTempDir;
      } catch (error) {
        options.logger?.warn?.("统筹：创建工单步骤临时目录失败", error);
      }
      let runResult: CoordinationIsolationRunResult;
      try {
        if (argv.length === 0) {
          throw new CoordinationError("conflict", "步骤 argv 缺失");
        }
        runResult = await isolationPort.run({
          argv,
          cwd,
          allowedRoots: [workspace.leaderWorkspacePath, runTempDir],
          denyNetwork: true,
          timeoutMs,
          signal: entry.abort.signal,
        });
      } catch (error) {
        runResult = {
          status: "spawn_failed",
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: error instanceof Error ? error.message : String(error),
          processTreeExited: true,
          startedAt,
          finishedAt: now(),
        };
      } finally {
        stopHeartbeat(entry);
      }

      if (runResult.processTreeExited !== true) {
        // 进程树未确认结束：保持租约与步骤 running，下一次 tick 续心跳并尝试 reconcile 复查。
        entry.unconfirmed = true;
        entry.pendingRun = { runResult, order: currentRow, run: currentRun, argv, cwd, leaseRef };
        const runToken = runResult.runToken;
        if (runToken) {
          entry.runToken = runToken;
          try {
            await options.repo.setWorkOrderRunToken({
              workOrderId,
              runId: currentRun.runId,
              runToken,
            });
          } catch (error) {
            options.logger?.warn?.("统筹：落库工单步骤 runToken 失败", error);
          }
        }
        return;
      }

      const cancelled = entry.cancelRequested || runResult.status === "cancelled";
      const shouldContinue = await completeStepFromResult({
        entry,
        order: currentRow,
        run: currentRun,
        argv,
        cwd,
        leaseRef,
        runResult,
        cancelled,
        at: now(),
      });
      // 结算已被租约回收/终态/fencing 失配丢弃或步骤已收口时不继续推进。
      if (shouldContinue) continue;
      return;
    }
  }

  function runEntry(group: CoordinationGroupRow, entry: ActiveExecution): Promise<void> {
    const promise = executeWorkOrder(group, entry.workOrderId, entry)
      .catch((error) => {
        options.logger?.warn?.("统筹：工单执行异常", {
          workOrderId: entry.workOrderId,
          error,
        });
        return options.repo
          .markWorkOrderNeedsReview({
            workOrderId: entry.workOrderId,
            at: now(),
            waitingReason: "orphaned_run",
            summary: "工单执行异常中断，等待人工核实",
            ...(entry.leaseRef ? { lease: entry.leaseRef } : {}),
          })
          .then(() => undefined);
      })
      .finally(() => {
        if (entry.unconfirmed) {
          // 保持 active 以便后续 tick 续心跳并响应取消。
          return;
        }
        cleanupEntry(entry);
      });
    entry.promise = promise;
    return promise;
  }

  function startWorkOrder(
    group: CoordinationGroupRow,
    row: CoordinationWorkOrderRow,
  ): ActiveExecution {
    const entry: ActiveExecution = {
      workOrderId: row.workOrderId,
      groupId: group.groupId,
      abort: new AbortController(),
      cancelRequested: false,
      unconfirmed: false,
    };
    active.set(row.workOrderId, entry);
    options.engine.registerExecution(row.workOrderId, () => {
      void abortEntry(entry).catch((error) => {
        options.logger?.warn?.("统筹：取消工单执行失败", error);
      });
    });
    void runEntry(group, entry);
    return entry;
  }

  return {
    async tickGroup(group: CoordinationGroupRow, at: number): Promise<void> {
      if (disposed) return;
      if (options.isLeaseHeld && !(await options.isLeaseHeld(group.groupId))) return;
      const current = (await options.repo.getGroup(group.groupId)) ?? group;
      if (!current.enabled || current.status !== "active" || current.mode === "advisory") {
        return;
      }
      const admissionPort = admission();
      const isolationPort = isolation();
      if (!admissionPort || !isolationPort) return;

      // 先复查未确认条目：明确退出即结算并释放租约（取消请求按 cancelled 收口），再做心跳与租约回收。
      for (const entry of Array.from(active.values())) {
        if (entry.groupId !== current.groupId) continue;
        if (!entry.unconfirmed) continue;
        await reconcileUnconfirmed(current, entry, at);
      }

      // 续心跳：覆盖仍在执行或等待进程树确认的租约。
      for (const entry of active.values()) {
        if (entry.groupId !== current.groupId) continue;
        if (!entry.leaseRef) continue;
        try {
          await admissionPort.heartbeat(entry.leaseRef);
        } catch (error) {
          options.logger?.warn?.("统筹：tick 续租心跳失败", error);
        }
      }

      await options.repo.reclaimExpiredResourceLeases({
        now: at,
        ttlMs: leaseTtlMs,
        groupId: current.groupId,
      });

      // 重启恢复：无活跃执行器但仍有 running 步骤的工单标 needs_review（不自动重跑）。
      const executable = await options.repo.listWorkOrdersForExecution(current.groupId);
      for (const row of executable) {
        if (row.status !== "running" || active.has(row.workOrderId)) continue;
        const runs = await options.repo.listWorkOrderRuns(row.workOrderId);
        if (runs.length === 0 || runs.some((run) => run.status === "running")) {
          await options.repo.markWorkOrderNeedsReview({
            workOrderId: row.workOrderId,
            at,
            waitingReason: "orphaned_run",
            summary: "执行器中断，running 步骤无终态，等待人工核实",
          });
        }
      }

      if (current.pausedAt !== null) return;

      const candidates = await options.repo.listWorkOrdersForExecution(current.groupId);
      for (const row of candidates) {
        if (disposed) break;
        if (active.has(row.workOrderId)) continue;
        if (isTerminalWorkOrderStatus(row.status)) continue;
        const runs = await options.repo.listWorkOrderRuns(row.workOrderId);
        if (row.status === "running" && runs.some((run) => run.status === "running")) {
          continue;
        }
        const entry = startWorkOrder(current, row);
        if (entry.promise) {
          await raceTickSettle(entry.promise);
        }
      }
    },

    dispose(): void {
      disposed = true;
      for (const entry of active.values()) {
        stopHeartbeat(entry);
        entry.abort.abort();
        options.engine.unregisterExecution(entry.workOrderId);
        void cleanupEntryTempDir(entry);
      }
      active.clear();
    },
  };
}
