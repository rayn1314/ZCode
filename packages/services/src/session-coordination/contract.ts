import { z } from "zod";
import { ServiceChannels } from "@zcode/shared";
import { createServiceDescriptor } from "#src/descriptors.js";
import type { CoordinationInboxCard } from "@zcode/shared";

export const coordinationGroupPublicSchema = z.strictObject({
  groupId: z.string(),
  title: z.string(),
  workspaceKey: z.string(),
  workspacePath: z.string(),
  workspaceIdentity: z.string().optional(),
  enabled: z.boolean(),
  leaderSessionId: z.string().nullable(),
  policy: z.record(z.string(), z.unknown()),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type CoordinationGroupPublic = z.infer<typeof coordinationGroupPublicSchema>;

export const coordinationMemberPublicSchema = z.strictObject({
  groupId: z.string(),
  sessionId: z.string(),
  batchLabel: z.string().optional(),
  branchName: z.string().optional(),
  worktreePath: z.string().optional(),
  ownedPaths: z.array(z.string()),
  notifyOnComplete: z.boolean(),
  enabled: z.boolean(),
  lastPhase: z.string().optional(),
  lastOutcome: z.string().optional(),
  lastSeenAt: z.number().optional(),
});
export type CoordinationMemberPublic = z.infer<typeof coordinationMemberPublicSchema>;

export const coordinationRequestPublicSchema = z.strictObject({
  requestId: z.string(),
  groupId: z.string(),
  target: z.enum(["leader", "human"]),
  kind: z.string(),
  category: z.string().optional(),
  severity: z.enum(["info", "warn", "critical"]),
  sessionId: z.string().optional(),
  title: z.string(),
  payload: z.unknown(),
  status: z.string(),
  resolutionKind: z.string().optional(),
  resolutionNote: z.string().optional(),
  deferExpiresAt: z.number().optional(),
  deliveryStatus: z.string(),
  firstDispatchedAt: z.number().optional(),
  dispatchedAt: z.number().optional(),
  reminderCount: z.number().int().nonnegative(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type CoordinationRequestPublic = z.infer<typeof coordinationRequestPublicSchema>;

const rationaleSchema = z.string().trim().max(500).optional();

export const createGroupInputSchema = z.strictObject({
  title: z.string().trim().min(1).max(200),
  workspaceKey: z.string().trim().min(1).max(4096),
  workspacePath: z.string().trim().min(1).max(4096),
  workspaceIdentity: z.string().trim().min(1).max(4096).optional(),
  leaderSessionId: z.string().trim().min(1).max(4096).optional(),
  modelSelection: z.unknown().optional(),
  mode: z.string().optional(),
  policy: z.unknown().optional(),
  rationale: rationaleSchema,
});

export const updateGroupInputSchema = z.strictObject({
  groupId: z.string().min(1),
  title: z.string().trim().min(1).max(200).optional(),
  policy: z.unknown().optional(),
  enabled: z.boolean().optional(),
  rationale: rationaleSchema,
});

export const reassignLeaderInputSchema = z.strictObject({
  groupId: z.string().min(1),
  leaderSessionId: z.string().trim().min(1).max(4096).optional(),
  modelSelection: z.unknown().optional(),
  mode: z.string().optional(),
  rationale: rationaleSchema,
});

export const deleteGroupInputSchema = z.strictObject({
  groupId: z.string().min(1),
  rationale: rationaleSchema,
});

export const upsertMemberInputSchema = z.strictObject({
  groupId: z.string().min(1),
  sessionId: z.string().min(1),
  batchLabel: z.string().max(100).optional(),
  branchName: z.string().max(200).nullable().optional(),
  worktreePath: z.string().max(1_000).nullable().optional(),
  ownedPaths: z.array(z.string().max(500)).max(100).nullable().optional(),
  notifyOnComplete: z.boolean().optional(),
  enabled: z.boolean().optional(),
  rationale: rationaleSchema,
});

export const removeMemberInputSchema = z.strictObject({
  groupId: z.string().min(1),
  sessionId: z.string().min(1),
  rationale: rationaleSchema,
});

export const listMembersInputSchema = z.strictObject({ groupId: z.string().min(1) });

export const getOverviewInputSchema = z.strictObject({
  groupId: z.string().min(1).optional(),
});

export const listInboxInputSchema = z.strictObject({
  groupId: z.string().min(1),
  cursor: z.string().min(1).max(500).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const listRequestsInputSchema = z.strictObject({
  groupId: z.string().min(1).optional(),
  target: z.enum(["leader", "human"]).optional(),
  status: z.string().max(100).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

export const closeHumanRequestInputSchema = z.strictObject({
  requestId: z.string().min(1),
  rationale: z.string().trim().max(500).optional(),
});

// ── recipe（方案 §8.1：P1 仅 Repo 读写与参数校验，P2 起暴露人类管理 RPC） ──
// 注册表只存预定义 Zod schema，不在 DB 里存可执行代码；跨字段规则（如 memberCommitRanges
// 的 key 必须属于 memberIds）由 P2 执行器按业务上下文校验。名称后缀 `?` 表示该参数可选。
const HEX_SHA_40 = /^[0-9a-f]{40}$/u;
const GIT_REFNAME = /^[0-9A-Za-z][0-9A-Za-z._/-]{0,100}$/u;
const TARGET_TEST_FILE = /^[A-Za-z0-9_./@+-]+\.(?:test|spec)\.(?:ts|tsx)$/u;

export const coordinationRecipeParamValidatorRegistry = {
  baseCommitSha: z.string().regex(HEX_SHA_40),
  baseRef: z
    .string()
    .regex(GIT_REFNAME)
    .refine((value) => !value.includes(".."), "baseRef 不能包含 .."),
  memberIds: z.array(z.string().min(1)).min(1).max(10),
  memberCommitRanges: z.record(
    z.string().min(1),
    z.string().regex(/^[0-9a-f]{40}\.\.[0-9a-f]{40}$/u),
  ),
  artifactChecks: z.boolean(),
  failureRouting: z.enum(["leader_review", "auto_distribute"]),
  sessionId: z.string().min(1).max(4096),
  targetTestFiles: z
    .array(z.string().min(1))
    .min(1)
    .refine(
      (files) =>
        files.every(
          (file) => TARGET_TEST_FILE.test(file) && !file.includes("..") && !file.startsWith("-"),
        ),
      "targetTestFiles 含非法测试文件路径",
    ),
  mainWorktreePath: z.string().min(1),
  branchSessionPairs: z
    .array(z.strictObject({ sessionId: z.string().min(1), branch: z.string().min(1) }))
    .min(1),
} as const satisfies Record<string, z.ZodType>;

export type CoordinationRecipeParamValidatorName =
  keyof typeof coordinationRecipeParamValidatorRegistry;

function isRecipeParamValidatorSpec(value: string): boolean {
  const name = value.endsWith("?") ? value.slice(0, -1) : value;
  return Object.prototype.hasOwnProperty.call(coordinationRecipeParamValidatorRegistry, name);
}

/** DB 中 param_schema_json 的形状：参数名 → 注册表校验器名（可带 `?` 表示可选）。 */
export const coordinationRecipeParamSchemaSchema = z.record(
  z.string().min(1),
  z.string().refine(isRecipeParamValidatorSpec, "未知的 recipe 参数校验器名称"),
);
export type CoordinationRecipeParamSchema = Record<string, string>;

/** 纯函数：按声明的校验器名取 Zod schema 校验工单参数，不执行任何 DB 中的代码。 */
export function validateCoordinationRecipeParams(
  paramSchema: unknown,
  params: unknown,
):
  | { ok: true; params: Record<string, unknown> }
  | { ok: false; reason: "invalid_param_schema" | "invalid_params"; message: string } {
  const declared = coordinationRecipeParamSchemaSchema.safeParse(paramSchema);
  if (!declared.success) {
    return { ok: false, reason: "invalid_param_schema", message: "配方参数声明含未知校验器" };
  }
  const shape: Record<string, z.ZodType> = {};
  for (const [key, spec] of Object.entries(declared.data)) {
    const optional = key.endsWith("?") || spec.endsWith("?");
    const fieldName = key.endsWith("?") ? key.slice(0, -1) : key;
    const name = (
      spec.endsWith("?") ? spec.slice(0, -1) : spec
    ) as CoordinationRecipeParamValidatorName;
    const validator = coordinationRecipeParamValidatorRegistry[name]!;
    shape[fieldName] = optional ? validator.optional() : validator;
  }
  const parsed = z.strictObject(shape).safeParse(params);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join(".") || "params";
    return { ok: false, reason: "invalid_params", message: `工单参数不符合配方声明：${field}` };
  }
  return { ok: true, params: parsed.data };
}

export const coordinationUpsertRecipeInputSchema = z.strictObject({
  recipeId: z.string().min(1),
  kind: z.enum(["gate_batch", "verify_session", "merge_batch"]),
  workspaceKey: z.string(),
  displayName: z.string(),
  // P1 只校验 argv 数组形状；shell 元字符与占位符白名单由 P2 执行器负责。
  argvTemplate: z.array(z.string()).min(1),
  artifactSteps: z.array(z.array(z.string())).nullable().optional(),
  cwdTemplate: z.string().min(1),
  paramSchema: z.record(z.string(), z.unknown()).default({}),
  // 测试/closure 类配方统一 2h；当前三种 kind 均走该默认超时。
  timeoutMs: z.number().int().positive().default(7_200_000),
  env: z
    .strictObject({
      unsetEnv: z.array(z.string()).optional(),
      setEnv: z.record(z.string(), z.string()).optional(),
    })
    .nullable()
    .optional(),
  resultParser: z.enum(["exit_code", "luosheng-gate-runs"]).default("exit_code"),
  enabled: z.boolean().default(true),
  createdBy: z.string().min(1).default("human"),
  now: z.number().int().positive().optional(),
});
/** 调用方入参类型：带 `.default()` 的字段可省略；解析后类型由 `z.output` 给出。 */
export type CoordinationUpsertRecipeInput = z.input<typeof coordinationUpsertRecipeInputSchema>;
export type CoordinationUpsertRecipeParsed = z.output<typeof coordinationUpsertRecipeInputSchema>;

export interface CoordinationGroupOverview extends CoordinationGroupPublic {
  memberCount: number;
  unreadInboxCount: number;
  openLeaderRequestCount: number;
  deferredLeaderRequestCount: number;
  openHumanRequestCount: number;
}

export interface ISessionCoordinationService {
  createGroup(input: z.infer<typeof createGroupInputSchema>): Promise<{
    group: CoordinationGroupPublic;
    leaderSessionId: string;
    warning?: "coordination_disabled_globally";
  }>;
  listGroups(): Promise<{ groups: CoordinationGroupPublic[] }>;
  updateGroup(
    input: z.infer<typeof updateGroupInputSchema>,
  ): Promise<{ group: CoordinationGroupPublic }>;
  reassignLeader(
    input: z.infer<typeof reassignLeaderInputSchema>,
  ): Promise<{ group: CoordinationGroupPublic; leaderSessionId: string }>;
  deleteGroup(input: z.infer<typeof deleteGroupInputSchema>): Promise<{ deleted: boolean }>;
  upsertMember(
    input: z.infer<typeof upsertMemberInputSchema>,
  ): Promise<{ member: CoordinationMemberPublic }>;
  removeMember(input: z.infer<typeof removeMemberInputSchema>): Promise<{ removed: boolean }>;
  listMembers(
    input: z.infer<typeof listMembersInputSchema>,
  ): Promise<{ members: CoordinationMemberPublic[] }>;
  getOverview(
    input: z.infer<typeof getOverviewInputSchema>,
  ): Promise<{ groups: CoordinationGroupOverview[] }>;
  listInbox(
    input: z.infer<typeof listInboxInputSchema>,
  ): Promise<{ cards: CoordinationInboxCard[]; nextCursor?: string }>;
  listRequests(
    input: z.infer<typeof listRequestsInputSchema>,
  ): Promise<{ requests: CoordinationRequestPublic[] }>;
  closeHumanRequest(
    input: z.infer<typeof closeHumanRequestInputSchema>,
  ): Promise<{ request: CoordinationRequestPublic }>;
}

export const ISessionCoordinationService = createServiceDescriptor<ISessionCoordinationService>(
  ServiceChannels.SessionCoordination,
);
