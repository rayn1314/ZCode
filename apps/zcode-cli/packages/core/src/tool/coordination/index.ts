import { z } from "zod";
import {
  coordAckRequestInputSchema,
  coordAckRequestResultSchema,
  coordEscalateHumanInputSchema,
  coordEscalateHumanResultSchema,
  coordGetOverviewInputSchema,
  coordGetOverviewResultSchema,
  coordReadInboxInputSchema,
  coordReadInboxResultSchema,
  coordReadMemberInputSchema,
  coordReadMemberResultSchema,
  coordRetryMemberInputSchema,
  coordSendMemberInputSchema,
  coordSendResultSchema,
  coordUpdateMemberInputSchema,
  coordUpdateMemberResultSchema,
  type CoordinationControlMethods,
  type CoordinationTrustedContext,
} from "@zcode/shared";
import type { ToolEntry, ToolExecutionContext } from "../types.js";

const OUTPUT_BYTES = 32_768;
const TOOL_TIMEOUT_MS = 30_000;

export class CoordinationToolError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "CoordinationToolError";
    this.code = code;
  }
}

export function requireCoordination(context: ToolExecutionContext): {
  control: CoordinationControlMethods;
  trusted: CoordinationTrustedContext;
} {
  if (!context.coordination || context.runtimeScope === "subagent") {
    throw new CoordinationToolError(
      "forbidden",
      "跨会话统筹只对非子代理根会话开放；当前执行上下文没有协调桥。",
    );
  }
  const base = context.coordination.context();
  if (base.rootSession.sessionId !== context.sessionId) {
    throw new CoordinationToolError("forbidden", "协调桥根会话与当前执行会话不一致。");
  }
  return {
    control: context.coordination.control,
    trusted: {
      ...base,
      signal: context.abortSignal,
      traceId: context.traceId,
      turnId: context.traceContext?.turnId ?? context.turnId,
      toolCallId: context.toolCallId,
    },
  };
}

type Definition = {
  name: string;
  method: keyof CoordinationControlMethods;
  hint: string;
  description: string;
  input: z.ZodType;
  output: z.ZodType;
  readOnly?: boolean;
};

const definitions: Definition[] = [
  {
    name: "CoordGetOverview",
    method: "getOverview",
    hint: "查看本组统筹全局与未闭合请求",
    description:
      "冷启动/巡查入口：返回组章程与授权边界摘要、当前组长、组员状态、未读知会数、未闭合处置/人类升级计数。只读。",
    input: coordGetOverviewInputSchema,
    output: coordGetOverviewResultSchema,
    readOnly: true,
  },
  {
    name: "CoordReadInbox",
    method: "readInbox",
    hint: "读取本组知会卡",
    description:
      "读取本组未读知会卡与最近 1 小时内已投递卡；不会触发新轮次。limit 默认 20、最大 50。",
    input: coordReadInboxInputSchema,
    output: coordReadInboxResultSchema,
    readOnly: true,
  },
  {
    name: "CoordReadMember",
    method: "readMember",
    hint: "诊断单个组员",
    description:
      "读取组员 phase/outcome、最近错误、权限/提问计数，并在已登记 worktree 跑固定安全 argv 的只读 git 探针（status/diff --stat）。探针失败只标记 probeSkipped。",
    input: coordReadMemberInputSchema,
    output: coordReadMemberResultSchema,
    readOnly: true,
  },
  {
    name: "CoordAckRequest",
    method: "ackRequest",
    hint: "回执处置请求",
    description:
      "批量回执本组未闭合处置请求：resolved/delegated/needs_human/deferred。needs_human 会创建人类升级单；deferred 有 2 小时硬上限。",
    input: coordAckRequestInputSchema,
    output: coordAckRequestResultSchema,
  },
  {
    name: "CoordSendMember",
    method: "sendMember",
    hint: "向组员发消息",
    description:
      "向本组组员发消息，默认 queue；冷却 30s、每小时 12 次、guide 每小时 3 次。配额预扣失败直接 rate_limited，发送失败不回退。",
    input: coordSendMemberInputSchema,
    output: coordSendResultSchema,
  },
  {
    name: "CoordRetryMember",
    method: "retryMember",
    hint: "让组员先自查现场再继续",
    description:
      "安全恢复会话：先检查是否卡权限（卡权限直接拒绝），再发固定模板要求组员自查 git 状态、已落盘文件与中断点。走与 CoordSendMember 相同的配额。",
    input: coordRetryMemberInputSchema,
    output: coordSendResultSchema,
  },
  {
    name: "CoordUpdateMember",
    method: "updateMember",
    hint: "更新组员轻量元数据",
    description:
      "只更新 enabled / batchLabel / notifyOnComplete。branchName、worktreePath、ownedPaths 只能由人类管理 RPC 写。",
    input: coordUpdateMemberInputSchema,
    output: coordUpdateMemberResultSchema,
  },
  {
    name: "CoordEscalateHuman",
    method: "escalateHuman",
    hint: "请求人类拍板",
    description:
      "创建/复用人类升级单，走找人通道（组长会话未读红点）。urgent 每次新建但有每小时 10 条硬闸，超限强制合并。",
    input: coordEscalateHumanInputSchema,
    output: coordEscalateHumanResultSchema,
  },
];

function createEntry(definition: Definition): ToolEntry {
  const readOnly = definition.readOnly === true;
  const riskLevel = readOnly ? "low" : "medium";
  const sideEffectScope = readOnly ? "none" : "system";
  return {
    capability: definition.description,
    metadata: {
      name: definition.name,
      description: definition.description,
      searchHint: definition.hint,
      modelInstructions: [
        "只有当前启用组的专责组长能使用这些按钮；调用失败会返回稳定错误码。",
        "写工具必须写清 rationale：你看到什么、判了什么、为什么。",
        "不要绕过按钮直接改文件或跑命令；需要越界授权用 CoordEscalateHuman。",
      ],
      shouldDefer: false,
      readOnly,
      destructive: false,
      concurrentSafe: readOnly,
      sideEffectScope,
      riskLevel,
      needsApproval: false,
      maxOutputBytes: OUTPUT_BYTES,
      timeoutMs: TOOL_TIMEOUT_MS,
    },
    inputSchema: z.toJSONSchema(definition.input, { io: "input" }),
    outputSchema: z.toJSONSchema(definition.output),
    runtimeInputSchema: definition.input,
    runtimeOutputSchema: definition.output,
    permission: {
      permission: `session_coordination.${definition.method}`,
      reason: definition.description,
      riskLevel,
      sideEffectScope,
      needsApproval: false,
      patternSources: ["toolName", "input"],
      denyPriority: "beforeAsk",
    },
    resultBudget: {
      maxInlineBytes: OUTPUT_BYTES,
      maxModelBytes: OUTPUT_BYTES,
      strategy: "artifact",
      preview: { maxBytes: OUTPUT_BYTES, direction: "head" },
      artifact: { enabled: true, retention: "session" },
    },
    timeout: { defaultMs: TOOL_TIMEOUT_MS, maxMs: TOOL_TIMEOUT_MS, allowCallOverride: false },
    cancellation: {
      supported: true,
      cleanup: "required",
      userVisibleMessage: "Coordination call cancelled. Target work is not stopped.",
    },
    trace: {
      required: true,
      propagateToAdapters: true,
      recordInput: "summary",
      recordOutput: "summary",
    },
    handler: async (input, context) => {
      const { control, trusted } = requireCoordination(context);
      context.abortSignal.throwIfAborted();
      const parsed = definition.input.parse(input);
      const method = control[definition.method] as unknown as (
        ctx: CoordinationTrustedContext,
        value: unknown,
      ) => Promise<unknown>;
      if (!method) {
        throw new CoordinationToolError("unavailable", "当前执行环境没有该协调能力。");
      }
      return definition.output.parse(await method(trusted, parsed));
    },
  };
}

export const coordinationTools: readonly ToolEntry[] = definitions.map(createEntry);
export const COORD_TOOL_NAMES: ReadonlySet<string> = new Set(
  coordinationTools.map((entry) => entry.metadata.name),
);

/**
 * advisory 组（A 阶段仅提供建议）禁用的派发/改成员类写工具。
 * 只用于工具展示过滤与组长护栏纵深防御，最终安全边界仍在 Host 事务校验。
 */
export const COORD_ADVISORY_FORBIDDEN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "CoordSendMember",
  "CoordRetryMember",
  "CoordUpdateMember",
]);
