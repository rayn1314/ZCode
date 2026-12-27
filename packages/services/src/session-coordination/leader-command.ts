import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  coordBridgeRunLeaderCommandInputSchema,
  type CoordBridgeRunLeaderCommandOutput,
  type CoordinationExecutionIsolationPort,
  type CoordinationIsolationRunResult,
  type CoordinationResourceAdmissionPort,
  type CoordinationResourceLeaseRef,
} from "@zcode/shared";
import { CoordinationError } from "#src/session-coordination/errors.js";
import {
  DEFAULT_WORK_ORDER_RESOURCE_POOL,
  parseInput,
} from "#src/session-coordination/execution-contracts.js";
import { resolveCwdInsideLeaderWorkspace } from "#src/session-coordination/leader-workspace.js";
import type { CoordinationRepo } from "#src/session-coordination/repo.js";
import type { CoordinationWorkOrderEngine } from "#src/session-coordination/work-order-engine.js";

const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;

export interface CoordinationLeaderCommandRunnerOptions {
  repo: CoordinationRepo;
  coordinationEnabled: () => boolean;
  engine: CoordinationWorkOrderEngine;
  executionIsolation?: CoordinationExecutionIsolationPort;
  resourceAdmission?: CoordinationResourceAdmissionPort;
  tempRoot?: string;
  heartbeatIntervalMs?: number;
  now?: () => number;
  logger?: { warn?(message: string, data?: unknown): void };
}

export interface CoordinationLeaderCommandRunner {
  run(
    callerSessionId: string,
    input: unknown,
    options: { callId: string; signal?: AbortSignal },
  ): Promise<CoordBridgeRunLeaderCommandOutput>;
}

export function createLeaderCommandRunner(
  options: CoordinationLeaderCommandRunnerOptions,
): CoordinationLeaderCommandRunner {
  const now = options.now ?? (() => Date.now());
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const tempRoot = options.tempRoot ?? os.tmpdir();
  const ownerToken = `leader-command:${process.pid}:${randomUUID()}`;
  const isolation = (): CoordinationExecutionIsolationPort | undefined =>
    options.executionIsolation ?? options.engine.executionIsolation;

  return {
    async run(callerSessionId, rawInput, runOptions) {
      if (!options.coordinationEnabled()) {
        throw new CoordinationError("disabled", "跨会话统筹总开关未启用");
      }
      const group = await options.repo.getGroupByLeader(callerSessionId);
      if (!group || !group.enabled || group.status !== "active") {
        throw new CoordinationError("forbidden", "调用会话不是启用组的当前组长");
      }
      if (group.mode === "advisory") {
        throw new CoordinationError("forbidden", "当前圆桌仅提供建议，不能执行命令");
      }
      if (group.pausedAt !== null) {
        throw new CoordinationError("conflict", "圆桌已暂停调度，不能执行命令");
      }
      const parsed = parseInput(coordBridgeRunLeaderCommandInputSchema, rawInput);
      const isolationPort = isolation();
      const admissionPort = options.resourceAdmission;
      if (!isolationPort || !admissionPort || !(await options.engine.isExecutionAvailable(group))) {
        throw new CoordinationError("unavailable", "当前环境未开启隔离执行，只能协调");
      }
      const workspace = await options.engine.ensureLeaderWorkspace(group);
      const cwd = await resolveCwdInsideLeaderWorkspace(
        workspace.leaderWorkspacePath,
        parsed.cwd ?? ".",
      );

      const safeCallId = runOptions.callId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
      const runTokenDir = safeCallId.length > 0 ? safeCallId : randomUUID();
      const runTempDir = path.join(tempRoot, "coordination", "leader-commands", runTokenDir);
      await mkdir(runTempDir, { recursive: true });

      const cleanupTempDir = async (): Promise<void> => {
        try {
          await rm(runTempDir, { recursive: true, force: true });
        } catch (error) {
          options.logger?.warn?.("统筹：清理组长命令临时目录失败", error);
        }
      };

      const acquired = await admissionPort
        .acquire({
          pool: DEFAULT_WORK_ORDER_RESOURCE_POOL,
          ownerToken,
          workOrderId: `leader-command:${runOptions.callId}`,
          groupId: group.groupId,
          timeoutMs: parsed.timeoutMs,
        })
        .catch((error) => {
          options.logger?.warn?.("统筹：申请组长命令资源失败", error);
          return { granted: false as const, reason: "rejected" as const, retryable: true };
        });
      if (!acquired.granted) {
        await cleanupTempDir();
        throw new CoordinationError("conflict", "设备资源池忙碌，请稍后重试");
      }
      const leaseRef: CoordinationResourceLeaseRef = {
        slot: acquired.slot,
        fencingToken: acquired.fencingToken,
      };
      const heartbeat = setInterval(() => {
        void admissionPort.heartbeat(leaseRef).catch((error) => {
          options.logger?.warn?.("统筹：组长命令续租心跳失败", error);
        });
      }, heartbeatIntervalMs);
      heartbeat.unref?.();

      const startedAt = now();
      let runResult: CoordinationIsolationRunResult;
      try {
        runResult = await isolationPort.run({
          argv: parsed.argv,
          cwd,
          allowedRoots: [workspace.leaderWorkspacePath, runTempDir],
          denyNetwork: true,
          timeoutMs: parsed.timeoutMs,
          ...(runOptions.signal ? { signal: runOptions.signal } : {}),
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
        clearInterval(heartbeat);
      }

      if (runResult.processTreeExited === true) {
        try {
          await admissionPort.release(leaseRef);
        } catch (error) {
          options.logger?.warn?.("统筹：释放组长命令资源租约失败", error);
        }
      }
      await cleanupTempDir();

      return {
        status: runResult.status,
        exitCode: runResult.exitCode,
        signal: runResult.signal ?? null,
        stdout: runResult.stdout,
        stderr: runResult.stderr,
        processTreeExited: runResult.processTreeExited,
        startedAt: runResult.startedAt,
        finishedAt: runResult.finishedAt,
      };
    },
  };
}
