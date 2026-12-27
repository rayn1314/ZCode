import { createHash } from "node:crypto";
import {
  COORDINATION_CLIENT_ID,
  type CoordinationInboxCard,
  type CoordSendMemberOutput,
} from "@zcode/shared";
import { createHostCommandEnvelope } from "#src/zcode-agent/zcodeV4HostCommand.js";
import { CoordinationError } from "#src/session-coordination/errors.js";
import type { HumanEscalationNotifier } from "#src/session-coordination/escalation.js";
import type {
  CoordinationGroupRow,
  CoordinationInboxRow,
  CoordinationMemberRow,
  CoordinationRepo,
  CoordinationRequestRow,
} from "#src/session-coordination/repo.js";
import type { CoordinationPolicy } from "#src/session-coordination/policy.js";

export const LEADER_BATCH_MAX_REQUESTS = 5;
export const LEADER_BATCH_MAX_CHARS = 12_000;
export const REMINDER_MAX_CHARS = 6_000;
const INBOX_CARD_MAX_CHARS = 1_500;

type CommandAckLike = {
  status?: string;
  reasonCode?: string;
  message?: string;
};

export interface CoordinationDeliveryAgentPort {
  sendConversationCommandV4(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    envelope: ReturnType<typeof createHostCommandEnvelope>;
  }): Promise<CommandAckLike>;
}

export interface CoordinationDeliveryTaskPort {
  resumeTask(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<unknown>;
}

export interface CoordinationDeliveryLogger {
  info?(message: string, data?: unknown): void;
  warn?(message: string, data?: unknown): void;
}

export interface CoordinationDeliveryOptions {
  repo: CoordinationRepo;
  agent: CoordinationDeliveryAgentPort;
  tasks: CoordinationDeliveryTaskPort;
  human: HumanEscalationNotifier;
  logger?: CoordinationDeliveryLogger;
  now?: () => number;
  /** 测试/诊断可注入；默认按宿主服务能力判断会话是否在跑（未知时保守水化）。 */
  isSessionRunning?: (group: CoordinationGroupRow, sessionId: string) => boolean | undefined;
}

export function coordinationSha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function leaderBatchKey(
  groupId: string,
  leaderSessionId: string,
  requestIds: string[],
): string {
  const sorted = [...requestIds].sort();
  return coordinationSha256(`${groupId}:${leaderSessionId}:${sorted.join(",")}`).slice(0, 32);
}

export function leaderBatchCommandId(groupId: string, batchKey: string): string {
  return `coord-${coordinationSha256(`${groupId}:${batchKey}`).slice(0, 32)}`;
}

export function leaderReminderCommandId(groupId: string, batchKey: string): string {
  return `coord-${coordinationSha256(`${groupId}:${batchKey}:remind`).slice(0, 32)}`;
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

function payloadSummary(payloadJson: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    parsed = payloadJson;
  }
  let text: string;
  try {
    text = JSON.stringify(parsed);
  } catch {
    text = String(parsed);
  }
  return truncate(text, 800);
}

export function renderLeaderBatchMessage(
  groupId: string,
  batchKey: string,
  rows: CoordinationRequestRow[],
): string {
  const lines: string[] = [`[coord-action group=${groupId} batch=${batchKey}]`];
  let length = lines[0]!.length;
  for (const row of rows) {
    const card = [
      `- requestId=${row.requestId} | severity=${row.severity} | kind=${row.kind}${
        row.sessionId ? ` | session=${row.sessionId}` : ""
      }`,
      `  标题：${row.title}`,
      `  事实摘要：${payloadSummary(row.payloadJson)}`,
      `  建议动作：${suggestedAction(row)}`,
    ].join("\n");
    if (length + card.length > LEADER_BATCH_MAX_CHARS) break;
    lines.push(card);
    length += card.length + 1;
  }
  lines.push(
    "处理后请调 CoordAckRequest 回执；派活用 CoordSendMember / CoordRetryMember；需人类拍板用 CoordEscalateHuman",
  );
  return lines.join("\n");
}

function suggestedAction(row: CoordinationRequestRow): string {
  switch (row.kind) {
    case "turn_error":
      return "先 CoordReadMember 看错误与工作树，再 CoordSendMember 派回原会话或 CoordRetryMember 让它自查现场";
    case "stream_recovery_blocked":
      return "核对已落盘文件/提交与工具账本后再决定续跑或转人类；程序不会自动重跑";
    case "permission_wait":
      return "权限卡已自动推送人类，不要发消息催；必要时 CoordEscalateHuman";
    default:
      return "读取上下文后调用 CoordAckRequest 回执";
  }
}

export function renderLeaderReminderMessage(
  groupId: string,
  batchKey: string,
  rows: CoordinationRequestRow[],
): string {
  const lines = [
    `[coord-reminder group=${groupId} batch=${batchKey}]`,
    "以下处置请求仍未收到回执，请处理后调用 CoordAckRequest：",
  ];
  let length = lines.join("\n").length;
  for (const row of rows) {
    const line = `- ${row.requestId} [${row.severity}] ${row.title}`;
    if (length + line.length > REMINDER_MAX_CHARS) break;
    lines.push(line);
    length += line.length + 1;
  }
  return lines.join("\n");
}

export function formatCoordInboxCard(card: CoordinationInboxCard): string {
  const lines = [
    `- [${card.severity}] ${card.title}${card.occurrenceCount > 1 ? ` (x${card.occurrenceCount})` : ""}`,
    card.sessionId ? `  session=${card.sessionId}` : "",
    truncate(card.body, INBOX_CARD_MAX_CHARS - 200),
  ].filter(Boolean);
  return lines.join("\n");
}

export function isSessionMissingError(error: unknown): boolean {
  if (!error) return false;
  const record = error as { code?: unknown; reasonCode?: unknown; message?: unknown };
  const code = String(record.code ?? record.reasonCode ?? "");
  if (
    code === "proto.sessionNotFound" ||
    code === "session_not_found" ||
    code === "SESSION_NOT_FOUND" ||
    code === "ZCODE_AGENT_SESSION_NOT_FOUND"
  )
    return true;
  const message = String(record.message ?? "");
  return /session\s*not\s*found|会话不存在|session\s+does\s+not\s+exist/iu.test(message);
}

function ackAccepted(ack: CommandAckLike | undefined): boolean {
  return ack?.status === "accepted" || ack?.status === "duplicate";
}

export function inboxRowToCard(row: CoordinationInboxRow): CoordinationInboxCard {
  return {
    inboxId: row.inboxId,
    kind: row.kind,
    severity: row.severity,
    ...(row.sessionId ? { sessionId: row.sessionId } : {}),
    title: row.title,
    body: row.bodyJson,
    occurrenceCount: row.occurrenceCount,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.deliveredAt !== null ? { deliveredAt: row.deliveredAt } : {}),
  };
}

export interface SendMemberWithQuotaInput {
  group: CoordinationGroupRow;
  sessionId: string;
  content: string;
  delivery: "queue" | "guide";
  commandId: string;
  /** 委派来源：统筹派发时标记发起会话，供 CLI/UI 识别跨会话来源。 */
  source?: { kind: "session"; sessionId: string };
  now?: number;
}

export class CoordinationDeliveryEngine {
  private readonly now: () => number;
  private readonly reminderAttempted = new Set<string>();

  constructor(private readonly options: CoordinationDeliveryOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  /** 供 runtime 订阅终态事件后 best-effort 回写展示字段；提醒/升级不依赖它。 */
  async noteLeaderTerminalOutcome(leaderSessionId: string, commandId: string): Promise<void> {
    if (!commandId) return;
    await this.options.repo.markTurnCompletedForCommand(leaderSessionId, commandId, this.now());
  }

  /**
   * 统一主动发消息入口（CoordSendMember / CoordRetryMember / P2 auto_distribute 共用）：
   * 事务预扣（失败不回退）→ 非 running 水化 → sendText(queue|guide)。
   * 传输异常最多额外重试 2 次（总 3 次），同一 commandId 与 payload 完全复用。
   * 非接纳 ACK 不重试；失败不回退配额与冷却时间戳。
   */
  async sendToMemberWithQuota(input: SendMemberWithQuotaInput): Promise<CoordSendMemberOutput> {
    const now = input.now ?? this.now();
    const group = input.group;
    // 最后一道闸：A 阶段 advisory 组只给建议，任何路径都不得向成员发文本或水化会话。
    if (group.mode === "advisory") {
      return { status: "unavailable" };
    }
    if (!group.enabled || group.status === "ended" || input.sessionId === group.leaderSessionId) {
      return { status: "unavailable" };
    }
    const member = await this.options.repo.getMember(group.groupId, input.sessionId);
    if (!member || !member.enabled) return { status: "unavailable" };
    const quota = await this.options.repo.preDeductMemberSendQuota(
      group.groupId,
      input.sessionId,
      input.delivery,
      group.policy,
      now,
    );
    if (!quota.ok) {
      if (
        quota.reason === "cooldown" ||
        quota.reason === "hourly" ||
        quota.reason === "guide_hourly"
      )
        return { status: "rate_limited" };
      return { status: "unavailable" };
    }

    const running = this.options.isSessionRunning?.(group, input.sessionId);
    if (running !== true) {
      try {
        await this.options.tasks.resumeTask({
          taskId: input.sessionId,
          workspacePath: group.workspacePath,
          ...(group.workspaceIdentity ? { workspaceIdentity: group.workspaceIdentity } : {}),
        });
      } catch (error) {
        if (isSessionMissingError(error)) await this.markMemberMissing(group, member);
        this.options.logger?.warn?.("统筹：水化组员失败", error);
        return { status: "unavailable" };
      }
    }

    const envelope = createHostCommandEnvelope({
      type: "sendText",
      sessionId: input.sessionId,
      commandId: input.commandId,
      clientId: COORDINATION_CLIENT_ID,
      payload: {
        text: input.content,
        requestedDelivery: input.delivery,
        ...(input.source ? { source: input.source } : {}),
      },
    });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const ack = await this.options.agent.sendConversationCommandV4({
          workspacePath: group.workspacePath,
          ...(group.workspaceIdentity ? { workspaceIdentity: group.workspaceIdentity } : {}),
          envelope,
        });
        if (ackAccepted(ack)) return { status: "sent", commandId: input.commandId };
        if (ack?.reasonCode === "proto.sessionNotFound" || isSessionMissingError(ack)) {
          await this.markMemberMissing(group, member);
        }
        return { status: "unavailable" };
      } catch (error) {
        if (isSessionMissingError(error)) {
          await this.markMemberMissing(group, member);
          return { status: "unavailable" };
        }
        if (attempt === 2) {
          this.options.logger?.warn?.("统筹：向组员发送失败（重试耗尽）", error);
          return { status: "unavailable" };
        }
      }
    }
    return { status: "unavailable" };
  }

  private async markMemberMissing(
    group: CoordinationGroupRow,
    member: CoordinationMemberRow,
  ): Promise<void> {
    await this.options.repo.disableMember(group.groupId, member.sessionId, this.now());
    await this.options.repo.insertInboxCard(group.groupId, {
      kind: "member_missing",
      severity: "warn",
      fingerprint: coordinationSha256(`${group.groupId}:${member.sessionId}:missing`),
      sessionId: member.sessionId,
      title: "组员会话已不存在，已停止监控与投递",
      body: {
        reason: "session_not_found",
        note: "普通超时/网络错不会被当作不存在；该组员已 enabled=0，需人类确认后再纳入。",
      },
      now: this.now(),
    });
  }

  /** 每 5s tick：仅对已持组执行租约的组调用；内部所有查询均显式限定 target='leader'。 */
  async tickGroup(group: CoordinationGroupRow, ownerToken: string): Promise<void> {
    const now = this.now();
    if (!(await this.options.repo.isGroupLeaseHeld(group.groupId, ownerToken, 60_000, now))) return;
    if (!group.enabled || group.status === "ended") return;
    // advisory（A 阶段仅建议）：只做 deferred 过期清理，不打包、不重发、不提醒，不向任何人发文本。
    if (group.mode === "advisory") {
      await this.expireDeferred(now);
      return;
    }
    await this.expireDeferred(now);
    const step1Attempted = await this.resendExistingBatches(group, now);
    if (!step1Attempted) await this.packAndSendNewBatch(group, now);
    await this.processRemindersAndEscalations(group, now);
  }

  async expireDeferred(now = this.now()): Promise<number> {
    return this.options.repo.expireDeferredRequests(now);
  }

  private async resendExistingBatches(group: CoordinationGroupRow, now: number): Promise<boolean> {
    const batches = await this.options.repo.listUnsentBatches(group.groupId);
    if (batches.length === 0) return false;
    let attempted = false;
    for (const batch of batches) {
      const hasOpen = batch.rows.some((row) => row.status === "open");
      if (!hasOpen) {
        await this.options.repo.closeResolvedBatch(batch.batchKey, group.groupId, now);
        continue;
      }
      attempted = true;
      await this.options.repo.markBatchSending(batch.batchKey, group.groupId, now);
      const outcome = await this.sendLeaderCommand(group, batch.commandId, batch.messageText, now);
      await this.handleBatchSendOutcome(group, batch.batchKey, outcome, now);
    }
    return attempted;
  }

  private async packAndSendNewBatch(group: CoordinationGroupRow, now: number): Promise<void> {
    if (!group.leaderSessionId) return;
    const lead = group.policy;
    const candidates = await this.options.repo.listNewLeaderRequests(
      group.groupId,
      LEADER_BATCH_MAX_REQUESTS,
    );
    if (candidates.length === 0) return;
    const oldestCreatedAt = candidates[0]!.createdAt;
    if (
      candidates.length < LEADER_BATCH_MAX_REQUESTS &&
      now - oldestCreatedAt < lead.dispatchCoalesceMs
    )
      return;
    const batchKey = leaderBatchKey(
      group.groupId,
      group.leaderSessionId,
      candidates.map((row) => row.requestId),
    );
    const commandId = leaderBatchCommandId(group.groupId, batchKey);
    const messageText = renderLeaderBatchMessage(group.groupId, batchKey, candidates);
    const changed = await this.options.repo.packBatch({
      groupId: group.groupId,
      requestIds: candidates.map((row) => row.requestId),
      batchKey,
      commandId,
      messageText,
      now,
    });
    if (changed === 0) return;
    const outcome = await this.sendLeaderCommand(group, commandId, messageText, now);
    await this.handleBatchSendOutcome(group, batchKey, outcome, now);
  }

  private async sendLeaderCommand(
    group: CoordinationGroupRow,
    commandId: string,
    messageText: string,
    _now: number,
  ): Promise<
    { ok: true } | { ok: false; reasonCode?: string; missing?: boolean; error?: unknown }
  > {
    if (!group.leaderSessionId) return { ok: false, reasonCode: "leader_missing", missing: true };
    const leaderSessionId = group.leaderSessionId;
    try {
      await this.options.tasks.resumeTask({
        taskId: leaderSessionId,
        workspacePath: group.workspacePath,
        ...(group.workspaceIdentity ? { workspaceIdentity: group.workspaceIdentity } : {}),
      });
    } catch (error) {
      return {
        ok: false,
        ...(isSessionMissingError(error)
          ? { missing: true, reasonCode: "proto.sessionNotFound" }
          : {}),
        error,
      };
    }
    const envelope = createHostCommandEnvelope({
      type: "sendText",
      sessionId: leaderSessionId,
      commandId,
      clientId: COORDINATION_CLIENT_ID,
      payload: { text: messageText, requestedDelivery: "queue" },
    });
    try {
      const ack = await this.options.agent.sendConversationCommandV4({
        workspacePath: group.workspacePath,
        ...(group.workspaceIdentity ? { workspaceIdentity: group.workspaceIdentity } : {}),
        envelope,
      });
      if (ackAccepted(ack)) return { ok: true };
      return {
        ok: false,
        ...(ack?.reasonCode ? { reasonCode: ack.reasonCode } : {}),
        ...(ack?.reasonCode === "proto.sessionNotFound" || isSessionMissingError(ack)
          ? { missing: true }
          : {}),
      };
    } catch (error) {
      return {
        ok: false,
        ...(isSessionMissingError(error)
          ? { missing: true, reasonCode: "proto.sessionNotFound" }
          : {}),
        error,
      };
    }
  }

  private async handleBatchSendOutcome(
    group: CoordinationGroupRow,
    batchKey: string,
    outcome: { ok: true } | { ok: false; reasonCode?: string; missing?: boolean; error?: unknown },
    now: number,
  ): Promise<void> {
    if (outcome.ok) {
      await this.options.repo.markBatchAccepted(batchKey, group.groupId, now);
      return;
    }
    await this.options.repo.markBatchFailed(batchKey, group.groupId, now);
    if (outcome.missing) {
      await this.ensureHumanRequest(group, {
        kind: "leader_missing",
        category: "leader_missing",
        severity: "critical",
        dedupeOpenKey: `leader-missing:${group.groupId}:${group.leaderSessionId ?? "none"}`,
        title: "组长会话已不存在，请人类 reassignLeader",
        payload: {
          leaderSessionId: group.leaderSessionId,
          batchKey,
          note: "P1 不自动新建组长；未闭合请求保留在库，请人类指定或新建组长。",
        },
      });
      return;
    }
    if (outcome.reasonCode === "proto.commandConflict") {
      await this.ensureHumanRequest(group, {
        kind: "leader_delivery_failed",
        category: "leader_delivery_failed",
        severity: "critical",
        dedupeOpenKey: `delivery-failed:${batchKey}`,
        title: "组长处置批次命令冲突，已停止重试",
        payload: { batchKey, reasonCode: outcome.reasonCode },
      });
      return;
    }
    const firstAttempt = await this.options.repo.batchFirstAttemptAt(batchKey, group.groupId);
    if (firstAttempt !== null && now - firstAttempt >= group.policy.batchResendFailureEscalateMs) {
      await this.ensureHumanRequest(group, {
        kind: "leader_delivery_failed",
        category: "leader_delivery_failed",
        severity: "critical",
        dedupeOpenKey: `delivery-failed:${batchKey}`,
        title: "组长处置批次连续 5 分钟未能接纳，请人类处理",
        payload: {
          batchKey,
          firstAttempt,
          reasonCode: outcome.reasonCode,
          note: "同 command_id 若已落库 failed 会持续回放 failed；需人类 reassignLeader 清批后重新打包。",
        },
      });
    }
  }

  private async ensureHumanRequest(
    group: CoordinationGroupRow,
    input: {
      kind: string;
      category?: string;
      severity?: "info" | "warn" | "critical";
      dedupeOpenKey?: string | null;
      fingerprint?: string | null;
      sessionId?: string | null;
      title: string;
      payload: unknown;
    },
  ): Promise<void> {
    await this.options.human.createRequest(group, {
      ...input,
      sessionId: group.leaderSessionId,
    });
  }

  private async processRemindersAndEscalations(
    group: CoordinationGroupRow,
    now: number,
  ): Promise<void> {
    const open = await this.options.repo.listSentOpenRequests(group.groupId);
    if (open.length === 0) return;
    const policy = group.policy;
    const dueForReminder: CoordinationRequestRow[] = [];
    for (const row of open) {
      if (row.firstDispatchedAt === null) continue;
      const age = now - row.firstDispatchedAt;
      const reminderAfter =
        row.severity === "critical" ? policy.ackReminderCriticalAfterMs : policy.ackReminderAfterMs;
      const escalateAfter =
        row.severity === "critical"
          ? policy.ackEscalateCriticalAfterMs
          : policy.ackEscalateHumanAfterMs;
      if (age >= escalateAfter) {
        await this.ensureHumanRequest(group, {
          kind: "leader_overdue",
          category: "leader_overdue",
          severity: row.severity,
          dedupeOpenKey: `overdue:${row.requestId}`,
          fingerprint: row.fingerprint,
          sessionId: row.sessionId ?? group.leaderSessionId,
          title: `组长超时未回执：${row.title}`,
          payload: {
            requestId: row.requestId,
            firstDispatchedAt: row.firstDispatchedAt,
            waitedMs: age,
            note: "纯时钟驱动；即使组长一直 running 也会报送人类。",
          },
        });
      } else if (row.reminderCount === 0 && age >= reminderAfter) {
        dueForReminder.push(row);
      }
    }
    // 同一批次的待提醒行合并成一条提醒；只提醒一轮，发送失败沿用落库快照重试。
    const byBatch = new Map<string, CoordinationRequestRow[]>();
    for (const row of dueForReminder) {
      const key = row.batchKey ?? row.requestId;
      const list = byBatch.get(key) ?? [];
      list.push(row);
      byBatch.set(key, list);
    }
    for (const [batchKey, rows] of byBatch) {
      const baseBatchKey = rows[0]!.batchKey ?? batchKey;
      const reminderCommandId = leaderReminderCommandId(group.groupId, baseBatchKey);
      const messageText = renderLeaderReminderMessage(group.groupId, baseBatchKey, rows);
      await this.options.repo.setReminderSnapshot(
        rows.map((row) => row.requestId),
        reminderCommandId,
        messageText,
        now,
      );
      await this.sendReminderSnapshot(
        group,
        rows.map((row) => row.requestId),
        reminderCommandId,
        messageText,
        now,
      );
    }
    // 之前已生成但发送失败（同一次 Engine 生命周期内）的提醒：按落库快照重试。
    const retryByCommand = new Map<string, { messageText: string; requestIds: string[] }>();
    for (const row of open) {
      if (row.reminderCount !== 1 || !row.reminderCommandId || !row.reminderMessageText) continue;
      if (
        this.reminderAttempted.has(row.reminderCommandId) &&
        !dueForReminder.some((r) => r.requestId === row.requestId)
      )
        continue;
      const entry = retryByCommand.get(row.reminderCommandId) ?? {
        messageText: row.reminderMessageText,
        requestIds: [],
      };
      entry.requestIds.push(row.requestId);
      retryByCommand.set(row.reminderCommandId, entry);
    }
    for (const [commandId, entry] of retryByCommand) {
      if (
        byBatch.size > 0 &&
        [...byBatch.values()].some((rows) => rows[0]?.reminderCommandId === commandId)
      )
        continue;
      if (this.reminderAttempted.has(commandId)) continue;
      await this.sendReminderSnapshot(group, entry.requestIds, commandId, entry.messageText, now);
    }
  }

  private async sendReminderSnapshot(
    group: CoordinationGroupRow,
    requestIds: string[],
    reminderCommandId: string,
    messageText: string,
    _now: number,
  ): Promise<void> {
    if (this.reminderAttempted.has(reminderCommandId)) return;
    const outcome = await this.sendLeaderCommand(group, reminderCommandId, messageText, _now);
    if (outcome.ok) {
      this.reminderAttempted.add(reminderCommandId);
      await this.options.repo.markReminderSent(requestIds, _now);
    }
  }
}

export function assertCoordinationGroupEnabled(
  group: CoordinationGroupRow | null,
): CoordinationGroupRow {
  if (!group) throw new CoordinationError("not_found", "组不存在");
  if (group.status === "ended") {
    throw new CoordinationError("disabled", "该圆桌已结束（只读）");
  }
  if (!group.enabled) throw new CoordinationError("disabled", "该组已停用");
  return group;
}

export function inboxCardsFromRows(rows: CoordinationInboxRow[]): CoordinationInboxCard[] {
  return rows.map(inboxRowToCard);
}

export function policySendSupported(
  delivery: "queue" | "guide",
  policy: CoordinationPolicy,
): boolean {
  return delivery === "queue" || policy.guideHourlyMax > 0;
}
