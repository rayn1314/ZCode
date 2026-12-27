import type {
  CoordGetIntegrationInput,
  CoordGetIntegrationOutput,
  CoordResolveIntegrationConflictInput,
  CoordResolveIntegrationConflictOutput,
} from "@zcode/shared";
import { assertDelegatedGroup } from "#src/session-coordination/delegation-contracts.js";
import { CoordinationError } from "#src/session-coordination/errors.js";
import type { CoordinationIntegrationEngine } from "#src/session-coordination/integration-engine.js";
import type { CoordinationGroupRow } from "#src/session-coordination/repo.js";

export interface IntegrationToolCallContext {
  group: CoordinationGroupRow;
  callerSessionId: string;
  callId: string;
}

export interface IntegrationToolHandlerOptions {
  engine?: CoordinationIntegrationEngine;
  now: () => number;
}

export type IntegrationToolAudit = (
  ctx: IntegrationToolCallContext,
  toolName: string,
  args: unknown,
  rationale: string,
  resultCode: string,
  resultSummary: string,
) => Promise<void>;

export interface CoordinationIntegrationToolHandlers {
  getIntegration(
    ctx: IntegrationToolCallContext,
    input: CoordGetIntegrationInput,
  ): Promise<CoordGetIntegrationOutput>;
  resolveIntegrationConflict(
    ctx: IntegrationToolCallContext,
    input: CoordResolveIntegrationConflictInput,
  ): Promise<CoordResolveIntegrationConflictOutput>;
}

export function createIntegrationToolHandlers(
  options: IntegrationToolHandlerOptions,
  audit: IntegrationToolAudit,
): CoordinationIntegrationToolHandlers {
  function requireEngine(): CoordinationIntegrationEngine {
    if (!options.engine) {
      throw new CoordinationError("unavailable", "当前环境未开启集成计划");
    }
    return options.engine;
  }

  return {
    async getIntegration(ctx, input) {
      return requireEngine().getIntegration(ctx.group, input);
    },
    async resolveIntegrationConflict(ctx, input) {
      assertDelegatedGroup(ctx.group, "处理集成冲突");
      const engine = requireEngine();
      const result = await engine.resolveIntegrationConflict({
        group: ctx.group,
        callerSessionId: ctx.callerSessionId,
        rawInput: input,
      });
      await audit(
        ctx,
        "CoordResolveIntegrationConflict",
        {
          planId: input.planId,
          resolution: input.resolution,
          ...(input.note ? { note: input.note } : {}),
        },
        input.rationale,
        result.integration.status,
        `集成计划 ${input.planId} 冲突处理结果 ${input.resolution}，当前状态 ${result.integration.status}`,
      );
      return result;
    },
  };
}
