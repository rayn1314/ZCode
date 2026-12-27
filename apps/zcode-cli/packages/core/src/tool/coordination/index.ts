import { z } from "zod";
import {
  coordAckRequestInputSchema,
  coordAckRequestResultSchema,
  coordCreateMemberInputSchema,
  coordCreateMemberResultSchema,
  coordDelegateInputSchema,
  coordDelegateResultSchema,
  coordEscalateHumanInputSchema,
  coordEscalateHumanResultSchema,
  coordGetOverviewInputSchema,
  coordGetOverviewResultSchema,
  coordGetWorkOrderInputSchema,
  coordGetWorkOrderResultSchema,
  coordGetIntegrationInputSchema,
  coordGetIntegrationResultSchema,
  coordResolveIntegrationConflictInputSchema,
  coordResolveIntegrationConflictResultSchema,
  coordReadInboxInputSchema,
  coordReadInboxResultSchema,
  coordReadMemberInputSchema,
  coordReadMemberResultSchema,
  coordRequestWorkOrderInputSchema,
  coordRequestWorkOrderResultSchema,
  coordRetryMemberInputSchema,
  coordSendMemberInputSchema,
  coordSendResultSchema,
  coordStopMemberInputSchema,
  coordStopMemberResultSchema,
  coordUpdateMemberInputSchema,
  coordUpdateMemberResultSchema,
  type CoordinationControlMethods,
  type CoordinationTrustedContext,
} from "@zcode/shared";
import type { ToolCoordinationCapabilities, ToolEntry, ToolExecutionContext } from "../types.js";

export { resolveCoordinationExecutionWritePath } from "./execution-boundary.js";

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
  coordinationCapabilities: ToolCoordinationCapabilities;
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
    coordinationCapabilities: {
      readOnlyDelegation: true,
      spawnsExecutionSession: false,
      modifiesWorkspace: false,
    },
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
    coordinationCapabilities: {
      readOnlyDelegation: true,
      spawnsExecutionSession: false,
      modifiesWorkspace: false,
    },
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
    coordinationCapabilities: {
      readOnlyDelegation: true,
      spawnsExecutionSession: false,
      modifiesWorkspace: false,
    },
  },
  {
    name: "CoordAckRequest",
    method: "ackRequest",
    hint: "回执处置请求",
    description:
      "批量回执本组未闭合处置请求：resolved/delegated/needs_human/deferred。needs_human 会创建人类升级单；deferred 有 2 小时硬上限。",
    input: coordAckRequestInputSchema,
    output: coordAckRequestResultSchema,
    coordinationCapabilities: {
      readOnlyDelegation: false,
      spawnsExecutionSession: false,
      modifiesWorkspace: false,
    },
  },
  {
    name: "CoordSendMember",
    method: "sendMember",
    hint: "向组员发消息",
    description:
      "向本组组员发消息，默认 queue；冷却 30s、每小时 12 次、guide 每小时 3 次。配额预扣失败直接 rate_limited，发送失败不回退。",
    input: coordSendMemberInputSchema,
    output: coordSendResultSchema,
    coordinationCapabilities: {
      readOnlyDelegation: false,
      spawnsExecutionSession: true,
      modifiesWorkspace: false,
    },
  },
  {
    name: "CoordRetryMember",
    method: "retryMember",
    hint: "让组员先自查现场再继续",
    description:
      "安全恢复会话：先检查是否卡权限（卡权限直接拒绝），再发固定模板要求组员自查 git 状态、已落盘文件与中断点。走与 CoordSendMember 相同的配额。",
    input: coordRetryMemberInputSchema,
    output: coordSendResultSchema,
    coordinationCapabilities: {
      readOnlyDelegation: false,
      spawnsExecutionSession: true,
      modifiesWorkspace: false,
    },
  },
  {
    name: "CoordUpdateMember",
    method: "updateMember",
    hint: "更新组员轻量元数据",
    description:
      "只更新 enabled / batchLabel / notifyOnComplete。branchName、worktreePath、ownedPaths 只能由人类管理 RPC 写。",
    input: coordUpdateMemberInputSchema,
    output: coordUpdateMemberResultSchema,
    coordinationCapabilities: {
      readOnlyDelegation: false,
      spawnsExecutionSession: false,
      modifiesWorkspace: false,
    },
  },
  {
    name: "CoordEscalateHuman",
    method: "escalateHuman",
    hint: "请求人类拍板",
    description:
      "创建/复用人类升级单，走找人通道（组长会话未读红点）。urgent 每次新建但有每小时 10 条硬闸，超限强制合并。",
    input: coordEscalateHumanInputSchema,
    output: coordEscalateHumanResultSchema,
    coordinationCapabilities: {
      readOnlyDelegation: false,
      spawnsExecutionSession: false,
      modifiesWorkspace: false,
    },
  },
  {
    name: "CoordCreateMember",
    method: "createMember",
    hint: "新建成员会话并自动入组",
    description:
      "按任务说明 brief 直接新建成员会话并自动加入本桌（clientId=session-coordination 创建并启动首轮），返回预留 sessionId 与创建委派编号。受成员数/自主建员限额约束，同一 operationId 重试不会重复建员；advisory 组不可用。",
    input: coordCreateMemberInputSchema,
    output: coordCreateMemberResultSchema,
    coordinationCapabilities: {
      readOnlyDelegation: false,
      spawnsExecutionSession: true,
      modifiesWorkspace: false,
    },
  },
  {
    name: "CoordDelegate",
    method: "delegate",
    hint: "向成员委派任务",
    description:
      "向本桌已就绪成员派发一条可追溯委派（assign/followup/retry），支持 dependsOn 依赖与交付要求。返回 delegationId、状态与命令编号；依赖未交付时先记为 pending，暂停/接管/换人/移出后旧委派不会执行。",
    input: coordDelegateInputSchema,
    output: coordDelegateResultSchema,
    coordinationCapabilities: {
      readOnlyDelegation: false,
      spawnsExecutionSession: true,
      modifiesWorkspace: false,
    },
  },
  {
    name: "CoordStopMember",
    method: "stopMember",
    hint: "停止成员当前委派",
    description:
      "停止本桌当前授权下归本桌派发的成员委派（可指定 delegationId）；运行中的轮次按真实执行编号精确停止，不误停新轮，停止后不会自动续跑。",
    input: coordStopMemberInputSchema,
    output: coordStopMemberResultSchema,
    coordinationCapabilities: {
      readOnlyDelegation: false,
      spawnsExecutionSession: true,
      modifiesWorkspace: false,
    },
  },
  {
    name: "CoordRequestWorkOrder",
    method: "requestWorkOrder",
    hint: "请求受控工单执行重任务或正式检查",
    description:
      "向本桌请求一条受控工单并排队执行：kind=command 用 argv 数组（不经 shell）在受管副本内跑自由命令，仅供排障、不产生「验证通过」；kind=check 引用已批准检查配置中的 checkId 跑正式检查。执行能力不可用时返回 unavailable；同一 idempotencyKey 重放返回原工单。",
    input: coordRequestWorkOrderInputSchema,
    output: coordRequestWorkOrderResultSchema,
    coordinationCapabilities: {
      readOnlyDelegation: false,
      spawnsExecutionSession: false,
      modifiesWorkspace: true,
    },
  },
  {
    name: "CoordGetWorkOrder",
    method: "getWorkOrder",
    hint: "查看工单与步骤证据",
    description:
      "查看本组最近工单及步骤证据（状态、退出码、日志引用与摘要，不返回完整 stdout）；可传 workOrderId 只看单条。只读。",
    input: coordGetWorkOrderInputSchema,
    output: coordGetWorkOrderResultSchema,
    readOnly: true,
    coordinationCapabilities: {
      readOnlyDelegation: true,
      spawnsExecutionSession: false,
      modifiesWorkspace: false,
    },
  },
  {
    name: "CoordGetIntegration",
    method: "getIntegration",
    hint: "查看集成计划与候选",
    description:
      "查看本组当前集成计划、输入快照、候选提交与落地状态（包含冲突路径与失效原因）；可传 planId 查指定版本。只读。",
    input: coordGetIntegrationInputSchema,
    output: coordGetIntegrationResultSchema,
    readOnly: true,
    coordinationCapabilities: {
      readOnlyDelegation: true,
      spawnsExecutionSession: false,
      modifiesWorkspace: false,
    },
  },
  {
    name: "CoordResolveIntegrationConflict",
    method: "resolveIntegrationConflict",
    hint: "处理集成冲突后通知 Host 复核",
    description:
      "合并冲突在受管副本内处理完成后调用：resolution=resolved 时 Host 复核无未合并文件并收口合并提交；业务互斥无法机械解决时用 needs_human 等人类决策。模型不能传 argv 或路径。",
    input: coordResolveIntegrationConflictInputSchema,
    output: coordResolveIntegrationConflictResultSchema,
    coordinationCapabilities: {
      readOnlyDelegation: false,
      spawnsExecutionSession: false,
      modifiesWorkspace: true,
    },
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
        "重任务与正式检查用 CoordRequestWorkOrder 排队执行；写入只在受管副本内且隔离执行可用时开放，越界授权用 CoordEscalateHuman。",
      ],
      shouldDefer: false,
      readOnly,
      coordinationCapabilities: definition.coordinationCapabilities,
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
  // B 阶段：advisory 组不能自主建员、委派或停止成员委派（delegated 组才允许）。
  "CoordCreateMember",
  "CoordDelegate",
  "CoordStopMember",
  // C 阶段：advisory 组不开放受控工单执行（只读工单查询仍可用）。
  "CoordRequestWorkOrder",
  // D 阶段：advisory 组不开放集成冲突处理（只读集成查询仍可用）。
  "CoordResolveIntegrationConflict",
]);

/**
 * C 阶段：组长在隔离执行可用时才开放的本地执行/写入工具。
 * 不可用时由 turn 可见性隐藏、由组长护栏拒绝；人工会话不受影响。
 */
export const COORD_LEADER_EXECUTION_TOOL_NAMES: ReadonlySet<string> = new Set([
  "Bash",
  "Write",
  "Edit",
  "ApplyPatch",
]);
