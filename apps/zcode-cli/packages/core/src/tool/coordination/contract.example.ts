import type { CoordinationToolName, LeaderToolPolicyDecision } from "./contract.js";

/** 最小契约示例：Coord* 工具恒放行；非白名单工具与 Bash 由护栏按 fail-closed 拒绝。 */
export const coordinationToolContractExample: {
  readonly allowedTool: CoordinationToolName;
  readonly decision: LeaderToolPolicyDecision;
} = {
  allowedTool: "CoordGetOverview",
  decision: { decision: "allow" },
};
