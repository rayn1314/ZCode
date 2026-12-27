import { randomUUID } from "node:crypto";
import os from "node:os";
import type {
  CoordinationExecutionIsolationPort,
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
import { summaryJson, writeWorkOrderStepLog } from "#src/session-coordination/work-order-logs.js";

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
  now?: () => number;
  logger?: {
    debug?(message: string, data?: unknown): void;
    warn?(message: string, data?: unknown): void;
  };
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

function parseParams(row: CoordinationWorkOrderRow): Record<string, unknown> {
  try {
    const parsed = JSON.parse(row.paramsJson) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function effectiveTimeoutMsForStep(
  row: CoordinationWorkOrderRow,
  stepIndex: number,
  group: CoordinationGroupRow,
): number {
  const policy = resolveCoordinationPolicy(JSON.stringify(group.policy));
  const params = parseParams(row);
  if (row.kind === "check") {
    const steps = Array.isArray(params.steps) ? params.steps : [];
    const step = steps[stepIndex] as Record<string, unknown> | undefined;
    const configured =
      typeof step?.timeoutMs === "number" && Number.isFinite(step.timeoutMs)
        ? step.timeoutMs
        : policy.workOrderStepTimeoutMs;
    return Math.max(1, Math.min(configured, policy.workOrderStepTimeoutMs));
  }
  const requested =
    typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs)
      ? params.timeoutMs
      : policy.workOrderStepTimeoutMs;
  return Math.max(1, Math.min(requested, policy.workOrderStepTimeoutMs));
}

function resultParserForStep(row: CoordinationWorkOrderRow, stepIndex: number): string {
  if (row.kind !== "check") return "exit_code";
  const params = parseParams(row);
  const steps = Array.isArray(params.steps) ? params.steps : [];
  const step = steps[stepIndex] as Record<string, unknown> | undefined;
  return typeof step?.resultParser === "string" && step.resultParser.length > 0
    ? step.resultParser
    : "exit_code";
}

function parseArgv(run: CoordinationWorkOrderRunRow): string[] {
  try {
    const parsed = JSON.parse(run.argvJson) as unknown;
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
      return parsed as string[];
    }
  } catch {
    // 非法 argv_json 交给执行阶段按 spawn_failed 处理。
  }
  return [];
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

  function cleanupEntry(entry: ActiveExecution): void {
    stopHeartbeat(entry);
    if (active.get(entry.workOrderId) === entry) active.delete(entry.workOrderId);
    options.engine.unregisterExecution(entry.workOrderId);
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
    // port 曾返回 processTreeExited=false：不释放租约，转 needs_review 并停止续租等待回收。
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

      const argv = parseArgv(currentRun);
      const cwd = currentRun.cwd ?? workspace.leaderWorkspacePath;
      let runResult: CoordinationIsolationRunResult;
      try {
        if (argv.length === 0) {
          throw new CoordinationError("conflict", "步骤 argv 缺失");
        }
        runResult = await isolationPort.run({
          argv,
          cwd,
          allowedRoots: [workspace.leaderWorkspacePath, tempRoot],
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
        // 进程树未确认结束：保持租约与步骤 running，下一次 tick 续心跳等待。
        entry.unconfirmed = true;
        return;
      }

      // 释放租约（带 fencing 条件）后再写步骤终态与日志。
      try {
        await admissionPort.release(leaseRef);
      } catch (error) {
        options.logger?.warn?.("统筹：释放工单资源租约失败", error);
      }
      entry.leaseRef = undefined;
      const at = now();
      const parser = resultParserForStep(currentRow, currentRun.stepIndex);
      const cancelled = entry.cancelRequested || runResult.status === "cancelled";

      const finishStep = async (input: {
        status: string;
        resultCode: string | null;
        summary: string;
        workOrder?: {
          status: string;
          waitingReason: string | null;
          resultJson: string | null;
          finishedAt: number | null;
        };
      }): Promise<boolean> => {
        const log = await writeWorkOrderStepLog({
          row: currentRow,
          run: currentRun,
          argv,
          cwd,
          result: runResult,
          finalStatus: input.status,
          resultCode: input.resultCode,
          engineLogRoot: options.engine.workOrderLogRoot,
          logger: options.logger,
        });
        const result = await options.repo.completeWorkOrderStep({
          workOrderId,
          runId: currentRun.runId,
          status: input.status,
          at,
          exitCode: runResult.exitCode,
          resultCode: input.resultCode,
          logPath: log.logPath,
          logBytes: log.logBytes,
          summaryJson: summaryJson(input.summary),
          // 结算必须带本步骤租约的 fencing token，租约被回收后的迟到结果由仓储层丢弃。
          fencingToken: leaseRef.fencingToken,
          ...(input.workOrder ? { workOrder: input.workOrder } : {}),
        });
        return result.applied;
      };

      if (cancelled) {
        await finishStep({
          status: "cancelled",
          resultCode: "cancelled",
          summary: "步骤已取消",
          workOrder: {
            status: "cancelled",
            waitingReason: null,
            resultJson: JSON.stringify({ resultCode: "cancelled" }),
            finishedAt: at,
          },
        });
        return;
      }
      if (runResult.status === "timed_out") {
        await finishStep({
          status: "needs_review",
          resultCode: "timed_out",
          summary: "步骤超时，不再自动重试",
          workOrder: {
            status: "needs_review",
            waitingReason: "timed_out",
            resultJson: JSON.stringify({ resultCode: "timed_out" }),
            finishedAt: at,
          },
        });
        return;
      }
      if (runResult.status === "spawn_failed") {
        await finishStep({
          status: "failed",
          resultCode: "spawn_failed",
          summary: "执行进程启动失败",
          workOrder: {
            status: "failed",
            waitingReason: null,
            resultJson: JSON.stringify({ resultCode: "spawn_failed" }),
            finishedAt: at,
          },
        });
        return;
      }
      if (parser !== "exit_code") {
        await finishStep({
          status: "needs_review",
          resultCode: "parser_unsupported",
          summary: `结果解析器未实现：${parser}`,
          workOrder: {
            status: "needs_review",
            waitingReason: "parser_unsupported",
            resultJson: JSON.stringify({ resultCode: "parser_unsupported" }),
            finishedAt: at,
          },
        });
        return;
      }

      if (runResult.exitCode === 0) {
        const remaining = runs.filter(
          (run) => run.stepIndex > currentRun.stepIndex && run.status !== "succeeded",
        );
        if (remaining.length === 0) {
          await finishStep({
            status: "succeeded",
            resultCode: null,
            summary: "退出码 0",
            workOrder: {
              status: "succeeded",
              waitingReason: null,
              resultJson: JSON.stringify({
                evidenceKind: currentRow.kind === "check" ? "check_passed" : "diagnostic",
              }),
              finishedAt: at,
            },
          });
          return;
        }
        const applied = await finishStep({
          status: "succeeded",
          resultCode: null,
          summary: "退出码 0",
        });
        // 结算已被租约回收/终态/fencing 失配丢弃时不得继续推进下一步，否则会用旧执行器结果驱动新状态。
        if (!applied) return;
        continue;
      }

      if (runResult.exitCode === 78) {
        const rejectedExplicitly =
          runResult.stdout.includes("resource_rejected") ||
          runResult.stderr.includes("resource_rejected");
        if (rejectedExplicitly) {
          await finishStep({
            status: "waiting_resource",
            resultCode: "resource_rejected",
            summary: "退出码 78：明确资源拒绝，等待下一次 tick 重新准入",
            workOrder: {
              status: "waiting_resource",
              waitingReason: "resource_rejected",
              resultJson: JSON.stringify({ resultCode: "resource_rejected" }),
              finishedAt: null,
            },
          });
          return;
        }
        await finishStep({
          status: "needs_review",
          resultCode: "exit_78_unknown",
          summary: "退出码 78 但无明确拒绝原因，不重试",
          workOrder: {
            status: "needs_review",
            waitingReason: "exit_78_unknown",
            resultJson: JSON.stringify({ resultCode: "exit_78_unknown" }),
            finishedAt: at,
          },
        });
        return;
      }

      const workOrderResultCode = currentRow.kind === "check" ? "check_failed" : "exit_nonzero";
      await finishStep({
        status: "failed",
        resultCode: "exit_nonzero",
        summary: `退出码 ${runResult.exitCode === null ? "null" : String(runResult.exitCode)}`,
        workOrder: {
          status: "failed",
          waitingReason: null,
          resultJson: JSON.stringify({ resultCode: workOrderResultCode }),
          finishedAt: at,
        },
      });
      return;
    }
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
    entry.promise = executeWorkOrder(group, row.workOrderId, entry)
      .catch((error) => {
        options.logger?.warn?.("统筹：工单执行异常", {
          workOrderId: row.workOrderId,
          error,
        });
        return options.repo
          .markWorkOrderNeedsReview({
            workOrderId: row.workOrderId,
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
      }
      active.clear();
    },
  };
}
