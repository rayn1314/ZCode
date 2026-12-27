import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseCheckConfigJson } from "#src/session-coordination/check-config.js";
import {
  DEFAULT_WORK_ORDER_RESOURCE_POOL,
  stableStringify,
} from "#src/session-coordination/execution-contracts.js";
import { parseWorkOrderParams } from "#src/session-coordination/work-order-step-settlement.js";
import { resolveCwdInsideLeaderWorkspace } from "#src/session-coordination/leader-workspace.js";
import { resolveCoordinationPolicy } from "#src/session-coordination/policy.js";
import type { CoordinationDelegationEngine } from "#src/session-coordination/delegation-engine.js";
import type { CoordinationWorkOrderEngine } from "#src/session-coordination/work-order-engine.js";
import {
  listCommitChangedFiles,
  resetIntegrationWorkspaceToCandidate,
} from "#src/session-coordination/integration-git.js";
import type {
  CoordinationCandidateRow,
  CoordinationIntegrationInputRow,
  CoordinationIntegrationPlanRow,
} from "#src/session-coordination/integration-contracts.js";
import {
  snapshotMatchesPlan,
  workOrderResultCode,
  type IntegrationSnapshot,
} from "#src/session-coordination/integration-snapshot.js";
import {
  coordinationSha256Hex,
  type CoordinationGroupRow,
  type CoordinationRepo,
  type CoordinationWorkOrderRow,
} from "#src/session-coordination/repo.js";

const ENVIRONMENT_RESULT_CODES = new Set([
  "parser_unsupported",
  "timed_out",
  "spawn_failed",
  "isolation_unavailable",
  "resource_rejected",
  "cancelled",
  "exit_78_unknown",
]);

const MAX_REWORK_EXCERPT_CHARS = 1200;

export interface IntegrationVerificationDeps {
  repo: CoordinationRepo;
  workOrderEngine: CoordinationWorkOrderEngine;
  delegationEngine?: CoordinationDelegationEngine;
  logger?: { warn?(message: string, data?: unknown): void };
}

function checkOrdersForCandidate(
  orders: CoordinationWorkOrderRow[],
  candidateId: string,
): CoordinationWorkOrderRow[] {
  return orders.filter((order) => order.kind === "check" && order.candidateId === candidateId);
}

function isActiveWorkOrder(status: string): boolean {
  return status === "queued" || status === "waiting_resource" || status === "running";
}

async function blockPlan(input: {
  repo: CoordinationRepo;
  plan: CoordinationIntegrationPlanRow;
  candidate: CoordinationCandidateRow;
  at: number;
  reason: string;
  failureKind: string;
  candidateStatus?: string;
  failureSignature?: string | null;
  reworkAttempt?: number;
}): Promise<void> {
  const { repo, plan, candidate, at } = input;
  await repo.updateCandidate(candidate.candidateId, {
    status: input.candidateStatus ?? "needs_review",
    failureKind: input.failureKind,
    ...(input.failureSignature !== undefined ? { failureSignature: input.failureSignature } : {}),
    ...(input.reworkAttempt !== undefined ? { reworkAttempt: input.reworkAttempt } : {}),
    updatedAt: at,
  });
  await repo.updateIntegrationPlan(plan.planId, {
    status: "blocked",
    reason: input.reason,
    failureKind: input.failureKind,
    updatedAt: at,
  });
}

async function enqueueVerificationChecks(input: {
  deps: IntegrationVerificationDeps;
  group: CoordinationGroupRow;
  plan: CoordinationIntegrationPlanRow;
  candidate: CoordinationCandidateRow;
  workspacePath: string;
  at: number;
}): Promise<void> {
  const { deps, group, plan, candidate, workspacePath, at } = input;
  const { repo } = deps;
  if (!group.leaderSessionId || !candidate.candidateCommit || !candidate.executionKey) {
    await blockPlan({
      repo,
      plan,
      candidate,
      at,
      reason: "isolation_unavailable",
      failureKind: "environment",
    });
    return;
  }
  const checkStatus = await deps.workOrderEngine.getCheckConfigStatusForGroup(group);
  const approvedRow = await repo.getCheckConfig(group.workspaceKey);
  if (!approvedRow) {
    await blockPlan({
      repo,
      plan,
      candidate,
      at,
      reason: checkStatus.pendingApproval ? "gate_pending" : "gate_missing",
      failureKind: "gate_changed",
    });
    return;
  }
  if (plan.gateConfigVersion && approvedRow.configVersion !== plan.gateConfigVersion) return;
  const parsed = parseCheckConfigJson(approvedRow.configJson);
  if (!parsed.ok) {
    await blockPlan({
      repo,
      plan,
      candidate,
      at,
      reason: "gate_missing",
      failureKind: "environment",
    });
    return;
  }
  try {
    await resetIntegrationWorkspaceToCandidate(workspacePath, candidate.candidateCommit);
  } catch {
    await blockPlan({
      repo,
      plan,
      candidate,
      at,
      reason: "isolation_unavailable",
      failureKind: "environment",
    });
    return;
  }
  const policy = resolveCoordinationPolicy(JSON.stringify(group.policy));
  for (const check of parsed.parsed.checks) {
    let cwd: string;
    try {
      cwd = await resolveCwdInsideLeaderWorkspace(workspacePath, check.cwd);
    } catch {
      await blockPlan({
        repo,
        plan,
        candidate,
        at,
        reason: "gate_missing",
        failureKind: "environment",
      });
      return;
    }
    const timeoutMs = Math.max(1, Math.min(check.timeoutMs, policy.workOrderStepTimeoutMs));
    const params = {
      checkId: check.id,
      steps: [
        {
          index: 0,
          label: check.title,
          argv: [...check.argv],
          cwd: check.cwd,
          timeoutMs,
          ...(check.resultParser ? { resultParser: check.resultParser } : {}),
        },
      ],
    };
    await repo.enqueueWorkOrder({
      workOrderId: `wo-${randomUUID()}`,
      groupId: group.groupId,
      kind: "check",
      title: `集成验证：${check.title}`,
      recipeId: `check:${check.id}`,
      idempotencyKey: `integration:verify:${plan.planId}:${candidate.candidateId}:${check.id}`,
      paramsJson: JSON.stringify(params),
      rationale: `集成候选 ${candidate.candidateId} 验证门禁 ${check.id}`,
      requestedBySessionId: group.leaderSessionId,
      resourcePool: DEFAULT_WORK_ORDER_RESOURCE_POOL,
      logRoot: deps.workOrderEngine.workOrderLogRoot ?? null,
      createdAt: at,
      planId: plan.planId,
      planVersion: plan.version,
      candidateId: candidate.candidateId,
      executionKey: candidate.executionKey,
      gateConfigVersion: plan.gateConfigVersion,
      steps: [
        {
          runId: `run-${randomUUID()}`,
          stepIndex: 0,
          label: check.title,
          argvJson: JSON.stringify(check.argv),
          cwd,
        },
      ],
    });
  }
  await repo.updateCandidate(candidate.candidateId, { status: "verifying", updatedAt: at });
}

async function readWorkOrderLog(
  repo: CoordinationRepo,
  order: CoordinationWorkOrderRow,
): Promise<string> {
  const runs = await repo.listWorkOrderRuns(order.workOrderId);
  const parts: string[] = [];
  for (const run of runs) {
    if (!run.logPath) continue;
    try {
      parts.push(await readFile(run.logPath, "utf8"));
    } catch {
      // 日志缺失不阻止失败分类；仍可按退出码/工作树改动归因。
    }
  }
  return parts.join("\n");
}

export function redactLogExcerpt(raw: string): string {
  const stripped = raw
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/(api[_-]?key|token|password|secret|authorization)\s*[:=]\s*\S+/gi, "[redacted]")
    .replace(/\b(sk|ghp|gho|glpat|xox[baprs])[-_][A-Za-z0-9_-]{8,}/gi, "[redacted]");
  return stripped.length > MAX_REWORK_EXCERPT_CHARS
    ? `${stripped.slice(0, MAX_REWORK_EXCERPT_CHARS - 1)}…`
    : stripped;
}

function checkIdOf(order: CoordinationWorkOrderRow): string | undefined {
  const params = parseWorkOrderParams(order);
  return typeof params.checkId === "string" && params.checkId.length > 0
    ? params.checkId
    : undefined;
}

async function attributeFailure(input: {
  workspacePath: string;
  inputs: CoordinationIntegrationInputRow[];
  logText: string;
}): Promise<{ input: CoordinationIntegrationInputRow; files: string[] } | null> {
  const { workspacePath, inputs, logText } = input;
  const normalizedLog = logText.replace(/\\/g, "/").replace(/\r/g, "");
  const records: Array<{
    input: CoordinationIntegrationInputRow;
    files: string[];
    matched: string[];
  }> = [];
  for (const item of inputs) {
    if (!item.commit) continue;
    const files = await listCommitChangedFiles(workspacePath, item.commit);
    const matched = files.filter((file) => {
      const base = file.slice(file.lastIndexOf("/") + 1);
      return normalizedLog.includes(file) || (base.length > 0 && normalizedLog.includes(base));
    });
    records.push({ input: item, files, matched });
  }
  const attributed = records
    .filter((record) => record.matched.length > 0)
    .sort(
      (left, right) =>
        right.matched.length - left.matched.length ||
        right.input.orderIndex - left.input.orderIndex,
    );
  if (attributed.length > 0) {
    const chosen = attributed[0]!;
    return { input: chosen.input, files: chosen.files };
  }
  if (records.length === 1) return { input: records[0]!.input, files: records[0]!.files };
  return null;
}

async function findPreviousCandidate(
  repo: CoordinationRepo,
  groupId: string,
  currentVersion: number,
): Promise<CoordinationCandidateRow | null> {
  const plans = await repo.listIntegrationPlans(groupId);
  for (let index = plans.length - 1; index >= 0; index -= 1) {
    const plan = plans[index]!;
    if (plan.version >= currentVersion) continue;
    const candidate = await repo.getLatestCandidateForPlan(plan.planId);
    if (candidate) return candidate;
  }
  return null;
}

function sameCommits(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((commit, index) => commit === right[index]);
}

function buildReworkTask(input: {
  plan: CoordinationIntegrationPlanRow;
  candidate: CoordinationCandidateRow;
  order: CoordinationWorkOrderRow;
  checkId: string;
  files: string[];
  logText: string;
}): string {
  const { plan, candidate, order, checkId, files, logText } = input;
  const params = parseWorkOrderParams(order);
  const steps = Array.isArray(params.steps) ? params.steps : [];
  const argv = Array.isArray(steps[0]?.argv)
    ? (steps[0]!.argv as unknown[]).filter((item): item is string => typeof item === "string")
    : [];
  const excerpt = redactLogExcerpt(logText.trim());
  const sections = [
    `集成验证失败自动返修（计划 ${plan.planId} v${plan.version}，候选 ${candidate.candidateId}）。`,
    `失败步骤：检查 ${checkId} / ${order.title}`,
    `涉及文件：${files.length > 0 ? files.join(", ") : "未从提交中解析到文件"}`,
    argv.length > 0
      ? `复现命令：${argv.join(" ")}（在受管副本根目录执行）`
      : "复现：重跑该已批准门禁检查",
    `期望：该检查退出码为 0，且不引入新的失败。`,
    excerpt ? `日志片段（已脱敏）：\n${excerpt}` : "日志片段：无",
    `请修复后把改动提交到你的工作分支，再回复完成情况。`,
  ];
  const task = sections.join("\n");
  return task.length <= 4000 ? task : `${task.slice(0, 3999)}…`;
}

async function handleVerificationFailure(input: {
  deps: IntegrationVerificationDeps;
  group: CoordinationGroupRow;
  plan: CoordinationIntegrationPlanRow;
  candidate: CoordinationCandidateRow;
  inputs: CoordinationIntegrationInputRow[];
  workspacePath: string;
  failedOrder: CoordinationWorkOrderRow;
  at: number;
}): Promise<void> {
  const { deps, group, plan, candidate, inputs, workspacePath, failedOrder, at } = input;
  const { repo } = deps;
  const resultCode = workOrderResultCode(failedOrder) ?? "check_failed";
  const logText = await readWorkOrderLog(repo, failedOrder);
  const environmentFailure = ENVIRONMENT_RESULT_CODES.has(resultCode);
  const attribution = environmentFailure
    ? null
    : await attributeFailure({ workspacePath, inputs, logText });
  if (!attribution) {
    const failureKind =
      resultCode === "parser_unsupported"
        ? "unknown"
        : environmentFailure
          ? "environment"
          : "unknown";
    const reason =
      resultCode === "parser_unsupported" ? "check_parser_unsupported" : "check_failed";
    await blockPlan({
      repo,
      plan,
      candidate,
      at,
      reason,
      failureKind,
      candidateStatus: "needs_review",
    });
    return;
  }

  const checkId = checkIdOf(failedOrder) ?? failedOrder.recipeId;
  const files = [...new Set(attribution.files)].sort();
  const signature = coordinationSha256Hex(stableStringify({ checkId, files }));
  const previous = await findPreviousCandidate(repo, group.groupId, plan.version);
  const previousAttempt = previous?.failureKind === "code" ? previous.reworkAttempt : 0;
  const hasNewCommit = previous
    ? !sameCommits(previous.inputCommits, candidate.inputCommits)
    : false;
  const repeatedWithoutNewCommit =
    previous?.failureKind === "code" && previous.failureSignature === signature && !hasNewCommit;
  const policy = resolveCoordinationPolicy(JSON.stringify(group.policy));
  const nextAttempt = previousAttempt + 1;

  if (repeatedWithoutNewCommit || nextAttempt > policy.maxReworkAttempts) {
    await blockPlan({
      repo,
      plan,
      candidate,
      at,
      reason: "rework_limit_reached",
      failureKind: "code",
      candidateStatus: "failed",
      failureSignature: signature,
      reworkAttempt: previousAttempt,
    });
    return;
  }

  if (!deps.delegationEngine || !group.leaderSessionId) {
    await blockPlan({
      repo,
      plan,
      candidate,
      at,
      reason: "isolation_unavailable",
      failureKind: "environment",
    });
    return;
  }
  const task = buildReworkTask({
    plan,
    candidate,
    order: failedOrder,
    checkId,
    files,
    logText,
  });
  try {
    const delegated = await deps.delegationEngine.delegate({
      group,
      leaderSessionId: group.leaderSessionId,
      sessionId: attribution.input.sessionId,
      task,
      kind: "followup",
      requirement: { kind: "code", summary: "集成验证失败自动返修" },
      idempotencyKey: `integration:rework:${plan.planId}:${candidate.candidateId}:${nextAttempt}`,
    });
    await repo.updateIntegrationInput(attribution.input.inputId, {
      status: "rework_required",
      updatedAt: at,
    });
    await repo.updateCandidate(candidate.candidateId, {
      status: "failed",
      failureKind: "code",
      reworkDelegationId: delegated.delegationId,
      reworkAttempt: nextAttempt,
      failureSignature: signature,
      updatedAt: at,
    });
    await repo.updateIntegrationPlan(plan.planId, {
      status: "rework_pending",
      reason: "check_failed",
      failureKind: "code",
      reworkDelegationId: delegated.delegationId,
      updatedAt: at,
    });
  } catch (error) {
    deps.logger?.warn?.("统筹：集成验证失败后派发返修委派失败", error);
    await blockPlan({
      repo,
      plan,
      candidate,
      at,
      reason: "isolation_unavailable",
      failureKind: "environment",
    });
  }
}

export async function processIntegrationVerification(input: {
  deps: IntegrationVerificationDeps;
  group: CoordinationGroupRow;
  plan: CoordinationIntegrationPlanRow;
  candidate: CoordinationCandidateRow;
  inputs: CoordinationIntegrationInputRow[];
  snapshot: IntegrationSnapshot;
  at: number;
}): Promise<void> {
  const { deps, group, plan, candidate, inputs, snapshot, at } = input;
  const { repo } = deps;
  const workspace = await repo.getLeaderWorkspace(group.groupId);
  if (!workspace || workspace.status !== "ready" || !candidate.candidateCommit) {
    await blockPlan({
      repo,
      plan,
      candidate,
      at,
      reason: "isolation_unavailable",
      failureKind: "environment",
    });
    return;
  }
  const orders = checkOrdersForCandidate(
    await repo.listWorkOrdersForPlan(plan.planId),
    candidate.candidateId,
  );
  if (orders.length === 0) {
    await enqueueVerificationChecks({
      deps,
      group,
      plan,
      candidate,
      workspacePath: workspace.leaderWorkspacePath,
      at,
    });
    return;
  }
  if (orders.some((order) => isActiveWorkOrder(order.status))) return;
  if (orders.every((order) => order.status === "succeeded")) {
    if (!snapshotMatchesPlan(plan, inputs, snapshot)) return;
    const latest = await repo.getLatestCandidateForPlan(plan.planId);
    if (
      !latest ||
      latest.candidateId !== candidate.candidateId ||
      !candidate.executionKey ||
      latest.executionKey !== candidate.executionKey
    ) {
      return;
    }
    await repo.updateCandidate(candidate.candidateId, {
      status: "verified",
      failureKind: null,
      failureSignature: null,
      reworkDelegationId: null,
      updatedAt: at,
    });
    await repo.updateIntegrationPlan(plan.planId, {
      status: "verified",
      reason: null,
      failureKind: null,
      reworkDelegationId: null,
      updatedAt: at,
    });
    return;
  }
  const failedOrder = orders.find((order) => order.status !== "succeeded");
  if (!failedOrder) return;
  await handleVerificationFailure({
    deps,
    group,
    plan,
    candidate,
    inputs,
    workspacePath: workspace.leaderWorkspacePath,
    failedOrder,
    at,
  });
}
