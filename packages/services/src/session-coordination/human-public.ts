import path from "node:path";
import type { ModelSelection } from "@zcode/shared";
import type { SessionSummary } from "@zcode/shared/zcode-protocol-v4";
import type { createHostCommandEnvelope } from "#src/zcode-agent/zcodeV4HostCommand.js";
import { CoordinationError } from "#src/session-coordination/errors.js";
import type { CoordinationDelegationEngine } from "#src/session-coordination/delegation-engine.js";
import type { CoordinationRuntimeSnapshotLike } from "#src/session-coordination/delegation-contracts.js";
import type { CoordinationDeliveryEngine } from "#src/session-coordination/delivery.js";
import type {
  CoordinationGroupPublic,
  CoordinationMemberPublic,
  CoordinationRequestPublic,
} from "#src/session-coordination/contract.js";
import type { SessionWorkspaceOwnershipDeps } from "#src/session-coordination/ownership.js";
import {
  coordinationSha256Hex,
  parsePendingSummaryJson,
  type CoordinationGroupRow,
  type CoordinationMemberRow,
  type CoordinationRepo,
  type CoordinationRequestRow,
} from "#src/session-coordination/repo.js";

/** A 阶段 advisory 组文案：仅只读、回执与升级人类，不能派发或改成员状态。 */
export const LEADER_CHARTER_PROMPT_ADVISORY = `你是本组的专责组长，是用户在本组的授权替身。
当前仅提供建议（A 阶段）：你只能只读查看、回执与升级人类，不能向成员派发消息或修改成员状态（程序会拒绝）。
角色与边界：你不直接写代码、不改文件、不用 Bash（程序会拒绝）、不代批权限、不做 git push、不放宽门禁、不删数据。
工作循环：每次被叫醒或收到人类消息，先调 CoordGetOverview 看全局与未闭合请求；收件箱知会由钩子自动带入上下文，需要更早看可调 CoordReadInbox；处理完每条处置请求必须调 CoordAckRequest 回执。
处置手册：宿主流重试已自愈的知会看一眼即可；回合失败（E4）先 CoordReadMember 看错误与工作树状态；权限弹窗/提问卡已自动推人类；拿不准或需要越界授权用 CoordEscalateHuman（写清问题、你的推荐、不处理的后果），由人类回到原会话处理或决定下一步。
消息纪律：每次调用写工具写清 rationale（看到什么、判了什么、理由）；下结论前核工单/回执证据，不只听自述。
人类沟通风格：升级给人类时用大白话给结论、画面、代价和你的推荐，不给纯技术选项菜单。`;

/** B 阶段 delegated 组文案：可自主建员、委派、依赖推进与停止本桌委派，撤权边界由程序强制。 */
export const LEADER_CHARTER_PROMPT_DELEGATED = `你是本组的专责组长，是用户在本组的授权替身。
本桌允许委派调度（B 阶段）：你可以用 CoordCreateMember 新建成员会话并自动入组，用 CoordDelegate / CoordSendMember / CoordRetryMember 向成员派发任务，用 CoordStopMember 停止本桌派发的委派。
角色与边界：你不直接写代码、不改文件、不用 Bash（程序会拒绝）、不代批权限、不做 git push、不放宽门禁、不删数据。
建员与委派：新建成员的首轮说明就是任务 brief，成员就绪前处于「准备中」，不能派发；每个成员同一时间只跑一项委派，重复调用按同一调用编号幂等；可用 dependsOn 声明依赖，前置委派交付后自动推进下一步；需要交付要求时写 requirement。
暂停与撤权：人类暂停调度、接管成员、换组长、移出或停用后，旧委派自动失效且不会被自动续跑；被人类停用的成员你不能重新启用；停止委派只影响本桌派发的当前轮，不误停人工轮。
工作循环：每次被叫醒或收到人类消息，先调 CoordGetOverview 看全局、委派与未闭合请求；收件箱知会由钩子自动带入上下文，需要更早看可调 CoordReadInbox；处理完每条处置请求必须调 CoordAckRequest 回执。
处置手册：宿主流重试已自愈的知会看一眼即可；回合失败（E4）先 CoordReadMember 看错误与工作树状态；权限弹窗/提问卡已自动推人类；拿不准或需要越界授权用 CoordEscalateHuman（写清问题、你的推荐、不处理的后果），由人类回到原会话处理或决定下一步。
消息纪律：每次调用写工具写清 rationale（看到什么、判了什么、理由）；下结论前核工单/回执证据，不只听自述。
人类沟通风格：升级给人类时用大白话给结论、画面、代价和你的推荐，不给纯技术选项菜单。`;

/** 兼容旧导出：B 阶段默认文案（delegated）。 */
export const LEADER_CHARTER_PROMPT = LEADER_CHARTER_PROMPT_DELEGATED;

export function leaderCharterPrompt(mode: "advisory" | "delegated"): string {
  return mode === "advisory" ? LEADER_CHARTER_PROMPT_ADVISORY : LEADER_CHARTER_PROMPT_DELEGATED;
}

export const CHARTER_TIMEOUT_NOTE = "组长章程投递失败（不影响建组）";

export function parseInput<T>(
  schema: {
    safeParse(value: unknown):
      | { success: true; data: T }
      | {
          success: false;
          error: { issues: Array<{ message: string; path: Array<string | number | symbol> }> };
        };
  },
  input: unknown,
): T {
  const parsed = schema.safeParse(input ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new CoordinationError(
      "invalid_input",
      `参数不合法${issue ? `：${issue.path.join(".") || "input"} ${issue.message}` : ""}`,
    );
  }
  return parsed.data;
}

export function groupToPublic(row: CoordinationGroupRow): CoordinationGroupPublic {
  return {
    groupId: row.groupId,
    title: row.title,
    workspaceKey: row.workspaceKey,
    workspacePath: row.workspacePath,
    ...(row.workspaceIdentity ? { workspaceIdentity: row.workspaceIdentity } : {}),
    enabled: row.enabled,
    status: row.status,
    mode: row.mode,
    leaderState: row.leaderState,
    ...(row.goal ? { goal: row.goal } : {}),
    leaderSessionId: row.leaderSessionId,
    policy: { ...row.policy } as Record<string, unknown>,
    paused: row.pausedAt !== null,
    ...(row.pausedAt !== null ? { pausedAt: row.pausedAt } : {}),
    authVersion: row.authVersion,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function memberToPublic(
  row: CoordinationMemberRow,
  pendingOverride?: { permissionCount: number; userInputCount: number } | null,
): CoordinationMemberPublic {
  // 未显式传入实时摘要时，退回成员行持久化的待处理计数，保证旧界面/无 watcher 场景也有值。
  const pending =
    pendingOverride === undefined
      ? parsePendingSummaryJson(row.lastPendingSummaryJson)
      : pendingOverride;
  return {
    groupId: row.groupId,
    sessionId: row.sessionId,
    ...(row.batchLabel ? { batchLabel: row.batchLabel } : {}),
    ...(row.branchName ? { branchName: row.branchName } : {}),
    ...(row.worktreePath ? { worktreePath: row.worktreePath } : {}),
    ownedPaths: [...row.ownedPaths],
    notifyOnComplete: row.notifyOnComplete,
    enabled: row.enabled,
    ...(row.lastPhase ? { lastPhase: row.lastPhase } : {}),
    ...(row.lastOutcome ? { lastOutcome: row.lastOutcome } : {}),
    ...(row.lastSeenAt !== null ? { lastSeenAt: row.lastSeenAt } : {}),
    ...(pending
      ? {
          pendingPermissionCount: pending.permissionCount,
          pendingUserInputCount: pending.userInputCount,
        }
      : {}),
    origin: row.origin,
    state: row.state,
    controlMode: row.controlMode,
    ...(row.takenOverAt !== null ? { takenOverAt: row.takenOverAt } : {}),
    ...(row.disabledBy ? { disabledBy: row.disabledBy } : {}),
  };
}

export function parsePayload(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function parseResultJson(raw: string | null): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export function requestToPublic(row: CoordinationRequestRow): CoordinationRequestPublic {
  return {
    requestId: row.requestId,
    groupId: row.groupId,
    target: row.target,
    kind: row.kind,
    ...(row.category ? { category: row.category } : {}),
    severity: row.severity,
    ...(row.sessionId ? { sessionId: row.sessionId } : {}),
    title: row.title,
    payload: parsePayload(row.payloadJson),
    status: row.status,
    ...(row.resolutionKind ? { resolutionKind: row.resolutionKind } : {}),
    ...(row.resolutionNote ? { resolutionNote: row.resolutionNote } : {}),
    ...(row.deferExpiresAt !== null ? { deferExpiresAt: row.deferExpiresAt } : {}),
    deliveryStatus: row.deliveryStatus,
    ...(row.firstDispatchedAt !== null ? { firstDispatchedAt: row.firstDispatchedAt } : {}),
    ...(row.dispatchedAt !== null ? { dispatchedAt: row.dispatchedAt } : {}),
    reminderCount: row.reminderCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** 兼容旧导入名：资格校验依赖与 ownership 模块一致。 */
export type SessionWorkspaceLookupDeps = SessionWorkspaceOwnershipDeps;

export type CoordinationGroupWorkspaceTarget = Pick<
  CoordinationGroupRow,
  "workspacePath" | "workspaceIdentity"
>;

export interface HumanCoordinationServiceDeps {
  repo: CoordinationRepo;
  ownership: SessionWorkspaceLookupDeps;
  coordinationEnabled: boolean;
  /**
   * 当前 Host 的后台协调循环是否已启动。缺省时按总开关推断，兼容旧单测；
   * 生产装配由 node.ts 显式传入 runtime.isRunning()。
   */
  runtimeAvailable?: () => boolean;
  /** 读取目标工作区会话摘要；用于忙碌校验、快照与成员待处理计数。 */
  getSessionSummary?: (
    group: CoordinationGroupWorkspaceTarget,
    sessionId: string,
  ) => SessionSummary | null | undefined;
  /** 可靠的存在性查询（任务索引/服务层）；用于快照里 leader.missing 判定。 */
  sessionExists?: (group: CoordinationGroupWorkspaceTarget, sessionId: string) => Promise<boolean>;
  createTask?: (params: {
    workspacePath: string;
    workspaceIdentity?: string;
    modelSelection?: ModelSelection;
    mode?: string;
    v4Create?: boolean;
  }) => Promise<{ taskId?: string; sessionId?: string }>;
  agent?: {
    sendConversationCommandV4(params: {
      workspacePath: string;
      workspaceIdentity?: string;
      envelope: ReturnType<typeof createHostCommandEnvelope>;
    }): Promise<{ status?: string; reasonCode?: string }>;
  };
  /** B 阶段：派发引擎（复用 delivery 的配额预扣）；缺省由 human-service 用以下端口自建。 */
  delivery?: CoordinationDeliveryEngine;
  delegationEngine?: CoordinationDelegationEngine;
  readSessionSnapshot?: (
    group: CoordinationGroupRow,
    sessionId: string,
  ) => Promise<CoordinationRuntimeSnapshotLike | null>;
  isSessionIndexed?: (group: CoordinationGroupRow, sessionId: string) => Promise<boolean>;
  logger?: {
    debug?(message: string, data?: unknown): void;
    warn?(message: string, data?: unknown): void;
  };
  now?: () => number;
}

/** 稳定 JSON：对象键排序，保证同参数不同字段顺序得到同一 request_hash。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value === undefined ? null : value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

export function operationHash(kind: string, payload: unknown): string {
  return coordinationSha256Hex(stableStringify({ kind, payload }));
}

export function operationFailurePayload(error: unknown): {
  error: { code: string; message: string };
} {
  if (error instanceof CoordinationError) {
    return { error: { code: error.code, message: error.message } };
  }
  return {
    error: {
      code: "internal_error",
      message: error instanceof Error ? error.message : String(error),
    },
  };
}

export function normalizePathForCompare(input: string): string {
  const resolved = path.resolve(input);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
