import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { CoordinationError } from "#src/session-coordination/errors.js";
import {
  WORK_ORDER_CHECK_CONFIG_MAX_CHECKS,
  WORK_ORDER_CHECK_CONFIG_MAX_TIMEOUT_MS,
  WORK_ORDER_CHECK_CONFIG_RELATIVE_PATH,
  isSafeRelativeWorkOrderCwd,
  type CoordinationCheckConfigParsed,
  type CoordinationCheckConfigStatus,
  type CoordinationCheckDefinition,
} from "#src/session-coordination/execution-contracts.js";
import { stableStringify } from "#src/session-coordination/execution-contracts.js";
import {
  coordinationSha256Hex,
  type CoordinationCheckConfigRow,
  type CoordinationGroupRow,
  type CoordinationRepo,
} from "#src/session-coordination/repo.js";

const DEFAULT_CHECK_TIMEOUT_MS = 1_800_000;

const checkDefinitionSchema = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/, "检查 id 只能包含字母、数字、下划线和连字符"),
  title: z.string().trim().min(1).max(200),
  argv: z
    .array(
      z
        .string()
        .min(1)
        .max(2000)
        .refine((item) => !item.includes("\0"), "argv 参数不能包含 NUL 字符"),
    )
    .min(1)
    .max(50),
  cwd: z
    .string()
    .min(1)
    .max(4096)
    .refine(isSafeRelativeWorkOrderCwd, "cwd 必须是受管副本内的相对路径")
    .optional(),
  timeoutMs: z.number().int().min(1).max(WORK_ORDER_CHECK_CONFIG_MAX_TIMEOUT_MS).optional(),
  // 兼容旧结果解析器声明：未实现的值不会结算为通过，运行时按 parser_unsupported 处理。
  resultParser: z.string().min(1).max(100).optional(),
  // D 阶段：落地后是否在目标工作树复跑该检查（缺省 false；只有随批准配置固定后才生效）。
  postMerge: z.boolean().optional(),
});

const checkConfigFileSchema = z
  .strictObject({
    version: z.literal(1),
    checks: z.array(checkDefinitionSchema).min(1).max(WORK_ORDER_CHECK_CONFIG_MAX_CHECKS),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.checks.forEach((check, index) => {
      if (seen.has(check.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["checks", index, "id"],
          message: `检查 id 重复：${check.id}`,
        });
      }
      seen.add(check.id);
    });
  });

export interface CheckConfigInspection {
  configPath: string;
  configured: boolean;
  valid: boolean;
  currentVersion?: string;
  canonicalJson?: string;
  parsed?: CoordinationCheckConfigParsed;
  checks: Array<{ id: string; title: string }>;
  error?: string;
}

export interface CheckConfigStatusResult {
  status: CoordinationCheckConfigStatus;
  inspection: CheckConfigInspection;
  approvedRow: CoordinationCheckConfigRow | null;
}

/** 检查配置文件路径固定在项目工作区根下，模型没有传入路径的入口。 */
export function checkConfigPathForWorkspace(workspacePath: string): string {
  return path.join(workspacePath, WORK_ORDER_CHECK_CONFIG_RELATIVE_PATH);
}

function normalizeParsed(
  raw: z.infer<typeof checkConfigFileSchema>,
): CoordinationCheckConfigParsed {
  return {
    version: 1,
    checks: raw.checks.map((check) => {
      const definition: CoordinationCheckDefinition = {
        id: check.id,
        title: check.title,
        argv: [...check.argv],
        cwd: check.cwd ?? ".",
        timeoutMs: check.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
        ...(check.resultParser ? { resultParser: check.resultParser } : {}),
        ...(check.postMerge ? { postMerge: true } : {}),
      };
      return definition;
    }),
  };
}

/** 解析并严格校验检查配置文本；非法 JSON 或未知字段都返回统一失败结果。 */
export function parseCheckConfigJson(rawText: string):
  | {
      ok: true;
      parsed: CoordinationCheckConfigParsed;
      canonicalJson: string;
      version: string;
    }
  | { ok: false; error: string } {
  let json: unknown;
  try {
    json = JSON.parse(rawText);
  } catch {
    return { ok: false, error: "检查配置不是合法 JSON" };
  }
  const parsed = checkConfigFileSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      error: issue ? `${issue.path.join(".") || "config"} ${issue.message}` : "检查配置格式不合法",
    };
  }
  const normalized = normalizeParsed(parsed.data);
  const canonicalJson = stableStringify(normalized);
  return {
    ok: true,
    parsed: normalized,
    canonicalJson,
    version: coordinationSha256Hex(canonicalJson),
  };
}

/** 读取实时配置文件；读取失败/不存在按未配置处理，解析/校验失败按已配置但无效处理。 */
export async function inspectCheckConfigFile(
  workspacePath: string,
): Promise<CheckConfigInspection> {
  const configPath = checkConfigPathForWorkspace(workspacePath);
  let rawText: string;
  try {
    rawText = await readFile(configPath, "utf8");
  } catch {
    return {
      configPath,
      configured: false,
      valid: false,
      checks: [],
    };
  }
  const parsed = parseCheckConfigJson(rawText);
  if (!parsed.ok) {
    return {
      configPath,
      configured: true,
      valid: false,
      checks: [],
      error: parsed.error,
    };
  }
  return {
    configPath,
    configured: true,
    valid: true,
    currentVersion: parsed.version,
    canonicalJson: parsed.canonicalJson,
    parsed: parsed.parsed,
    checks: parsed.parsed.checks.map((check) => ({ id: check.id, title: check.title })),
  };
}

/** 组合实时文件与已批准版本，得到 UI/能力探测使用门禁状态。 */
export async function getCheckConfigStatusForGroup(input: {
  repo: CoordinationRepo;
  group: CoordinationGroupRow;
}): Promise<CheckConfigStatusResult> {
  const inspection = await inspectCheckConfigFile(input.group.workspacePath);
  const approvedRow = await input.repo.getCheckConfig(input.group.workspaceKey);
  const approved =
    inspection.configured &&
    inspection.valid &&
    inspection.currentVersion !== undefined &&
    approvedRow !== null &&
    approvedRow.configVersion === inspection.currentVersion;
  const pendingApproval = inspection.configured && inspection.valid && !approved;
  const status: CoordinationCheckConfigStatus = {
    configured: inspection.configured,
    valid: inspection.valid,
    ...(inspection.currentVersion ? { currentVersion: inspection.currentVersion } : {}),
    ...(approvedRow ? { approvedVersion: approvedRow.configVersion } : {}),
    approved,
    pendingApproval,
    checks: inspection.checks,
  };
  return { status, inspection, approvedRow };
}

/** 仅人类管理接口调用：版本必须等于当前文件版本，批准结果落 coord_check_configs。 */
export async function approveCheckConfigForGroup(input: {
  repo: CoordinationRepo;
  group: CoordinationGroupRow;
  version: string;
  now: number;
  rationale?: string;
}): Promise<CoordinationCheckConfigStatus> {
  const current = await getCheckConfigStatusForGroup({
    repo: input.repo,
    group: input.group,
  });
  if (!current.status.configured) {
    throw new CoordinationError("conflict", "缺少验收规则");
  }
  if (!current.status.valid || !current.inspection.canonicalJson) {
    throw new CoordinationError("conflict", "检查配置无效");
  }
  if (current.status.currentVersion !== input.version) {
    throw new CoordinationError("conflict", "配置已变化，请刷新后重新复核");
  }
  await input.repo.upsertCheckConfig({
    workspaceKey: input.group.workspaceKey,
    configPath: current.inspection.configPath,
    configVersion: input.version,
    configJson: current.inspection.canonicalJson,
    approvedBy: "human",
    approvedAt: input.now,
    approvedGroupId: input.group.groupId,
    approvalRationale: input.rationale ?? null,
  });
  const updated = await getCheckConfigStatusForGroup({
    repo: input.repo,
    group: input.group,
  });
  return updated.status;
}
