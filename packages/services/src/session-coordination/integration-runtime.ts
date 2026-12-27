import type { CoordinationIntegrationEngine } from "#src/session-coordination/integration-engine.js";
import type { CoordinationGroupRow } from "#src/session-coordination/repo.js";

export interface CoordinationIntegrationRuntimeOptions {
  engine: CoordinationIntegrationEngine;
  isLeaseHeld?: (groupId: string) => Promise<boolean>;
  logger?: {
    debug?(message: string, data?: unknown): void;
    warn?(message: string, data?: unknown): void;
  };
}

export interface CoordinationIntegrationRuntime {
  tickGroup(group: CoordinationGroupRow, at: number): Promise<void>;
}

/** 集成运行时：只在当前 Host 持有组租约时推进计划与候选（纯只读判断 + 引擎事务写）。 */
export function createIntegrationRuntime(
  options: CoordinationIntegrationRuntimeOptions,
): CoordinationIntegrationRuntime {
  return {
    async tickGroup(group, at) {
      if (options.isLeaseHeld && !(await options.isLeaseHeld(group.groupId))) return;
      try {
        await options.engine.tickGroup(group, at);
      } catch (error) {
        options.logger?.warn?.("统筹：集成计划 tick 失败", error);
      }
    },
  };
}
