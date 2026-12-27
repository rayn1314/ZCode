import { z } from "zod";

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
