import type { CoordinationIsolationRunResult } from "@zcode/shared";
import type {
  CoordinationIntegrationPlanRow,
  CoordinationLandingRow,
} from "#src/session-coordination/integration-contracts.js";
import { diagnoseLandingPrecondition } from "#src/session-coordination/integration-landing.js";
import { inspectIntegrationConflict } from "#src/session-coordination/integration-git.js";
import type { CoordinationRepo, CoordinationWorkOrderRow } from "#src/session-coordination/repo.js";
import {
  parseWorkOrderParams,
  type WorkOrderStepSettlementOutput,
} from "#src/session-coordination/work-order-step-settlement.js";

export interface FixedStepClassificationInput {
  repo: CoordinationRepo;
  order: CoordinationWorkOrderRow;
  runResult: CoordinationIsolationRunResult;
  cancelled: boolean;
  hasRemainingSteps: boolean;
  stepIndex: number;
  parser: string;
  at: number;
}

function failedOutcome(input: {
  resultCode: string;
  summary: string;
  at: number;
  extra?: Record<string, unknown>;
}): WorkOrderStepSettlementOutput {
  const { resultCode, summary, at, extra } = input;
  const resultJson = JSON.stringify({ resultCode, summary, ...extra });
  return {
    status: "failed",
    resultCode,
    summary,
    workOrder: {
      status: "failed",
      waitingReason: null,
      resultJson,
      finishedAt: at,
    },
  };
}

function succeededOutcome(input: {
  hasRemainingSteps: boolean;
  at: number;
}): WorkOrderStepSettlementOutput {
  const { hasRemainingSteps, at } = input;
  if (!hasRemainingSteps) {
    return {
      status: "succeeded",
      resultCode: null,
      summary: "退出码 0",
      workOrder: {
        status: "succeeded",
        waitingReason: null,
        resultJson: JSON.stringify({ evidenceKind: "diagnostic" }),
        finishedAt: at,
      },
    };
  }
  return {
    status: "succeeded",
    resultCode: null,
    summary: "退出码 0",
    continueNext: true,
  };
}

async function classifyLandingStepFailure(input: {
  repo: CoordinationRepo;
  order: CoordinationWorkOrderRow;
  runResult: CoordinationIsolationRunResult;
  stepIndex: number;
  at: number;
}): Promise<WorkOrderStepSettlementOutput> {
  const { repo, order, runResult, stepIndex, at } = input;
  if (stepIndex > 0) {
    const exitText = runResult.exitCode === null ? "null" : String(runResult.exitCode);
    return failedOutcome({
      resultCode: "landing_recheck_failed",
      summary: `已合入目标分支，但落地后复核失败（退出码 ${exitText}）`,
      at,
    });
  }
  const params = parseWorkOrderParams(order);
  const planId = typeof params.planId === "string" ? params.planId : null;
  const candidateId = typeof params.candidateId === "string" ? params.candidateId : null;
  const group = await repo.getGroup(order.groupId);
  const plan: CoordinationIntegrationPlanRow | null = planId
    ? await repo.getIntegrationPlan(planId)
    : null;
  const candidate = candidateId ? await repo.getCandidate(candidateId) : null;
  const landing: CoordinationLandingRow | null =
    plan && candidate
      ? await repo.getLandingByCandidate({
          groupId: plan.groupId,
          planVersion: plan.version,
          candidateId: candidate.candidateId,
        })
      : null;
  if (group && plan && candidate && landing) {
    const diagnosis = await diagnoseLandingPrecondition({ repo, group, plan, candidate, landing });
    if (!diagnosis.ok) {
      const resultCode =
        diagnosis.reason === "baseline_changed"
          ? "baseline_changed"
          : diagnosis.reason === "gate_changed"
            ? "gate_changed"
            : "landing_blocked";
      return failedOutcome({
        resultCode,
        summary: diagnosis.summary,
        at,
        extra: { reason: diagnosis.reason },
      });
    }
  }
  const excerpt = `${runResult.stderr}\n${runResult.stdout}`.trim();
  const exitText = runResult.exitCode === null ? "null" : String(runResult.exitCode);
  const summary = excerpt
    ? `落地失败（退出码 ${exitText}）：${excerpt.slice(0, 400)}`
    : `落地失败（退出码 ${exitText}）`;
  return failedOutcome({ resultCode: "landing_blocked", summary, at });
}

/** 固定 argv 的 merge/land 工单优先由集成流程做冲突/落地诊断，其余步走通用分类。 */
export async function classifyIntegrationFixedStep(
  input: FixedStepClassificationInput,
): Promise<WorkOrderStepSettlementOutput | undefined> {
  const { repo, order, runResult, cancelled, hasRemainingSteps, stepIndex, parser, at } = input;
  if (order.kind !== "merge" && order.kind !== "land") return undefined;
  if (cancelled) {
    return {
      status: "cancelled",
      resultCode: "cancelled",
      summary: "步骤已取消",
      workOrder: {
        status: "cancelled",
        waitingReason: null,
        resultJson: JSON.stringify({ resultCode: "cancelled" }),
        finishedAt: at,
      },
    };
  }
  const isPostMergeLandStep = order.kind === "land" && stepIndex > 0;
  if (isPostMergeLandStep) {
    if (runResult.status === "spawn_failed") {
      return failedOutcome({
        resultCode: "landing_recheck_failed",
        summary: "已合入目标分支，但落地后复核进程启动失败",
        at,
      });
    }
    if (runResult.status === "timed_out") {
      return failedOutcome({
        resultCode: "landing_recheck_failed",
        summary: "已合入目标分支，但落地后复核超时",
        at,
      });
    }
    if (parser !== "exit_code") {
      return failedOutcome({
        resultCode: "landing_recheck_failed",
        summary: `已合入目标分支，但落地后复核解析器未实现：${parser}`,
        at,
      });
    }
    if (runResult.exitCode === 0) {
      return succeededOutcome({ hasRemainingSteps, at });
    }
    return classifyLandingStepFailure({ repo, order, runResult, stepIndex, at });
  }
  if (runResult.status === "timed_out") {
    return {
      status: "needs_review",
      resultCode: "timed_out",
      summary: "步骤超时，不再自动重试",
      workOrder: {
        status: "needs_review",
        waitingReason: "timed_out",
        resultJson: JSON.stringify({ resultCode: "timed_out" }),
        finishedAt: at,
      },
    };
  }
  if (runResult.status === "spawn_failed") {
    return {
      status: "failed",
      resultCode: "spawn_failed",
      summary: "执行进程启动失败",
      workOrder: {
        status: "failed",
        waitingReason: null,
        resultJson: JSON.stringify({ resultCode: "spawn_failed" }),
        finishedAt: at,
      },
    };
  }
  if (parser !== "exit_code") {
    return {
      status: "needs_review",
      resultCode: "parser_unsupported",
      summary: `结果解析器未实现：${parser}`,
      workOrder: {
        status: "needs_review",
        waitingReason: "parser_unsupported",
        resultJson: JSON.stringify({ resultCode: "parser_unsupported" }),
        finishedAt: at,
      },
    };
  }
  if (runResult.exitCode === 0) {
    return succeededOutcome({ hasRemainingSteps, at });
  }
  if (order.kind === "merge") {
    const workspace = await repo.getLeaderWorkspace(order.groupId);
    const scene = workspace
      ? await inspectIntegrationConflict(workspace.leaderWorkspacePath)
      : { conflictPaths: [], mergeHead: false };
    if (scene.conflictPaths.length > 0 || scene.mergeHead) {
      const summary =
        scene.conflictPaths.length > 0
          ? `合并冲突：${scene.conflictPaths.join(", ")}`
          : "合并冲突：存在未解决的合并状态";
      return failedOutcome({
        resultCode: "merge_conflict",
        summary,
        at,
        extra: { conflictPaths: scene.conflictPaths },
      });
    }
    const summary = `合并失败（退出码 ${runResult.exitCode === null ? "null" : String(runResult.exitCode)}）`;
    return failedOutcome({ resultCode: "merge_failed", summary, at });
  }
  return classifyLandingStepFailure({ repo, order, runResult, stepIndex, at });
}
