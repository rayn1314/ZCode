import type {
  CoordGetWorkOrderInput,
  CoordGetWorkOrderOutput,
  CoordRequestWorkOrderInput,
  CoordRequestWorkOrderOutput,
} from "@zcode/shared";
import { assertDelegatedGroup } from "#src/session-coordination/delegation-contracts.js";
import { CoordinationError } from "#src/session-coordination/errors.js";
import type { CoordinationGroupRow } from "#src/session-coordination/repo.js";
import type { CoordinationWorkOrderEngine } from "#src/session-coordination/work-order-engine.js";

export interface WorkOrderToolCallContext {
  group: CoordinationGroupRow;
  callerSessionId: string;
  callId: string;
}

export interface WorkOrderToolHandlerOptions {
  engine?: CoordinationWorkOrderEngine;
  now: () => number;
}

export type WorkOrderToolAudit = (
  ctx: WorkOrderToolCallContext,
  toolName: string,
  args: unknown,
  rationale: string,
  resultCode: string,
  resultSummary: string,
) => Promise<void>;

export interface CoordinationWorkOrderToolHandlers {
  requestWorkOrder(
    ctx: WorkOrderToolCallContext,
    input: CoordRequestWorkOrderInput,
  ): Promise<CoordRequestWorkOrderOutput>;
  getWorkOrder(
    ctx: WorkOrderToolCallContext,
    input: CoordGetWorkOrderInput,
  ): Promise<CoordGetWorkOrderOutput>;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** 组长工具入口：CoordRequestWorkOrder 只负责入队，实际执行由 tick 推进。 */
export function createWorkOrderToolHandlers(
  options: WorkOrderToolHandlerOptions,
  audit: WorkOrderToolAudit,
): CoordinationWorkOrderToolHandlers {
  function requireEngine(): CoordinationWorkOrderEngine {
    if (!options.engine) {
      throw new CoordinationError("unavailable", "当前环境未开启隔离执行，只能协调");
    }
    return options.engine;
  }

  return {
    async requestWorkOrder(ctx, input) {
      assertDelegatedGroup(ctx.group, "请求执行工单");
      if (ctx.group.pausedAt !== null) {
        throw new CoordinationError("conflict", "圆桌已暂停调度，不能请求工单");
      }
      const engine = requireEngine();
      const result = await engine.requestWorkOrder({
        group: ctx.group,
        callerSessionId: ctx.callerSessionId,
        callId: ctx.callId,
        input,
      });
      await audit(
        ctx,
        "CoordRequestWorkOrder",
        {
          kind: input.kind,
          title: input.title,
          ...(input.kind === "command"
            ? {
                argvPreview: truncate((input.argv ?? []).join(" "), 200),
                cwd: input.cwd ?? ".",
              }
            : { checkId: input.checkId }),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          idempotencyKey: input.idempotencyKey,
        },
        input.rationale,
        result.status,
        `工单 ${result.workOrderId}（${result.kind}）已记录，状态 ${result.status}`,
      );
      return result;
    },

    async getWorkOrder(ctx, input) {
      const engine = requireEngine();
      return engine.getWorkOrders(ctx.group, input);
    },
  };
}
