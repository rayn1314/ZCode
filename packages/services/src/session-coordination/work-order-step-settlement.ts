import type { CoordinationIsolationRunResult } from "@zcode/shared";
import { resolveCoordinationPolicy } from "#src/session-coordination/policy.js";
import type {
  CoordinationGroupRow,
  CoordinationWorkOrderRow,
  CoordinationWorkOrderRunRow,
} from "#src/session-coordination/repo.js";

export function parseWorkOrderParams(row: CoordinationWorkOrderRow): Record<string, unknown> {
  try {
    const parsed = JSON.parse(row.paramsJson) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function effectiveTimeoutMsForStep(
  row: CoordinationWorkOrderRow,
  stepIndex: number,
  group: CoordinationGroupRow,
): number {
  const policy = resolveCoordinationPolicy(JSON.stringify(group.policy));
  const params = parseWorkOrderParams(row);
  if (row.kind === "check" || (row.kind === "land" && stepIndex > 0)) {
    const steps = Array.isArray(params.steps) ? params.steps : [];
    const step = steps.find(
      (item) =>
        item && typeof item === "object" && (item as Record<string, unknown>).index === stepIndex,
    ) as Record<string, unknown> | undefined;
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

export function resultParserForStep(row: CoordinationWorkOrderRow, stepIndex: number): string {
  if (row.kind !== "check" && !(row.kind === "land" && stepIndex > 0)) return "exit_code";
  const params = parseWorkOrderParams(row);
  const steps = Array.isArray(params.steps) ? params.steps : [];
  const step = steps.find(
    (item) =>
      item && typeof item === "object" && (item as Record<string, unknown>).index === stepIndex,
  ) as Record<string, unknown> | undefined;
  return typeof step?.resultParser === "string" && step.resultParser.length > 0
    ? step.resultParser
    : "exit_code";
}

export function parseWorkOrderStepArgv(run: CoordinationWorkOrderRunRow): string[] {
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

export interface WorkOrderStepSettlementOutput {
  status: string;
  resultCode: string | null;
  summary: string;
  workOrder?: {
    status: string;
    waitingReason: string | null;
    resultJson: string | null;
    finishedAt: number | null;
  };
  /** 结算并成功应用后是否继续推进下一步（仅 exit 0 且还有剩余步骤）。 */
  continueNext?: boolean;
}

/** 固定 argv 的 merge/land 工单优先由集成引擎做冲突诊断，其余走通用分类。 */
export async function classifyWorkOrderStepOutcomeWithIntegration(input: {
  integrationEngine?: {
    classifyFixedStep(step: {
      order: CoordinationWorkOrderRow;
      runResult: CoordinationIsolationRunResult;
      cancelled: boolean;
      hasRemainingSteps: boolean;
      stepIndex: number;
      parser: string;
      at: number;
    }): Promise<WorkOrderStepSettlementOutput | undefined>;
  };
  order: CoordinationWorkOrderRow;
  runResult: CoordinationIsolationRunResult;
  parser: string;
  cancelled: boolean;
  kind: string;
  stepIndex: number;
  hasRemainingSteps: boolean;
  at: number;
}): Promise<WorkOrderStepSettlementOutput> {
  const {
    integrationEngine,
    order,
    runResult,
    parser,
    cancelled,
    kind,
    stepIndex,
    hasRemainingSteps,
    at,
  } = input;
  if (integrationEngine) {
    const fixed = await integrationEngine.classifyFixedStep({
      order,
      runResult,
      cancelled,
      hasRemainingSteps,
      stepIndex,
      parser,
      at,
    });
    if (fixed) return fixed;
  }
  return classifyWorkOrderStepOutcome({
    runResult,
    parser,
    cancelled,
    kind,
    hasRemainingSteps,
    at,
  });
}

/** 工单步骤结果分类：正常结算与 processTreeExited=false 复查确认退出后共用同一口径。 */
export function classifyWorkOrderStepOutcome(input: {
  runResult: CoordinationIsolationRunResult;
  parser: string;
  cancelled: boolean;
  kind: string;
  hasRemainingSteps: boolean;
  at: number;
}): WorkOrderStepSettlementOutput {
  const { runResult, parser, cancelled, kind, hasRemainingSteps, at } = input;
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
    if (!hasRemainingSteps) {
      return {
        status: "succeeded",
        resultCode: null,
        summary: "退出码 0",
        workOrder: {
          status: "succeeded",
          waitingReason: null,
          resultJson: JSON.stringify({
            evidenceKind: kind === "check" ? "check_passed" : "diagnostic",
          }),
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
  if (runResult.exitCode === 78) {
    const rejectedExplicitly =
      runResult.stdout.includes("resource_rejected") ||
      runResult.stderr.includes("resource_rejected");
    if (rejectedExplicitly) {
      return {
        status: "waiting_resource",
        resultCode: "resource_rejected",
        summary: "退出码 78：明确资源拒绝，等待下一次 tick 重新准入",
        workOrder: {
          status: "waiting_resource",
          waitingReason: "resource_rejected",
          resultJson: JSON.stringify({ resultCode: "resource_rejected" }),
          finishedAt: null,
        },
      };
    }
    return {
      status: "needs_review",
      resultCode: "exit_78_unknown",
      summary: "退出码 78 但无明确拒绝原因，不重试",
      workOrder: {
        status: "needs_review",
        waitingReason: "exit_78_unknown",
        resultJson: JSON.stringify({ resultCode: "exit_78_unknown" }),
        finishedAt: at,
      },
    };
  }
  const workOrderResultCode = kind === "check" ? "check_failed" : "exit_nonzero";
  return {
    status: "failed",
    resultCode: "exit_nonzero",
    summary: `退出码 ${runResult.exitCode === null ? "null" : String(runResult.exitCode)}`,
    workOrder: {
      status: "failed",
      waitingReason: null,
      resultJson: JSON.stringify({ resultCode: workOrderResultCode }),
      finishedAt: at,
    },
  };
}
