import { createHash } from "node:crypto";
import type {
  CoordinationInboxRow,
  CoordinationRequestRow,
} from "#src/session-coordination/repo.js";
import type { CoordinationGroupRow, CoordinationRepo } from "#src/session-coordination/repo.js";

export interface HumanEscalationLogger {
  info?(message: string, data?: unknown): void;
  warn?(message: string, data?: unknown): void;
}

export interface HumanEscalationNotifierOptions {
  repo: CoordinationRepo;
  /**
   * 组会话红点：默认对当前组长会话置未读；没有组长时只保留持久化人类升级单。
   * 失败只记日志，不回滚已落库行。
   */
  setTaskUnread?: (input: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    unread: boolean;
  }) => Promise<void> | void;
  /**
   * 可选 Bot 推送钩子，P1 预留未接线：宿主 IBotsService 目前只有 replyToChannel
   * （被动回复渠道消息），没有主动发送自由文本的能力，coord_groups 也没有 Bot 会话目标列。
   * P1 实际通知路径是 coord_requests 持久化 + setTaskUnread 红点；推送失败不回滚已落库行。
   */
  notifyHuman?: (input: {
    group: CoordinationGroupRow;
    request: CoordinationRequestRow;
    kind: string;
  }) => Promise<void> | void;
  logger?: HumanEscalationLogger;
  now?: () => number;
}

export interface CreateEscalationInput {
  group: CoordinationGroupRow;
  title: string;
  summary: string;
  recommendation: string;
  urgent?: boolean;
  sessionId?: string | null;
  payload?: unknown;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function normalizeEscalationText(title: string, summary: string): string {
  return `${title}\n${summary.slice(0, 100)}`
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, "<uuid>")
    .replace(/\d{4}-\d{2}-\d{2}[T ][\d:.+-]+Z?/gu, "<ts>")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

/** 非 urgent 的 CoordEscalateHuman 合并键：跨语义等价问题只保留一张未闭合人类升级单。 */
export function escalationDedupeKey(title: string, summary: string): string {
  return `esc:${sha256(normalizeEscalationText(title, summary)).slice(0, 24)}`;
}

export class HumanEscalationNotifier {
  private readonly now: () => number;

  constructor(private readonly options: HumanEscalationNotifierOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * 落库已由调用方完成；本方法只做「让人看见」：组长会话未读红点 + 可选 Bot 推送。
   * 宿主 IBotsService 目前没有主动发送自由文本的能力且 coord_groups 无 Bot 会话目标列，
   * 故 notifyHuman 钩子在 P1 预留未接线，实际通知只靠 coord_requests 落库 + setTaskUnread 红点；
   * 两者失败都只记 warn，不回滚已落库行，查询/关闭走人类管理 RPC。
   */
  async notify(group: CoordinationGroupRow, request: CoordinationRequestRow): Promise<void> {
    if (group.leaderSessionId) {
      try {
        await this.options.setTaskUnread?.({
          taskId: group.leaderSessionId,
          workspacePath: group.workspacePath,
          ...(group.workspaceIdentity ? { workspaceIdentity: group.workspaceIdentity } : {}),
          unread: true,
        });
      } catch (error) {
        this.options.logger?.warn?.("统筹：置组长会话未读失败（升级单仍在库）", error);
      }
    }
    try {
      await this.options.notifyHuman?.({ group, request, kind: request.kind });
    } catch (error) {
      this.options.logger?.warn?.("统筹：Bot 推送失败（升级单仍在库）", error);
    }
  }

  async notifyMany(group: CoordinationGroupRow, rows: CoordinationRequestRow[]): Promise<void> {
    for (const row of rows) await this.notify(group, row);
  }

  /** 组长显式升级（CoordEscalateHuman）：urgent 每次新建但有每小时 10 条硬闸，超限强制合并。 */
  async escalateHuman(
    input: CreateEscalationInput,
  ): Promise<{ row: CoordinationRequestRow; merged: boolean }> {
    const now = this.now();
    let urgent = input.urgent === true;
    if (urgent) {
      const urgentLastHour = await this.options.repo.countHumanUrgentInLastHour(
        input.group.groupId,
        now,
      );
      if (urgentLastHour >= 10) urgent = false;
    }
    const dedupeOpenKey = urgent ? null : escalationDedupeKey(input.title, input.summary);
    const result = await this.options.repo.insertHumanRequest(input.group.groupId, {
      kind: "escalation",
      category: "leader_escalation",
      severity: urgent ? "critical" : "warn",
      dedupeOpenKey,
      fingerprint: sha256(normalizeEscalationText(input.title, input.summary)),
      sessionId: input.sessionId ?? input.group.leaderSessionId,
      title: input.title,
      payload: {
        summary: input.summary,
        recommendation: input.recommendation,
        urgent,
        ...(urgent ? { forcedNonUrgent: input.urgent === true } : {}),
        ...(input.payload !== undefined ? { extra: input.payload } : {}),
      },
      now,
    });
    if (result.created) await this.notify(input.group, result.row);
    return { row: result.row, merged: result.merged };
  }

  /**
   * 通用人类升级入口：调用方负责 dedupeOpenKey（不含 group_id），本方法同事务查重复用。
   * 只有真正新建的那一行才触发红点/推送，合并行不重复打扰人类。
   */
  async createRequest(
    group: CoordinationGroupRow,
    input: {
      kind: string;
      category?: string | null;
      severity?: "info" | "warn" | "critical";
      dedupeOpenKey?: string | null;
      fingerprint?: string | null;
      sessionId?: string | null;
      title: string;
      payload: unknown;
    },
  ): Promise<{ row: CoordinationRequestRow; created: boolean; merged: boolean }> {
    const result = await this.options.repo.insertHumanRequest(group.groupId, {
      ...input,
      now: this.now(),
    });
    if (result.created) await this.notify(group, result.row);
    return result;
  }

  async notifyCreated(group: CoordinationGroupRow, rows: CoordinationRequestRow[]): Promise<void> {
    await this.notifyMany(group, rows);
  }

  async autoCloseWait(
    groupId: string,
    kind: "permission_wait" | "user_input_wait",
    sessionId: string,
  ): Promise<number> {
    return this.options.repo.autoCloseHumanWaitRequest(groupId, kind, sessionId, this.now());
  }
}

/** 未启用人类升级路径时的空 notifier 形状，便于 runtime 与测试注入。 */
export interface CoordinationHumanNotifierPort {
  escalateHuman(
    input: CreateEscalationInput,
  ): Promise<{ row: CoordinationRequestRow; merged: boolean }>;
  createRequest(
    group: CoordinationGroupRow,
    input: {
      kind: string;
      category?: string | null;
      severity?: "info" | "warn" | "critical";
      dedupeOpenKey?: string | null;
      fingerprint?: string | null;
      sessionId?: string | null;
      title: string;
      payload: unknown;
    },
  ): Promise<{ row: CoordinationRequestRow; created: boolean; merged: boolean }>;
  notifyCreated(group: CoordinationGroupRow, rows: CoordinationRequestRow[]): Promise<void>;
  autoCloseWait(
    groupId: string,
    kind: "permission_wait" | "user_input_wait",
    sessionId: string,
  ): Promise<number>;
}

export function isCoordinationInboxRow(value: unknown): value is CoordinationInboxRow {
  return typeof value === "object" && value !== null && "inboxId" in value && "title" in value;
}
