import type { CoordinationIsolationProbe } from "@zcode/shared";
import type { CoordinationGroupRow } from "#src/session-coordination/repo.js";

export interface CoordinationCapabilityInput {
  coordinationEnabled: boolean;
  probe: CoordinationIsolationProbe;
  group?: Pick<CoordinationGroupRow, "mode"> | null;
  /** 受管副本记录明确缺失（status='missing'）；未创建过不算缺失。 */
  workspaceMissing?: boolean;
}

export interface CoordinationCapabilities {
  /** 全局能力（无组上下文）：总开关与隔离探针都可用。 */
  baseExecutionAvailable: boolean;
  /** 组级能力：全局可用且组为 delegated（advisory 仅建议，不执行）。 */
  groupExecutionAvailable: boolean;
  /** 组快照在组级能力上再排除受管副本明确缺失。 */
  snapshotExecutionAvailable: boolean;
  /** D 阶段：集成能力冻结为组级执行能力。 */
  integrationAvailable: boolean;
}

/** 全局能力、组快照与 bridgeResolve 共用的唯一能力口径。 */
export function computeCoordinationCapabilities(
  input: CoordinationCapabilityInput,
): CoordinationCapabilities {
  const base = input.coordinationEnabled && input.probe.available;
  const group = input.group ? base && input.group.mode === "delegated" : base;
  return {
    baseExecutionAvailable: base,
    groupExecutionAvailable: group,
    snapshotExecutionAvailable: group && input.workspaceMissing !== true,
    integrationAvailable: group,
  };
}

/**
 * 圆桌默认常开；只有显式配置或环境变量 0/false 才关闭。
 * 环境变量保留为线上紧急制动，不再作为用户首次使用的前置开关。
 */
export function resolveCoordinationEnabled(
  configured: boolean | undefined,
  env: { ZCODE_COORDINATION_ENABLED?: string } = process.env,
): boolean {
  if (typeof configured === "boolean") return configured;
  const raw = env.ZCODE_COORDINATION_ENABLED?.trim().toLowerCase();
  return raw !== "0" && raw !== "false";
}
