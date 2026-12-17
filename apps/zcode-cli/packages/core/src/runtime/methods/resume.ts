import { restorePermissionGrantMarker } from "../helpers/permission-grant-resume.js";
import { executionStateSchema, resolveExecutionState } from "@zcode/shared";
import { SESSION_ENTRY_EXECUTION_STATE } from "@zcode/contracts";
import {
  CoreErrorType,
  SessionEventType,
  createCoreError,
  traceContextToLogContext,
  formatGoalStateForModel,
  activeSessionMessages,
  hydrateReadFileStateFromSession,
  hydrateMessageHistoryFromSession,
  MessageHistoryImpl,
} from "../deps.js";
import type {
  EnvInfo,
  MessageWithParts,
  SessionEntryInfo,
  SessionEvent,
  SessionGoal,
  SessionId,
  SessionInfo,
  SessionTitleSource,
  TodoItem,
  TraceContext,
  TurnId,
  TurnState,
  ToolSchedule,
} from "../deps.js";
import { getLatestActiveSessionMessageId, isHiddenReminderMessage } from "../helpers/index.js";
import {
  INTERRUPT_MARKER_SOURCE,
  PROCESS_CRASH_MARKER_SOURCE,
} from "../../agent/message-history.js";
import { appendProcessCrashMarker } from "./interrupt-marker.js";
import type { ResumeSessionOptions, ResumeSessionResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { resetProjectMemoryRecall } from "../helpers/project-memory-recall.js";
import { restoreDynamicWorkflowActivationOnResume } from "./dynamic-workflow-activation.js";
import { reconcileOrphanedSubagentLifecycles } from "./subagent-lifecycle-reconciliation.js";
import { registerPersistedInputRevivalBinding } from "../../subagent/runner.js";
import { readLifecycleData } from "./subagent-lifecycle-persistence.js";
import {
  SESSION_ENTRY_SUBAGENT_LIFECYCLE,
  SESSION_ENTRY_SUBAGENT_MODEL_OVERRIDES,
} from "../deps.js";
import { readSubagentModelSelectionOverridesEntry } from "./steering.js";
import { restoreSessionFeaturesOnResume } from "../session-features/contract.js";
import { repairPersistedRemoteSessionPaths } from "../helpers/persisted-remote-session-path-repair.js";
import {
  restoreWorkspaceCheckpointEntries,
  restoreWorkspaceFileRewindEntries,
} from "./workspace-checkpoint-persistence.js";
import { mainTurnCacheHitAggregateFromMessages } from "./turn-model-step-usage.js";
import { loadPromptSnapshot } from "../helpers/prompt-snapshot.js";
import { stageSessionStartContext } from "./hooks.js";
import { collectPreviousRuntimeAgentInterruptions } from "./background-notifications.js";
import { collectPreviousRuntimeBashInterruptions } from "./previous-runtime-background-bash.js";
import { isSubagentDispatchToolName } from "../../tool/compat.js";
import { createTotalTokensBudgetState } from "../helpers/total-tokens-budget.js";

/**
 * fork 子会话在 fork 提示之后还没有输入时，SessionStart 用 fork，之后用 resume。
 * 由历史推出，不另存状态。
 */
function sessionStartSourceForResume(
  activeMessages: readonly MessageWithParts[],
): "resume" | "fork" {
  const forkNoticeIndex = activeMessages.findLastIndex(
    (message) => message.info.role === "user" && message.info.source === "fork",
  );
  if (forkNoticeIndex < 0) return "resume";
  const hasInputAfterFork = activeMessages
    .slice(forkNoticeIndex + 1)
    .some(
      (message) =>
        message.info.role === "user" && !message.info.summary && !isHiddenReminderMessage(message),
    );
  return hasInputAfterFork ? "resume" : "fork";
}

export function toScheduleState(
  this: AgentRuntimeInternal,
  schedule: ToolSchedule,
): TurnState["scheduledTools"] {
  return {
    items: schedule.items.map((item) => ({
      toolCallId: item.toolCallId,
      dependencies: item.dependencies,
      canRunParallel: item.canRunParallel,
    })),
    parallelGroups: schedule.parallelGroups,
    executionOrder: schedule.executionOrder,
  };
}

export async function resumeFromStore(
  this: AgentRuntimeInternal,
  options?: ResumeSessionOptions,
): Promise<ResumeSessionResult> {
  if (!this.sessionStore) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "Cannot resume session without a session store",
      { recoverable: false },
    );
  }

  const traceContext = options?.traceContext ?? this.rootTraceContext;
  const persistedSession = await this.sessionStore.getSession(this.sessionId);
  // 删除 = CLI 软删除（time_deleted）。归档已归 Host 组织态，CLI 不再有归档列；
  // 旧的 time.archived 判断永远为 false，这里改为拒绝恢复已软删除的会话。
  if (!persistedSession || persistedSession.time.deleted !== undefined) {
    throw createCoreError(CoreErrorType.SessionNotFound, `Session not found: ${this.sessionId}`, {
      context: { sessionId: this.sessionId },
      recoverable: true,
    });
  }
  const session = await repairPersistedRemoteSessionPaths(this.sessionStore, persistedSession, {
    onPersistenceFailure: (error) => {
      this.logger?.warn("Session path repair persistence failed; using in-memory repair", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session.path_repair.persist_failed",
        module: "core.runtime",
        sessionId: this.sessionId,
      });
    },
  });

  const messages =
    options?.persistedMessages ??
    (await this.sessionStore.messages({
      sessionID: this.sessionId,
    }));
  this.transcriptAgentOutputFiles = transcriptAgentOutputFiles(messages);
  const rewindTargetMessageId = session.revert?.targetMessageID;
  const rewindCreatedMessageId = session.revert?.createdMessageID;
  const rewindKeptMessageIds = session.revert?.keptMessageIDs;
  const branchCutAfterMessageId = session.revert?.branchCutAfterMessageID;
  this.branchGeneration = session.revert?.branchGeneration ?? 0;
  this.runtimeTaskRegistry.setActiveBranchGeneration?.(this.branchGeneration);
  if (messages.length === 0) {
    this.logger?.warn("Session resume loaded zero persisted messages", {
      ...traceContextToLogContext(traceContext),
      directory: session.directory,
      event: "session.resume.persisted_messages_zero",
      module: "core.runtime",
      rewindCreatedMessageId,
      rewindKeptMessageCount: rewindKeptMessageIds?.length ?? 0,
      rewindTargetMessageId,
      sessionId: this.sessionId,
    });
  }
  const persistedEnvInfo = extractPersistedEnvInfo(messages);
  if (persistedEnvInfo) {
    this.config.envInfo = persistedEnvInfo;
  }
  // shell 不从会话恢复：resume 入口已按当前设置初始化 selection，变化由环境公告告诉模型。

  this.workingDirectory = session.directory;
  this.config.taskType = session.taskType;
  if (this.config.memory) {
    // Memory root 必须使用会话落盘时的 workspace identity，不能沿用进程启动 workspace。
    this.config.memory.workspaceIdentity = session.workspaceID
      ? String(session.workspaceID)
      : undefined;
  }
  resetProjectMemoryRecall(this);
  this.messageHistory = new MessageHistoryImpl(() => this.now().getTime());
  this.contextBuilder = null;
  this.contextInitialized = false;
  // 修复原因：bootstrap 复用同一个 runtime 再次恢复时，原因还停在上一次 compaction；
  // 恢复后启动时重读的文件变化被写成"compaction 之后重读"。恢复等同新会话启动，回到 session_start。
  this.instructionRefreshReason = undefined;
  // token 预算计数器只在内存：恢复等同新会话启动，从零开始，下一条真实用户消息重新起算。
  this.totalTokensBudget = createTotalTokensBudgetState();
  // cold resume 的历史 hydration 会先清空 runtime-local read-state；必须在
  // Context 初始化前完成，确保随后单次加载的 MEMORY.md 状态与 provider 所见内容一致。
  const readFileStateHydration = await hydrateReadFileStateFromSession({
    branchCutAfterMessageId,
    markRestoredFromSession: true,
    messages,
    readFileState: this.readFileState,
    rewindCreatedMessageId,
    rewindKeptMessageIds,
    rewindTargetMessageId,
    workingDirectory: this.workingDirectory,
    workspaceRoot: this.workspaceRoot,
  });
  await this.ensureContextInitialized(traceContext);
  // 第一个轮次重建前缀前装好 prompt 快照，恢复后的请求发送会话记录的 system。
  await loadPromptSnapshot(this, traceContext);
  // 恢复的 envInfo 来自存储，不是刚读的 Git，不能当预取；恢复的窗口还没决定过时，下一次请求重新读取。
  this.sessionStartGitPrefetch = false;
  // 存储里的"是否仓库"不是本 runtime 读的；第一次环境公告重读一次，变化时宣告。
  this.repositoryRecheckPending = true;
  const recoveredCompactTimelineCount = await this.recoverInterruptedCompactTimelines(
    messages,
    traceContext,
  );
  // 冷接管时认领上一个进程丢下的子代理孤儿（spec subagent-lifecycle-orphan-reconciliation.md）：
  // 进程异常退出不会给正在跑的子代理任何结算机会，那类行会永久停在「只有 spawn」并被 roster
  // 报成 lost。这里把它落定成 interrupted，条数随 SessionResumed 事件一并留痕。
  const reconciledOrphanCount = await reconcileOrphanedSubagentLifecycles.call(this, traceContext);
  // 生命周期 entry 读一次、两个消费者共用。复活桥是纯内存登记表，进程重启后为空：按
  // 持久化 entry 把子代理重新挂回桥，让面板直发（v4 sendText）在重启后仍能找到结算 owner，
  // 否则那一轮跑完没有任何人通知父会话（spec `subagent-input-revival.md` D10）。放在对账
  // 之后：陈旧 running 已落定为终态。
  const lifecycleEntries = await readSubagentLifecycleEntries.call(this);
  restorePersistedSubagentInputRevival.call(this, lifecycleEntries);
  const hydration = await hydrateMessageHistoryFromSession({
    logger: this.logger,
    artifactStore: this.artifactStore,
    branchCutAfterMessageId,
    history: this.messageHistory,
    messages,
    rewindCreatedMessageId,
    rewindKeptMessageIds,
    rewindTargetMessageId,
    // 中断的 Agent 派发要把句柄写回模型面，否则父代理读历史时只剩「重开」一个选项，
    // 已花的 token 与已产出的工作全部作废（spec `subagent-continuation-copy.md` D4c）。
    subagentHandles: buildSubagentHandleTable(lifecycleEntries),
  });
  const activeMessages = activeSessionMessages(messages, {
    branchCutAfterMessageId,
    rewindCreatedMessageId,
    rewindKeptMessageIds,
    rewindTargetMessageId,
  });
  // compact preserved segment 会把 compact 前消息插回 provider 上下文，
  // 但它不是 compact 后时间线的 latest anchor，不能用于后续 compact parentID。
  const timelineActiveMessages = activeSessionMessages(messages, {
    branchCutAfterMessageId,
    includeCompactPreservedSegment: false,
    rewindCreatedMessageId,
    rewindKeptMessageIds,
    rewindTargetMessageId,
  });
  const latestAssistant = [...timelineActiveMessages]
    .reverse()
    .find((message) => message.info.role === "assistant");
  this.latestConversationMessageId = getLatestActiveSessionMessageId(timelineActiveMessages);
  this.latestAssistantMessageId = latestAssistant?.info.id;
  this.latestAssistantTurnId = latestAssistant?.info.anchor?.turnId as TurnId | undefined;
  this.lastAssistantCompletedAtMs =
    latestAssistant && "completed" in latestAssistant.info.time
      ? latestAssistant.info.time.completed
      : undefined;

  await restoreWorkspaceCheckpointEntries(this, traceContext);
  await restoreWorkspaceFileRewindEntries(this, traceContext);
  const restoredEvents = await this.eventStore.getEvents(this.sessionId);
  const restoredModeEvents = restoredEvents.filter(
    (event) =>
      event.type === SessionEventType.SessionCreated ||
      event.type === SessionEventType.SessionModeChanged,
  );
  const restoredMode =
    restoredModeEvents.length > 0 ? this.eventReducer.reduce(restoredModeEvents).mode : undefined;
  // 会话级子智能体覆盖：没有持久事实时保持空 Map，不继承任何默认值。
  // 权威顺序 = 落档 entry（真重启后仍存在）> 内存事件（同进程重开，事件可能还在）。
  const persistedOverrideEntries = await this.sessionStore?.sessionEntries?.({
    sessionID: this.sessionId,
    type: SESSION_ENTRY_SUBAGENT_MODEL_OVERRIDES,
  });
  let restoredOverrides = readSubagentModelSelectionOverridesEntry(
    persistedOverrideEntries?.at(-1)?.data,
  );
  if (!restoredOverrides) {
    const restoredOverrideEvents = restoredEvents.filter(
      (event) => event.type === SessionEventType.SubagentModelOverrideChanged,
    );
    if (restoredOverrideEvents.length > 0) {
      const overrides =
        this.eventReducer.reduce(restoredOverrideEvents).subagentModelSelectionOverrides;
      if (overrides) restoredOverrides = new Map(Object.entries(overrides));
    }
  }
  if (restoredOverrides) this.subagentModelSelectionOverrides = restoredOverrides;
  const resolvedMode = options?.modeOverride ?? restoredMode ?? session.permission?.mode;
  if (resolvedMode !== undefined) {
    // cold resume 会先把 checkpoint/rewind 等局部事件恢复到新的内存 eventStore。
    // 这些事件不携带 mode，若仅按“存在任意事件”reduce，会用默认 build 覆盖 headless yolo。
    // 只有权威 mode 事件能恢复历史值；本次 invocation 的显式/default mode 仍保持最高优先级。
    Object.assign(this.config, resolveExecutionState({ mode: resolvedMode }));
  }
  // 会话自己的新记录优先于项目偏好；旧记录仅兼容读取，不批量回填。
  const executionEntries = await this.sessionStore.sessionEntries?.({
    sessionID: this.sessionId,
    type: SESSION_ENTRY_EXECUTION_STATE,
  });
  const savedExecution = executionStateSchema.safeParse(executionEntries?.at(-1)?.data);
  if (savedExecution.success && options?.modeOverride === undefined) {
    Object.assign(this.config, savedExecution.data);
  }
  // 修复原因：子会话恢复曾沿用落盘的执行状态，父会话从 yolo 改为 build 后，恢复的子会话仍免审批执行命令；
  // 调用方给出的完整执行状态最后生效，覆盖上面的历史 mode 与落盘状态。
  if (options?.executionStateOverride) Object.assign(this.config, options.executionStateOverride);
  // onDemand 会话的工具面随记录恢复（launch.md「On demand: activation」）：entry 在场，或历史里
  // 有过 `/workflow` / 十个工具的调用。要在首轮之前完成，所以放在 resume 里而不是等下一次 turn。
  await restoreDynamicWorkflowActivationOnResume.call(this, messages);
  // 会话能力标签只增不减：entry ∪ 持久化历史，要在首个模型请求之前完成
  // （docs/design/v2/model/session-features-header.md「继承与恢复」）。
  await restoreSessionFeaturesOnResume.call(this, messages, traceContext);

  await restorePermissionGrantMarker(this, traceContext);

  this.mainTurnCacheHitAggregate = mainTurnCacheHitAggregateFromMessages({
    activeMessages,
    persistedMessages: messages,
  });
  // 隐藏提醒不是对话消息，不算一轮（与 rewind-message.ts 同一判据）。
  this.turnNumber = activeMessages.filter(
    (message) =>
      message.info.role === "user" && !message.info.summary && !isHiddenReminderMessage(message),
  ).length;
  this.sessionPersisted = true;
  await syncPersistedSessionTitleForResume.call(this, {
    restoredEvents,
    session,
    traceContext,
  });
  await this.discardPersistedPendingSteerInputs(traceContext);
  const previousRuntimeAgentNotice = await collectPreviousRuntimeAgentInterruptions
    .call(this, activeMessages)
    .catch((error: unknown) => {
      // 对账只补一条提醒；读取 child 失败不能让会话恢复失败。
      this.logger?.warn("Previous runtime agent reconciliation failed", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session.resume.previous_runtime_agents_failed",
        module: "core.runtime",
      });
      return undefined;
    });
  const previousRuntimeBashNotice = await collectPreviousRuntimeBashInterruptions
    .call(this, activeMessages)
    .catch((error: unknown) => {
      // 同上：后台 Bash 对账失败只告警，不阻断恢复。
      this.logger?.warn("Previous runtime background Bash reconciliation failed", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session.resume.previous_runtime_bash_failed",
        module: "core.runtime",
      });
      return undefined;
    });
  this.pendingPreviousRuntimeNotice =
    [previousRuntimeAgentNotice, previousRuntimeBashNotice].filter(Boolean).join("\n\n") ||
    undefined;
  const recoveredSteerInputCount = 0;
  const resumedTodos = await this.readSessionTodosForContext(traceContext);
  const resumedTarget = await this.readSessionTargetForContext(traceContext);
  this.injectTargetStateIntoMessageHistory(resumedTarget);

  // 上一轮是否没走完（宿主进程崩溃），两条证据都取自 hydration 的同一套判定：
  // 1) 最后一条 assistant 没有 time.completed —— 响应没走到结束就被进程死亡截断；
  // 2) 最后一轮仍有未完成的 tool part —— hydration 已为它合成 INTERRUPTED_TOOL_RESULT。
  // 这里只补一条边界标记，**绝不自动重放**被打断的回合：工具可能已经真正执行过
  // （写文件、发请求、扣费），重放会重复副作用。交给模型看到标记后自行决定是否继续。
  const interruptedTurn =
    (latestAssistant !== undefined &&
      "completed" in latestAssistant.info.time &&
      latestAssistant.info.time.completed === undefined) ||
    hydration.trailingInterruptedToolCount > 0;
  // 去重/幂等：
  // - 用户主动取消过的轮次已经有 interrupt_marker，不能把同一轮再标成崩溃；
  // - 上一次 resume 已补过 process_crash 时，重复恢复只保留那一条。
  if (interruptedTurn && !hasTrailingInterruptMarker(activeMessages)) {
    await appendProcessCrashMarker(this, traceContext);
  }

  const resumedEvent = this.createEvent(
    SessionEventType.SessionResumed,
    {
      directory: session.directory,
      interruptedToolCount: hydration.interruptedToolCount,
      interruptedTurn,
      messageCount: hydration.messageCount,
      partCount: hydration.partCount,
      recoveredCompactTimelineCount,
      reconciledOrphanCount,
      recoveredSteerInputCount,
      resumedTodoCount: resumedTodos.length,
      resumedTarget: resumedTarget?.status,
    },
    traceContext,
  );
  await this.appendEvent(resumedEvent, traceContext);
  const sessionStartHookResult = await this.runSessionStartHooks(
    sessionStartSourceForResume(activeMessages),
    traceContext,
    options?.abortSignal,
  );
  // 只打开会话不写库，否则每次打开都多一行；结果等下一轮会话写库后再提交。
  stageSessionStartContext(this, sessionStartHookResult.additionalContexts);

  if (messages.length > 0 && activeMessages.length === 0) {
    this.logger?.warn("Session resume produced zero active messages", {
      ...traceContextToLogContext(traceContext),
      activeMessageCount: activeMessages.length,
      appliedMessageCount: hydration.appliedMessageCount,
      directory: session.directory,
      event: "session.resume.active_messages_zero",
      hydrationMessageCount: hydration.messageCount,
      module: "core.runtime",
      persistedMessageCount: messages.length,
      recoveredCompactTimelineCount,
      rewindCreatedMessageId,
      rewindKeptMessageCount: rewindKeptMessageIds?.length ?? 0,
      sessionId: this.sessionId,
      rewindTargetMessageId,
    });
  }
  if (activeMessages.length > 0 && hydration.appliedMessageCount === 0) {
    this.logger?.warn("Session resume applied zero history messages", {
      ...traceContextToLogContext(traceContext),
      activeMessageCount: activeMessages.length,
      directory: session.directory,
      event: "session.resume.applied_messages_zero",
      hydrationMessageCount: hydration.messageCount,
      module: "core.runtime",
      persistedMessageCount: messages.length,
      recoveredCompactTimelineCount,
      rewindCreatedMessageId,
      rewindKeptMessageCount: rewindKeptMessageIds?.length ?? 0,
      rewindTargetMessageId,
      sessionId: this.sessionId,
    });
  }

  this.logger?.info("Session resumed", {
    ...traceContextToLogContext(traceContext),
    appliedMessageCount: hydration.appliedMessageCount,
    directory: session.directory,
    event: "session.resumed",
    interruptedToolCount: hydration.interruptedToolCount,
    interruptedTurn,
    messageCount: hydration.messageCount,
    module: "core.runtime",
    partCount: hydration.partCount,
    readFileStateRestoredCount: readFileStateHydration.restoredCount,
    readFileStateSkippedUnreadableEditCount: readFileStateHydration.skippedUnreadableEditCount,
    recoveredCompactTimelineCount,
    resumedTodoCount: resumedTodos.length,
    resumedTargetStatus: resumedTarget?.status,
    sessionId: this.sessionId,
    status: "completed",
  });

  return {
    ...hydration,
    directory: session.directory,
    // 中断 compact 恢复会写回 timeline part；bootstrap 不能继续把恢复前
    // messages 交给 V4，否则首帧会短暂复活 started/retrying 状态。
    persistedMessagesReloadRequired: recoveredCompactTimelineCount > 0,
    readFileStateRestoredCount: readFileStateHydration.restoredCount,
    readFileStateSkippedUnreadableEditCount: readFileStateHydration.skippedUnreadableEditCount,
    traceId: traceContext.traceId,
  };
}

async function syncPersistedSessionTitleForResume(
  this: AgentRuntimeInternal,
  input: {
    restoredEvents: SessionEvent[];
    session: SessionInfo;
    traceContext: TraceContext;
  },
): Promise<void> {
  const title = input.session.title.trim();
  if (!title) return;
  const source = input.session.titleSource ?? "generated";
  if (hasRestoredTitleEvent(input.restoredEvents, title, source)) return;

  // fork child 创建时 title 已写进 sessionStore，但复制历史不会复制父会话的
  // SessionTitleUpdated 事件。v4 live 投影只消费事件流，缺这条事件就会把列表标题降级成"新任务"。
  await this.appendEvent(
    this.createEvent(
      SessionEventType.SessionTitleUpdated,
      {
        previousTitle: "",
        source,
        title,
      },
      input.traceContext,
    ),
    input.traceContext,
  );
}

/**
 * 最后一轮（最后一条 assistant 之后）是否已有中断类标记。
 *
 * 用户取消时 `appendInterruptMarker` 就在被取消轮次末尾写了 `interrupt_marker`；
 * 上一次崩溃恢复补写的 `process_crash` 也在同一位置。两者都说明「这一轮已经被标注过」，
 * 不再重复写崩溃标记——既避免把用户主动取消误报成崩溃，也保证重复 resume 幂等。
 *
 * 只看最后一条 assistant 之后：更早轮次的标记属于更早的回合，不构成本轮的去重依据。
 */
function hasTrailingInterruptMarker(messages: readonly MessageWithParts[]): boolean {
  const lastAssistantIndex = messages.findLastIndex((message) => message.info.role === "assistant");
  return messages.slice(lastAssistantIndex + 1).some((message) => {
    const metadata = message.info.metadata;
    const runtimeMessage = metadata?.runtimeMessage;
    const persistedSource =
      runtimeMessage && typeof runtimeMessage === "object"
        ? (runtimeMessage as Record<string, unknown>).source
        : undefined;
    const source =
      message.info.semantics?.source ??
      (typeof persistedSource === "string" ? persistedSource : undefined) ??
      (typeof metadata?.source === "string" ? metadata.source : undefined);
    return source === INTERRUPT_MARKER_SOURCE || source === PROCESS_CRASH_MARKER_SOURCE;
  });
}

function hasRestoredTitleEvent(
  events: readonly SessionEvent[],
  title: string,
  source: SessionTitleSource,
): boolean {
  return events.some((event) => {
    if (event.type !== SessionEventType.SessionTitleUpdated) return false;
    const payload = event.payload as { source?: unknown; title?: unknown };
    return payload.title === title && payload.source === source;
  });
}

/**
 * 父 transcript 的 Agent part 记下的 agentId → 输出文件，冷恢复后 SendMessage 按它找子代理（只在内存里，不多一次 IO）。
 * 用全部消息而不是 active 分支：compact 之前、rewind 掉的 agent 也收进来，与进程内 registry 不按分支过滤一致。
 */
function transcriptAgentOutputFiles(messages: readonly MessageWithParts[]): Map<string, string> {
  const outputFiles = new Map<string, string>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== "tool" || !isSubagentDispatchToolName(part.tool)) continue;
      const { agentId, outputFile } = (part.metadata ?? {}) as Record<string, unknown>;
      if (typeof agentId === "string" && typeof outputFile === "string") {
        outputFiles.set(agentId, outputFile);
      }
    }
  }
  return outputFiles;
}

function extractPersistedEnvInfo(messages: MessageWithParts[]): EnvInfo | undefined {
  for (const message of messages) {
    if (message.info.role !== "user") {
      continue;
    }

    const envInfo = message.info.contextSnapshot?.envInfo;
    if (envInfo) {
      return envInfo;
    }
  }

  return undefined;
}

export async function readSessionTodosForContext(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<TodoItem[]> {
  if (!this.sessionStore) {
    return [];
  }

  try {
    return await this.sessionStore.readTodos({ sessionID: this.sessionId });
  } catch (error) {
    // Todo state is continuity context. If the store cannot read it, resume/compact can still
    // proceed from transcript history while surfacing the degradation in structured logs.
    this.logger?.warn("Failed to read session todos for context", {
      ...traceContextToLogContext(traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "todo.context.read.failed",
      module: "core.runtime",
      status: "failed",
    });
    return [];
  }
}

export async function readSessionTargetForContext(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<SessionGoal | null> {
  if (!this.sessionStore) {
    return null;
  }

  try {
    return await this.sessionStore.readTarget({ sessionID: this.sessionId });
  } catch (error) {
    // Goal state is continuity context. Resume should still work from transcript history
    // if goal storage is temporarily unavailable.
    this.logger?.warn("Failed to read session goal for context", {
      ...traceContextToLogContext(traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "target.context.read.failed",
      module: "core.runtime",
      status: "failed",
    });
    return null;
  }
}

export function injectTargetStateIntoMessageHistory(
  this: AgentRuntimeInternal,
  target: SessionGoal | null,
): void {
  const targetState = formatGoalStateForModel(target);
  if (!targetState) {
    return;
  }

  this.messageHistory.addAttachment(
    "resume_goal_state",
    [
      "The current session goal state was restored from session storage.",
      targetState,
      "Use it as the authoritative long-running objective unless a later GoalRead result or runtime goal event updates it.",
      "Do not mark the goal complete unless real evidence shows the objective has been achieved.",
      "A completed plan, todo list, checklist, or planning phase is not completion evidence unless the objective was only to produce that artifact.",
    ].join("\n"),
  );
}

/**
 * 读一次本会话的全部子代理生命周期 entry，供恢复期的两个消费者共用：
 * hydration 的句柄表（`subagent-continuation-copy.md` D4c）与复活绑定重建
 * （`subagent-input-revival.md` D10）。
 *
 * 读侧只有一处：`runtime/subagent_lifecycle` entry 经 `readLifecycleData` 解析（孤儿对账与
 * roster 投影共用同一函数，不为这里再写一份字段判读）。
 *
 * 失败只降级返回 undefined：两件事都是「把已知事实接回去」的优化，不是恢复的前提；读存储
 * 失败时会话仍必须能恢复。
 */
async function readSubagentLifecycleEntries(
  this: AgentRuntimeInternal,
): Promise<SessionEntryInfo[] | undefined> {
  const store = this.sessionStore;
  const sessionEntries = store?.sessionEntries;
  if (!store || !sessionEntries) return undefined;

  try {
    // 保留接收者再调用：`SqliteSessionStore.sessionEntries` 是原型方法，解构后裸调用会丢 `this`。
    return await sessionEntries.call(store, {
      sessionID: this.sessionId,
      type: SESSION_ENTRY_SUBAGENT_LIFECYCLE,
    });
  } catch (error) {
    this.logger?.warn("Failed to read subagent lifecycle entries on resume", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "subagent.lifecycle.read_failed",
      module: "core.runtime",
      sessionId: this.sessionId,
      status: "failed",
    });
    return undefined;
  }
}

/**
 * 父侧工具调用 id → agentId 的句柄表，供 hydration 把「中断的 Agent 派发」对回具体子代理
 * （spec `subagent-continuation-copy.md` D4c）。
 *
 * 缺 `parentToolCallId` 的行跳过——那是 spawn 早于本字段存在的旧数据，硬猜一个键只会让
 * hydration 查不到、白绕一圈。
 */
function buildSubagentHandleTable(
  entries: readonly SessionEntryInfo[] | undefined,
): Map<string, string> | undefined {
  if (!entries) return undefined;
  const handles = new Map<string, string>();
  const ambiguousCallIds = new Set<string>();
  const indexCallId = (callId: string | undefined, agentId: string): void => {
    if (!callId || ambiguousCallIds.has(callId)) return;
    const existing = handles.get(callId);
    // 修复原因：续跑会覆盖最新 parentToolCallId，但原 Agent part 仍按首次键寻址；两个键
    // 必须都进表。重复键指向不同 agent 时也不能“最后一个赢”，否则冷恢复会接错子代理。
    if (existing && existing !== agentId) {
      handles.delete(callId);
      ambiguousCallIds.add(callId);
      return;
    }
    handles.set(callId, agentId);
  };
  for (const entry of entries) {
    const facts = readLifecycleData(entry);
    if (!facts) continue;
    indexCallId(facts.initialParentToolCallId ?? facts.parentToolCallId, facts.agentId);
    indexCallId(facts.parentToolCallId, facts.agentId);
  }
  return handles.size > 0 ? handles : undefined;
}

/**
 * 把持久化的子代理重新挂回输入复活桥（spec `subagent-input-revival.md` D10）。
 *
 * 桥是纯内存登记表，进程重启后为空；但子会话、生命周期 entry 和父会话本身都还在库里。
 * 用户从父会话的子代理面板直发（v4 sendText）时，子 runtime 开轮找不到结算 owner，那一轮
 * 跑完父会话完全无感知：卡片停在中断、`ListAgents` 停在旧终态，父代理只能重开一个子代理。
 *
 * 这里按 entry 重建绑定——`options` / `registry` 取自**当前**父 runtime（所以必须由父会话
 * 自己恢复时登记），请求由 entry 重建。已存在活绑定（同进程派发/续跑）时跳过，绝不覆盖。
 */
export function restorePersistedSubagentInputRevival(
  this: AgentRuntimeInternal,
  entries: readonly SessionEntryInfo[] | undefined,
): void {
  const options = this.subagentPortOptions;
  // 没有自建端口（子代理被禁用 / 宿主注入了端口）就没有可登记的结算能力，保持无绑定降级。
  if (!options || !entries) return;

  let restored = 0;
  for (const entry of entries) {
    const facts = readLifecycleData(entry);
    if (!facts) continue;
    const registered = registerPersistedInputRevivalBinding({
      agentId: facts.agentId,
      // 持久化 JSON 丢品牌，但该值由 createSessionId 产出，跨这个边界收回 SessionId 是安全的。
      childSessionId: facts.childSessionId as SessionId,
      parentSessionId: this.sessionId,
      options,
      registry: this.runtimeTaskRegistry,
      request: {
        sessionId: this.sessionId,
        parentToolCallId: facts.parentToolCallId ?? facts.agentId,
        agentType: facts.agentType,
        description: facts.description,
        // 原文 prompt 不落 lifecycle entry；复活开轮时由子 runtime 从自己的首条真实
        // user 消息补回（runner 的 `readInitialPrompt`），不在这里编一个。
        prompt: "",
        workingDirectory: this.workingDirectory,
        workspaceRoot: this.workspaceRoot,
        trace: this.rootTraceContext,
      },
    });
    if (registered) restored += 1;
  }

  if (restored > 0) {
    this.logger?.info("Restored subagent input revival bindings", {
      event: "subagent.input_revival.restored",
      module: "core.runtime",
      restoredCount: restored,
      sessionId: this.sessionId,
      status: "completed",
    });
  }
}
