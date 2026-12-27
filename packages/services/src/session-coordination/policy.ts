import { z } from "zod";

/** 组级防风暴参数默认值；组策略 JSON 只能收紧（不得放大）。 */
export interface CoordinationPolicy {
  dispatchCoalesceMs: number;
  maxOpenLeaderRequests: number;
  maxCriticalBacklogForHuman: number;
  memberSendCooldownMs: number;
  memberSendHourlyMax: number;
  guideHourlyMax: number;
  ackReminderAfterMs: number;
  ackReminderCriticalAfterMs: number;
  ackEscalateHumanAfterMs: number;
  ackEscalateCriticalAfterMs: number;
  permissionWaitMs: number;
  userInputWaitMs: number;
  modelRetryStallMs: number;
  deferredMaxMs: number;
  batchResendFailureEscalateMs: number;
  /** B 阶段：单桌成员总数上限（含预留与人工成员）；默认 8，只能收紧。 */
  maxMembers: number;
  /** B 阶段：统筹自主新建（origin='leader'）成员数上限；默认 4，只能收紧。 */
  maxAutoCreatedMembers: number;
  /** C 阶段：执行资源池容量（默认 heavy: 1，范围 1..4）。 */
  resourcePools: { heavy: number };
  /** C 阶段：单个工单最多步骤数；默认 20，只能收紧。 */
  maxWorkOrderSteps: number;
  /** C 阶段：单步骤超时毫秒数；默认 30 分钟，上限 2 小时。 */
  workOrderStepTimeoutMs: number;
  /** D2：同一失败链自动返修次数上限；默认 2，只能收紧。 */
  maxReworkAttempts: number;
  /** D2：单个集成计划允许的输入提交数上限；默认 20，只能收紧。 */
  maxIntegrationInputs: number;
}

export const DEFAULT_COORDINATION_POLICY: CoordinationPolicy = {
  dispatchCoalesceMs: 20_000,
  maxOpenLeaderRequests: 20,
  maxCriticalBacklogForHuman: 10,
  memberSendCooldownMs: 30_000,
  memberSendHourlyMax: 12,
  guideHourlyMax: 3,
  ackReminderAfterMs: 10 * 60_000,
  ackReminderCriticalAfterMs: 5 * 60_000,
  ackEscalateHumanAfterMs: 20 * 60_000,
  ackEscalateCriticalAfterMs: 10 * 60_000,
  permissionWaitMs: 5 * 60_000,
  userInputWaitMs: 10 * 60_000,
  modelRetryStallMs: 5 * 60_000,
  deferredMaxMs: 2 * 60 * 60_000,
  batchResendFailureEscalateMs: 5 * 60_000,
  maxMembers: 8,
  maxAutoCreatedMembers: 4,
  resourcePools: { heavy: 1 },
  maxWorkOrderSteps: 20,
  workOrderStepTimeoutMs: 1_800_000,
  maxReworkAttempts: 2,
  maxIntegrationInputs: 20,
};

const nonNegativeInt = z.number().int().nonnegative();

export const coordinationPolicyOverridesSchema = z.strictObject({
  dispatchCoalesceMs: z
    .number()
    .int()
    .min(1_000)
    .max(DEFAULT_COORDINATION_POLICY.dispatchCoalesceMs)
    .optional(),
  maxOpenLeaderRequests: z
    .number()
    .int()
    .min(1)
    .max(DEFAULT_COORDINATION_POLICY.maxOpenLeaderRequests)
    .optional(),
  maxCriticalBacklogForHuman: z
    .number()
    .int()
    .min(1)
    .max(DEFAULT_COORDINATION_POLICY.maxCriticalBacklogForHuman)
    .optional(),
  memberSendCooldownMs: z
    .number()
    .int()
    .min(1_000)
    .max(DEFAULT_COORDINATION_POLICY.memberSendCooldownMs)
    .optional(),
  memberSendHourlyMax: z
    .number()
    .int()
    .min(1)
    .max(DEFAULT_COORDINATION_POLICY.memberSendHourlyMax)
    .optional(),
  guideHourlyMax: z
    .number()
    .int()
    .min(0)
    .max(DEFAULT_COORDINATION_POLICY.guideHourlyMax)
    .optional(),
  ackReminderAfterMs: nonNegativeInt
    .min(30_000)
    .max(DEFAULT_COORDINATION_POLICY.ackReminderAfterMs)
    .optional(),
  ackReminderCriticalAfterMs: nonNegativeInt
    .min(30_000)
    .max(DEFAULT_COORDINATION_POLICY.ackReminderCriticalAfterMs)
    .optional(),
  ackEscalateHumanAfterMs: nonNegativeInt
    .min(60_000)
    .max(DEFAULT_COORDINATION_POLICY.ackEscalateHumanAfterMs)
    .optional(),
  ackEscalateCriticalAfterMs: nonNegativeInt
    .min(60_000)
    .max(DEFAULT_COORDINATION_POLICY.ackEscalateCriticalAfterMs)
    .optional(),
  permissionWaitMs: nonNegativeInt
    .min(60_000)
    .max(DEFAULT_COORDINATION_POLICY.permissionWaitMs)
    .optional(),
  userInputWaitMs: nonNegativeInt
    .min(60_000)
    .max(DEFAULT_COORDINATION_POLICY.userInputWaitMs)
    .optional(),
  modelRetryStallMs: nonNegativeInt
    .min(60_000)
    .max(DEFAULT_COORDINATION_POLICY.modelRetryStallMs)
    .optional(),
  deferredMaxMs: nonNegativeInt
    .min(60_000)
    .max(DEFAULT_COORDINATION_POLICY.deferredMaxMs)
    .optional(),
  batchResendFailureEscalateMs: nonNegativeInt
    .min(60_000)
    .max(DEFAULT_COORDINATION_POLICY.batchResendFailureEscalateMs)
    .optional(),
  maxMembers: z.number().int().min(1).max(DEFAULT_COORDINATION_POLICY.maxMembers).optional(),
  maxAutoCreatedMembers: z
    .number()
    .int()
    .min(0)
    .max(DEFAULT_COORDINATION_POLICY.maxAutoCreatedMembers)
    .optional(),
  // C 阶段资源池容量按规格允许 1..4；其余 C 参数只能收紧。
  resourcePools: z
    .strictObject({
      heavy: z.number().int().min(1).max(4),
    })
    .optional(),
  maxWorkOrderSteps: z
    .number()
    .int()
    .min(1)
    .max(DEFAULT_COORDINATION_POLICY.maxWorkOrderSteps)
    .optional(),
  workOrderStepTimeoutMs: z.number().int().min(1_000).max(7_200_000).optional(),
  maxReworkAttempts: z.number().int().min(0).max(3).optional(),
  maxIntegrationInputs: z
    .number()
    .int()
    .min(1)
    .max(DEFAULT_COORDINATION_POLICY.maxIntegrationInputs)
    .optional(),
});
export type CoordinationPolicyOverrides = z.infer<typeof coordinationPolicyOverridesSchema>;

export function validateCoordinationPolicy(input: unknown): CoordinationPolicyOverrides {
  return coordinationPolicyOverridesSchema.parse(input ?? {});
}

function defaultCoordinationPolicy(): CoordinationPolicy {
  return {
    ...DEFAULT_COORDINATION_POLICY,
    resourcePools: { ...DEFAULT_COORDINATION_POLICY.resourcePools },
  };
}

export function resolveCoordinationPolicy(raw: string | null | undefined): CoordinationPolicy {
  if (!raw) return defaultCoordinationPolicy();
  try {
    const parsed = coordinationPolicyOverridesSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return defaultCoordinationPolicy();
    return {
      ...DEFAULT_COORDINATION_POLICY,
      ...parsed.data,
      resourcePools: {
        heavy: parsed.data.resourcePools?.heavy ?? DEFAULT_COORDINATION_POLICY.resourcePools.heavy,
      },
    };
  } catch {
    return defaultCoordinationPolicy();
  }
}
