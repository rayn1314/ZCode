import { randomUUID } from "node:crypto";
import {
  coordGetWorkOrderInputSchema,
  coordRequestWorkOrderInputSchema,
  type CoordGetWorkOrderOutput,
  type CoordRequestWorkOrderInput,
  type CoordRequestWorkOrderOutput,
  type CoordinationExecutionIsolationPort,
  type CoordinationExecutionStatus,
  type CoordinationIsolationProbe,
  type CoordinationWorkOrderKind,
  type CoordinationWorkOrderPublic,
  type CoordinationWorkOrderStatus,
  type CoordinationWorkOrderStepPublic,
  type CoordinationWorkOrderStepStatus,
} from "@zcode/shared";
import { computeCoordinationCapabilities } from "#src/session-coordination/capabilities.js";
import {
  approveCheckConfigForGroup,
  getCheckConfigStatusForGroup,
  parseCheckConfigJson,
} from "#src/session-coordination/check-config.js";
import { CoordinationError } from "#src/session-coordination/errors.js";
import {
  DEFAULT_WORK_ORDER_RESOURCE_POOL,
  isTerminalWorkOrderStatus,
  parseInput,
  type CoordinationCheckConfigStatus,
  type CoordinationWorkOrderCommandParams,
  type CoordinationWorkOrderCheckParams,
  type CoordinationWorkOrderCheckStepParams,
} from "#src/session-coordination/execution-contracts.js";
import {
  createLeaderWorkspaceManager,
  resolveCwdInsideLeaderWorkspace,
  type CoordinationLeaderWorkspaceManager,
} from "#src/session-coordination/leader-workspace.js";
import {
  resolveCoordinationPolicy,
  type CoordinationPolicy,
} from "#src/session-coordination/policy.js";
import type {
  CoordinationGroupRow,
  CoordinationLeaderWorkspaceRow,
  CoordinationRepo,
  CoordinationWorkOrderRow,
  CoordinationWorkOrderRunRow,
} from "#src/session-coordination/repo.js";

const DEFAULT_PROBE_CACHE_MS = 30_000;

export interface CoordinationWorkOrderEngineOptions {
  repo: CoordinationRepo;
  coordinationEnabled: () => boolean;
  executionIsolation?: CoordinationExecutionIsolationPort;
  leaderWorkspaceRoot?: string;
  workOrderLogRoot?: string;
  probeCacheMs?: number;
  now?: () => number;
  logger?: {
    debug?(message: string, data?: unknown): void;
    warn?(message: string, data?: unknown): void;
  };
}

interface WorkOrderResultMeta {
  resultCode?: string;
  evidenceKind?: "diagnostic" | "check_passed";
  summary?: string;
}

export function parseWorkOrderResultMeta(raw: string | null): WorkOrderResultMeta {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    return {
      ...(typeof parsed.resultCode === "string" ? { resultCode: parsed.resultCode } : {}),
      ...(parsed.evidenceKind === "diagnostic" || parsed.evidenceKind === "check_passed"
        ? { evidenceKind: parsed.evidenceKind }
        : {}),
      ...(typeof parsed.summary === "string" ? { summary: parsed.summary } : {}),
    };
  } catch {
    return {};
  }
}

export function parseWorkOrderStepSummary(raw: string | null): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "string") return parsed;
    if (parsed && typeof parsed === "object") {
      const summary = (parsed as Record<string, unknown>).summary;
      if (typeof summary === "string") return summary;
    }
  } catch {
    return raw;
  }
  return undefined;
}

/** 工单公开投影：只给摘要与日志引用，不返回 stdout/stderr 原文。 */
export function toPublicWorkOrder(
  row: CoordinationWorkOrderRow,
  runs: CoordinationWorkOrderRunRow[],
): CoordinationWorkOrderPublic {
  const meta = parseWorkOrderResultMeta(row.resultJson);
  const steps: CoordinationWorkOrderStepPublic[] = [...runs]
    .sort((left, right) => left.stepIndex - right.stepIndex)
    .map((run) => {
      const summary = parseWorkOrderStepSummary(run.summaryJson);
      return {
        runId: run.runId,
        stepIndex: run.stepIndex,
        label: run.label,
        status: run.status as CoordinationWorkOrderStepStatus,
        ...(run.exitCode !== null ? { exitCode: run.exitCode } : {}),
        ...(run.resultCode ? { resultCode: run.resultCode } : {}),
        ...(run.logPath ? { logPath: run.logPath } : {}),
        ...(run.startedAt !== null ? { startedAt: run.startedAt } : {}),
        ...(run.finishedAt !== null ? { finishedAt: run.finishedAt } : {}),
        ...(summary ? { summary } : {}),
      };
    });
  return {
    workOrderId: row.workOrderId,
    groupId: row.groupId,
    kind: row.kind as CoordinationWorkOrderKind,
    title: row.title,
    status: row.status as CoordinationWorkOrderStatus,
    recipeId: row.recipeId,
    ...(row.requestedBySessionId ? { requestedBySessionId: row.requestedBySessionId } : {}),
    resourcePool: row.resourcePool || DEFAULT_WORK_ORDER_RESOURCE_POOL,
    ...(row.waitingReason ? { waitingReason: row.waitingReason } : {}),
    attemptCount: row.attemptCount,
    ...(meta.resultCode ? { resultCode: meta.resultCode } : {}),
    ...(meta.evidenceKind ? { evidenceKind: meta.evidenceKind } : {}),
    createdAt: row.createdAt,
    ...(row.startedAt !== null ? { startedAt: row.startedAt } : {}),
    ...(row.finishedAt !== null ? { finishedAt: row.finishedAt } : {}),
    steps,
  };
}

function toRequestOutput(
  row: CoordinationWorkOrderRow,
  runs: CoordinationWorkOrderRunRow[],
): CoordRequestWorkOrderOutput {
  const meta = parseWorkOrderResultMeta(row.resultJson);
  return {
    workOrderId: row.workOrderId,
    status: row.status as CoordinationWorkOrderStatus,
    kind: row.kind as CoordinationWorkOrderKind,
    steps: [...runs]
      .sort((left, right) => left.stepIndex - right.stepIndex)
      .map((run) => ({
        index: run.stepIndex,
        label: run.label,
        status: run.status as CoordinationWorkOrderStepStatus,
      })),
    ...(row.waitingReason ? { waitingReason: row.waitingReason } : {}),
    ...(meta.resultCode ? { resultCode: meta.resultCode } : {}),
  };
}

function stableComparable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((item) => stableComparable(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableComparable(record[key])}`).join(",")}}`;
}

function incomingSemanticPayload(input: CoordRequestWorkOrderInput): Record<string, unknown> {
  if (input.kind === "command") {
    return {
      argv: input.argv ?? null,
      cwd: input.cwd ?? ".",
      timeoutMs: input.timeoutMs ?? null,
    };
  }
  return {
    checkId: input.checkId ?? null,
    timeoutMs: input.timeoutMs ?? null,
  };
}

function storedSemanticPayload(row: CoordinationWorkOrderRow): Record<string, unknown> {
  let params: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.paramsJson) as unknown;
    if (parsed && typeof parsed === "object") params = parsed as Record<string, unknown>;
  } catch {
    // 损坏载荷按空对象比较，交给后续校验拒绝。
  }
  if (row.kind === "command") {
    return {
      argv: params.argv ?? null,
      cwd: params.cwd ?? ".",
      timeoutMs: params.timeoutMs ?? null,
    };
  }
  return {
    checkId: params.checkId ?? null,
    timeoutMs: params.timeoutMs ?? null,
  };
}

/**
 * C 阶段工单引擎：工单入队校验、受管副本按需创建、门禁状态与人类取消入口。
 * 实际执行与资源排队由 work-order-runtime.ts 在持组租约的 tick 中推进。
 */
export class CoordinationWorkOrderEngine {
  private readonly now: () => number;
  private readonly workspaceManager: CoordinationLeaderWorkspaceManager;
  private readonly probeCacheMs: number;
  private probeCache: { at: number; probe: CoordinationIsolationProbe } | null = null;
  private readonly abortHandlers = new Map<string, () => void>();

  constructor(private readonly options: CoordinationWorkOrderEngineOptions) {
    this.now = options.now ?? (() => Date.now());
    this.probeCacheMs = options.probeCacheMs ?? DEFAULT_PROBE_CACHE_MS;
    this.workspaceManager = createLeaderWorkspaceManager({
      repo: options.repo,
      ...(options.leaderWorkspaceRoot ? { leaderWorkspaceRoot: options.leaderWorkspaceRoot } : {}),
      ...(options.logger ? { logger: options.logger } : {}),
      now: this.now,
    });
  }

  private get repo(): CoordinationRepo {
    return this.options.repo;
  }

  get workOrderLogRoot(): string | undefined {
    return this.options.workOrderLogRoot;
  }

  get executionIsolation(): CoordinationExecutionIsolationPort | undefined {
    return this.options.executionIsolation;
  }

  // ── 执行能力探测 ──

  invalidateProbeCache(): void {
    this.probeCache = null;
  }

  async probeExecution(force = false): Promise<CoordinationIsolationProbe> {
    if (!force && this.probeCache && this.now() - this.probeCache.at < this.probeCacheMs) {
      return this.probeCache.probe;
    }
    const port = this.options.executionIsolation;
    let probe: CoordinationIsolationProbe;
    if (!port) {
      probe = { available: false, reason: "no_isolation_port" };
    } else {
      try {
        probe = await port.probe();
      } catch (error) {
        this.options.logger?.warn?.("统筹：隔离能力探测失败", error);
        probe = { available: false, reason: "probe_failed" };
      }
    }
    this.probeCache = { at: this.now(), probe };
    return probe;
  }

  private isExecutionAvailableWithProbe(
    group: CoordinationGroupRow,
    probe: CoordinationIsolationProbe,
  ): boolean {
    return computeCoordinationCapabilities({
      coordinationEnabled: this.options.coordinationEnabled(),
      probe,
      group,
    }).groupExecutionAvailable;
  }

  async isExecutionAvailable(group: CoordinationGroupRow): Promise<boolean> {
    const probe = await this.probeExecution();
    return this.isExecutionAvailableWithProbe(group, probe);
  }

  async ensureLeaderWorkspace(
    group: CoordinationGroupRow,
  ): Promise<CoordinationLeaderWorkspaceRow> {
    return this.workspaceManager.ensureLeaderWorkspace(group);
  }

  async refreshLeaderWorkspace(
    group: CoordinationGroupRow,
    options?: { expectedBaseCommit?: string; force?: boolean },
  ): Promise<{ workspace: CoordinationLeaderWorkspaceRow; previousBaseCommit: string | null }> {
    return this.workspaceManager.refreshLeaderWorkspace(group, options);
  }

  // ── 检查配置与执行状态投影 ──

  async getCheckConfigStatusForGroup(
    group: CoordinationGroupRow,
  ): Promise<CoordinationCheckConfigStatus> {
    const result = await getCheckConfigStatusForGroup({ repo: this.repo, group });
    return result.status;
  }

  async approveCheckConfig(
    group: CoordinationGroupRow,
    version: string,
    rationale?: string,
  ): Promise<CoordinationCheckConfigStatus> {
    return approveCheckConfigForGroup({
      repo: this.repo,
      group,
      version,
      ...(rationale !== undefined ? { rationale } : {}),
      now: this.now(),
    });
  }

  async getExecutionStatus(group: CoordinationGroupRow): Promise<CoordinationExecutionStatus> {
    const probe = await this.probeExecution();
    const isolationAvailable = computeCoordinationCapabilities({
      coordinationEnabled: this.options.coordinationEnabled(),
      probe,
      group,
    }).groupExecutionAvailable;
    const [checkStatus, workspace] = await Promise.all([
      this.getCheckConfigStatusForGroup(group),
      this.repo.getLeaderWorkspace(group.groupId),
    ]);
    // 受管副本记录明确缺失时，快照投影按不可用降级并只报 no_leader_workspace：
    // 这样 UI 的「工作副本尚未就绪」提示在真实 Host 输出下可达，不再与 isolation_unavailable 混在一起。
    const workspaceMissing = workspace?.status === "missing";
    const available = computeCoordinationCapabilities({
      coordinationEnabled: this.options.coordinationEnabled(),
      probe,
      group,
      workspaceMissing,
    }).snapshotExecutionAvailable;
    const degradationReasons: CoordinationExecutionStatus["degradationReasons"] = [];
    if (!isolationAvailable) degradationReasons.push("isolation_unavailable");
    else if (workspaceMissing) degradationReasons.push("no_leader_workspace");
    if (!checkStatus.configured) degradationReasons.push("check_config_missing");
    else if (!checkStatus.valid) degradationReasons.push("check_config_invalid");
    else if (checkStatus.pendingApproval) degradationReasons.push("check_config_pending");
    return {
      available,
      ...(probe.kind ? { isolationKind: probe.kind } : {}),
      degradationReasons,
      // 冻结契约：副本能力随执行能力开放，实际副本按需创建。
      leaderWorkspaceAvailable: available,
      checkConfig: {
        configured: checkStatus.configured,
        valid: checkStatus.valid,
        ...(checkStatus.currentVersion ? { currentVersion: checkStatus.currentVersion } : {}),
        ...(checkStatus.approvedVersion ? { approvedVersion: checkStatus.approvedVersion } : {}),
        approved: checkStatus.approved,
        pendingApproval: checkStatus.pendingApproval,
      },
    };
  }

  /** 供 bridgeResolve 使用：仅组长且可用时创建并下发受管副本路径；成员不创建副本。 */
  async getBridgeExecution(
    group: CoordinationGroupRow,
    mode: "leader" | "member",
  ): Promise<{
    available: boolean;
    isolationKind?: string;
    leaderWorkspacePath?: string;
    checkConfigReady: boolean;
    workOrderAvailable: boolean;
    leaderCommandViaHost: boolean;
  }> {
    const probe = await this.probeExecution();
    const available = this.isExecutionAvailableWithProbe(group, probe);
    const checkStatus = await this.getCheckConfigStatusForGroup(group);
    const checkConfigReady = checkStatus.configured && checkStatus.valid && checkStatus.approved;
    if (!available) {
      return {
        available: false,
        ...(probe.kind ? { isolationKind: probe.kind } : {}),
        checkConfigReady,
        workOrderAvailable: false,
        leaderCommandViaHost: false,
      };
    }
    if (mode === "leader") {
      try {
        const workspace = await this.ensureLeaderWorkspace(group);
        return {
          available: true,
          ...(probe.kind ? { isolationKind: probe.kind } : {}),
          leaderWorkspacePath: workspace.leaderWorkspacePath,
          checkConfigReady,
          workOrderAvailable: true,
          leaderCommandViaHost: true,
        };
      } catch (error) {
        this.options.logger?.warn?.(
          "统筹：bridgeResolve 创建受管副本失败，按执行不可用下发",
          error,
        );
        return {
          available: false,
          ...(probe.kind ? { isolationKind: probe.kind } : {}),
          checkConfigReady,
          workOrderAvailable: false,
          leaderCommandViaHost: false,
        };
      }
    }
    return {
      available: true,
      ...(probe.kind ? { isolationKind: probe.kind } : {}),
      checkConfigReady,
      workOrderAvailable: true,
      leaderCommandViaHost: false,
    };
  }

  // ── 工单入队 ──

  async requestWorkOrder(input: {
    group: CoordinationGroupRow;
    callerSessionId: string;
    callId: string;
    input: unknown;
  }): Promise<CoordRequestWorkOrderOutput> {
    const parsed = parseInput(coordRequestWorkOrderInputSchema, input.input);
    const group = (await this.repo.getGroup(input.group.groupId)) ?? input.group;
    if (group.leaderSessionId !== input.callerSessionId) {
      throw new CoordinationError("forbidden", "调用会话不是本桌当前组长");
    }
    const idempotencyKey = parsed.idempotencyKey ?? `call:${input.callId}`;
    const existing = await this.repo.getWorkOrderByIdempotencyKey(idempotencyKey);
    if (existing) {
      if (existing.groupId !== group.groupId) {
        throw new CoordinationError("conflict", "相同幂等键的工单属于其它圆桌");
      }
      if (
        existing.kind !== parsed.kind ||
        stableComparable(storedSemanticPayload(existing)) !==
          stableComparable(incomingSemanticPayload(parsed))
      ) {
        throw new CoordinationError("conflict", "相同幂等键的工单载荷不一致");
      }
      const runs = await this.repo.listWorkOrderRuns(existing.workOrderId);
      return toRequestOutput(existing, runs);
    }
    if (!this.options.coordinationEnabled()) {
      throw new CoordinationError("disabled", "跨会话统筹总开关未启用，不能请求工单");
    }
    if (group.status !== "active" || !group.enabled) {
      throw new CoordinationError("disabled", "圆桌已结束或已停用，不能请求工单");
    }
    if (group.mode === "advisory") {
      throw new CoordinationError("forbidden", "当前圆桌仅提供建议，不能请求工单");
    }
    if (group.pausedAt !== null) {
      throw new CoordinationError("conflict", "圆桌已暂停调度，不能请求工单");
    }
    if (!(await this.isExecutionAvailable(group))) {
      throw new CoordinationError("unavailable", "当前环境未开启隔离执行，只能协调");
    }
    const policy = resolveCoordinationPolicy(JSON.stringify(group.policy));

    if (parsed.kind === "check") {
      return this.enqueueCheckWorkOrder({
        parsed,
        group,
        policy,
        idempotencyKey,
        callerSessionId: input.callerSessionId,
      });
    }
    return this.enqueueCommandWorkOrder({
      parsed,
      group,
      policy,
      idempotencyKey,
      callerSessionId: input.callerSessionId,
    });
  }

  private async enqueueCommandWorkOrder(input: {
    parsed: CoordRequestWorkOrderInput;
    group: CoordinationGroupRow;
    policy: CoordinationPolicy;
    idempotencyKey: string;
    callerSessionId: string;
  }): Promise<CoordRequestWorkOrderOutput> {
    const { parsed, group, policy } = input;
    const argv = parsed.argv ?? [];
    const relativeCwd = parsed.cwd ?? ".";
    if (argv.length === 0) {
      throw new CoordinationError("invalid_input", "command 工单必须提供 argv");
    }
    if (policy.maxWorkOrderSteps < 1) {
      throw new CoordinationError("conflict", "当前策略不允许执行工单");
    }
    const workspace = await this.ensureLeaderWorkspace(group);
    const cwd = await resolveCwdInsideLeaderWorkspace(workspace.leaderWorkspacePath, relativeCwd);
    const params: CoordinationWorkOrderCommandParams = {
      argv,
      cwd: relativeCwd,
      ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
    };
    const workOrderId = `wo-${randomUUID()}`;
    const runId = `run-${randomUUID()}`;
    const result = await this.repo.enqueueWorkOrder({
      workOrderId,
      groupId: group.groupId,
      kind: "command",
      title: parsed.title,
      recipeId: "builtin:command",
      idempotencyKey: input.idempotencyKey,
      paramsJson: JSON.stringify(params),
      rationale: parsed.rationale,
      requestedBySessionId: input.callerSessionId,
      resourcePool: DEFAULT_WORK_ORDER_RESOURCE_POOL,
      logRoot: this.options.workOrderLogRoot ?? null,
      createdAt: this.now(),
      steps: [
        {
          runId,
          stepIndex: 0,
          label: parsed.title,
          argvJson: JSON.stringify(argv),
          cwd,
        },
      ],
    });
    return toRequestOutput(result.row, result.runs);
  }

  private async enqueueCheckWorkOrder(input: {
    parsed: CoordRequestWorkOrderInput;
    group: CoordinationGroupRow;
    policy: CoordinationPolicy;
    idempotencyKey: string;
    callerSessionId: string;
  }): Promise<CoordRequestWorkOrderOutput> {
    const { parsed, group, policy } = input;
    const checkId = parsed.checkId;
    if (!checkId) {
      throw new CoordinationError("invalid_input", "check 工单必须提供 checkId");
    }
    if (parsed.argv !== undefined) {
      throw new CoordinationError("conflict", "check 工单不接受 argv");
    }
    const status = await this.getCheckConfigStatusForGroup(group);
    if (!status.configured) {
      throw new CoordinationError("conflict", "缺少验收规则");
    }
    if (!status.valid) {
      throw new CoordinationError("conflict", "检查配置无效");
    }
    if (status.pendingApproval || !status.approved) {
      throw new CoordinationError("conflict", "门禁配置待复核");
    }
    const approvedRow = await this.repo.getCheckConfig(group.workspaceKey);
    if (!approvedRow) {
      throw new CoordinationError("conflict", "门禁配置待复核");
    }
    const approvedConfig = parseCheckConfigJson(approvedRow.configJson);
    if (!approvedConfig.ok) {
      throw new CoordinationError("conflict", "检查配置无效");
    }
    const check = approvedConfig.parsed.checks.find((item) => item.id === checkId);
    if (!check) {
      throw new CoordinationError("conflict", "已批准检查配置中不存在该检查项");
    }
    if (policy.maxWorkOrderSteps < 1) {
      throw new CoordinationError("conflict", "当前策略不允许执行工单");
    }
    const workspace = await this.ensureLeaderWorkspace(group);
    const cwd = await resolveCwdInsideLeaderWorkspace(workspace.leaderWorkspacePath, check.cwd);
    const effectiveTimeoutMs = Math.max(
      1,
      Math.min(check.timeoutMs, parsed.timeoutMs ?? check.timeoutMs, policy.workOrderStepTimeoutMs),
    );
    const step: CoordinationWorkOrderCheckStepParams = {
      index: 0,
      label: check.title,
      argv: [...check.argv],
      cwd: check.cwd,
      timeoutMs: effectiveTimeoutMs,
      ...(check.resultParser ? { resultParser: check.resultParser } : {}),
    };
    const params: CoordinationWorkOrderCheckParams = {
      checkId,
      ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
      steps: [step],
    };
    const workOrderId = `wo-${randomUUID()}`;
    const runId = `run-${randomUUID()}`;
    const result = await this.repo.enqueueWorkOrder({
      workOrderId,
      groupId: group.groupId,
      kind: "check",
      title: parsed.title,
      recipeId: `check:${checkId}`,
      idempotencyKey: input.idempotencyKey,
      paramsJson: JSON.stringify(params),
      rationale: parsed.rationale,
      requestedBySessionId: input.callerSessionId,
      resourcePool: DEFAULT_WORK_ORDER_RESOURCE_POOL,
      logRoot: this.options.workOrderLogRoot ?? null,
      createdAt: this.now(),
      steps: [
        {
          runId,
          stepIndex: 0,
          label: check.title,
          argvJson: JSON.stringify(check.argv),
          cwd,
        },
      ],
    });
    return toRequestOutput(result.row, result.runs);
  }

  // ── 查询与人工取消 ──

  async listWorkOrdersPublic(
    groupId: string,
    limit = 10,
    workOrderId?: string,
  ): Promise<CoordinationWorkOrderPublic[]> {
    if (workOrderId) {
      const row = await this.repo.getWorkOrder(workOrderId);
      if (!row || row.groupId !== groupId) {
        throw new CoordinationError("not_found", "工单不存在");
      }
      const runs = await this.repo.listWorkOrderRuns(row.workOrderId);
      return [toPublicWorkOrder(row, runs)];
    }
    const rows = await this.repo.listWorkOrders(groupId, limit);
    const runsByOrder = await this.repo.listWorkOrderRunsForOrders(
      rows.map((row) => row.workOrderId),
    );
    return rows.map((row) => toPublicWorkOrder(row, runsByOrder.get(row.workOrderId) ?? []));
  }

  async getWorkOrders(
    group: CoordinationGroupRow,
    input: unknown,
  ): Promise<CoordGetWorkOrderOutput> {
    const parsed = parseInput(coordGetWorkOrderInputSchema, input);
    const workOrders = await this.listWorkOrdersPublic(group.groupId, 10, parsed.workOrderId);
    if (parsed.workOrderId && workOrders.length === 0) {
      throw new CoordinationError("not_found", "工单不存在");
    }
    return { workOrders };
  }

  async cancelWorkOrder(input: {
    groupId: string;
    workOrderId: string;
  }): Promise<CoordinationWorkOrderPublic> {
    const row = await this.repo.getWorkOrder(input.workOrderId);
    if (!row || row.groupId !== input.groupId) {
      throw new CoordinationError("not_found", "工单不存在");
    }
    if (isTerminalWorkOrderStatus(row.status)) {
      const runs = await this.repo.listWorkOrderRuns(row.workOrderId);
      return toPublicWorkOrder(row, runs);
    }
    if (row.status === "queued" || row.status === "waiting_resource") {
      await this.repo.cancelPendingWorkOrders({
        groupId: input.groupId,
        workOrderId: input.workOrderId,
        at: this.now(),
      });
      const updated = (await this.repo.getWorkOrder(input.workOrderId)) ?? row;
      const runs = await this.repo.listWorkOrderRuns(updated.workOrderId);
      return toPublicWorkOrder(updated, runs);
    }
    // running：向当前执行器发 abort signal；端口返回后由 runtime 收口为 cancelled/needs_review。
    const aborted = this.requestAbort(input.workOrderId);
    if (!aborted) {
      await this.repo.markWorkOrderNeedsReview({
        workOrderId: input.workOrderId,
        at: this.now(),
        waitingReason: "orphaned_run",
        summary: "执行器已失联，已按取消停止并等待人工核实",
      });
    }
    const latest = (await this.repo.getWorkOrder(input.workOrderId)) ?? row;
    const runs = await this.repo.listWorkOrderRuns(latest.workOrderId);
    return toPublicWorkOrder(latest, runs);
  }

  /** 撤权/结束/暂停等入口统一调用：queued/waiting_resource 取消，必要时中止 running。 */
  async cancelGroupWorkOrders(
    groupId: string,
    options: { includeRunning: boolean },
  ): Promise<number> {
    const cancelled = await this.repo.cancelPendingWorkOrders({ groupId, at: this.now() });
    let count = cancelled.length;
    if (!options.includeRunning) return count;
    const running = await this.repo.listRunningWorkOrders(groupId);
    for (const row of running) {
      const aborted = this.requestAbort(row.workOrderId);
      if (!aborted) {
        await this.repo.markWorkOrderNeedsReview({
          workOrderId: row.workOrderId,
          at: this.now(),
          waitingReason: "orphaned_run",
          summary: "执行器已失联，已按取消停止并等待人工核实",
        });
      }
      count += 1;
    }
    return count;
  }

  // ── 运行时中止信号注册 ──

  registerExecution(workOrderId: string, abort: () => void): void {
    this.abortHandlers.set(workOrderId, abort);
  }

  unregisterExecution(workOrderId: string): void {
    this.abortHandlers.delete(workOrderId);
  }

  requestAbort(workOrderId: string): boolean {
    const handler = this.abortHandlers.get(workOrderId);
    if (!handler) return false;
    handler();
    return true;
  }
}
