/* eslint-disable max-lines -- subagent runner 集中维护前台/后台生命周期、registry 与 notification 顺序，拆分前需要先稳定生命周期边界。 */
// ============================================================
// Subagent Runner
// ============================================================

import type { GetAgentDefinitions } from "./definitions.js";
import {
  AgentErrorCode,
  CoreErrorType,
  DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS,
  HookEventName,
  INPUT_PREEMPTION_ABORT_REASON_KIND,
  SessionEventType,
  createChildTraceContext,
  createCoreError,
  createSessionEvent,
  createSessionId,
  createTraceId,
  getModelUsageTotalTokens,
  hasModelUsage,
  isCoreError,
  isInputPreemptionAbortReason,
  traceContextToLogContext,
  withAgentFailureHandback,
  type AgentBackgroundedOutput,
  type BackgroundResultOriginMeta,
  type AgentCompletedOutput,
  type AgentOutput,
  type CoreError,
  type InputPreemptionHandling,
  type Logger,
  type ModelUsage,
  type SessionEvent,
  type SessionId,
  type SubagentLaunchOptions,
  type SubagentLaunchRequest,
  type SubagentPort,
  type SubagentRunOptions,
  type SubagentRunRequest,
  type SubagentSendMessageOptions,
  type SubagentSendMessageRequest,
  type SubagentSendMessageResult,
  type SubagentStartOptions,
  type SubagentStartRequest,
  type SubagentStopOptions,
  type SubagentTaskSnapshot,
  type SubagentWaitOptions,
  type TraceContext,
  type TurnId,
  type TurnSteerInput,
  type TurnSteerResult,
} from "@zcode/contracts";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { HookRunner } from "../hooks/types.js";
import {
  isBuiltInExploreAgentProfile,
  normalizeAgentProfiles,
  type AgentProfile,
  type BuiltInSubagentModelSelectionOverrides,
} from "./profile.js";
import { EXPLORE_AGENT_ALLOWED_TOOLS } from "./explore-tools.js";
import {
  formatLocalAgentTaskNotification,
  formatLocalAgentTaskRevivedNotification,
  localAgentSubagentResult,
  type LocalAgentTaskNotificationInput,
} from "./completion-notification.js";
import { classifySubagentFailure, formatSubagentFailureGuidance } from "./failure-recovery.js";
import { createSubagentMessageSink } from "./message-steering.js";
import {
  getInputRevivalBinding,
  registerInputRevivalBinding,
  requestStopInputRevivalTurn,
  type SubagentInputRevivalBindingBase,
} from "./input-revival-bridge.js";
import { filterSubagentChildToolNames } from "./tool-policy.js";
import { runtimeTaskTypeOf } from "../runtime-task/notification-policy.js";
import {
  ErrorPayloadRole,
  selectExecutionErrorMessage,
  withErrorPayloadRole,
} from "../errors/error-payload.js";
import {
  InMemoryRuntimeTaskRegistry,
  isTerminalRuntimeTask,
  type RuntimeTaskMessage,
  type RuntimeTaskMessageSink,
  type RuntimeTaskRegistry,
  type RuntimeTaskSnapshot,
} from "../runtime-task/registry.js";
import { getSubagentSeatGate, type SubagentSeatGate, type SubagentSeatLease } from "./seat-gate.js";

/** 子代理主循环模型 step 的 querySource；runtime 的 querySourceForTask 与报告回退共用这一份。 */
export const SUBAGENT_QUERY_SOURCE = "subagent";

export interface ExploreSubagentRuntimeRequest {
  agentId: string;
  /** 本次执行；child 事件按它归属，SendMessage 恢复成新执行后，旧执行的迟到事件不再计入。 */
  executionId?: string;
  agentType: string;
  allowedTools: readonly string[];
  /** 每次读取都返回 runtime task registry 的当前 foreground/background 状态。 */
  background: boolean;
  disallowedTools?: readonly string[];
  sessionId: SessionId;
  description: string;
  maxTurns?: number;
  /** child session 已持久化且可被 projection/query 读取后、首次模型执行前调用。 */
  onSessionReady?: () => Promise<void>;
  /** child runtime 每条已落库事件的旁路通知；runner 只用它收集本次运行的模型用量事件。 */
  onEvent?: (event: SessionEvent) => void;
  /**
   * 后台启动的子代理一轮结束、还有自己的后台工作时调用（07-subagent.md「子代理自己的后台工作」），带这次运行
   * 到此为止的结果与还在运行的后台任务。前台启动的子代理不调用。
   */
  onParked?: (state: SubagentParkedState) => void;
  /** parked 之后 child runtime 开始新的一轮时调用。 */
  onUnparked?: () => void;
  permissionMode?: AgentProfile["permissionMode"];
  prompt: string;
  profile: AgentProfile;
  registerMessageSink?: (sink: RuntimeTaskMessageSink) => void;
  /**
   * child runtime 开始关闭时调用，在返回执行结果之前同步调用，交出关闭的 promise（不会 reject）。runner 把它记在
   * agentId 名下：执行结果和终态不等它，SendMessage 恢复和 port 关闭要等（07-subagent.md「子代理自己的后台工作」）。
   * 由 runner 的 runExploreAgent 包装设置，调用方不用传。
   */
  registerCleanup?: (cleanup: Promise<void>) => void;
  reportActivity?: () => void;
  resumeFromStore?: boolean;
  systemPrompt?: string;
  workingDirectory: string;
  workspaceRoot: string;
  traceContext: TraceContext;
}

export interface ExploreSubagentRuntimeResult {
  response: string;
  traceId: TraceContext["traceId"];
  events: SessionEvent[];
}

export interface SubagentParkedState {
  /** 这次运行到此为止的回复与 child 事件，中间通知的报告与用量从这里取。 */
  result: Pick<ExploreSubagentRuntimeResult, "events" | "response">;
  /** child registry 里还在运行的后台任务。 */
  runningBackgroundTasks: readonly RuntimeTaskSnapshot[];
}

export interface ParentTaskNotificationCommand {
  originMeta: BackgroundResultOriginMeta;
  text: string;
  traceContext: TraceContext;
  taskId: string;
  /**
   * 宣告时任务的 registry 终态。投递时若 registry 显示同一任务又活了（复活/重臂），
   * 这条快照会被消解、不进父代理上下文（spec background-notification-supersession.md D2）。
   */
  announcedTaskStatus?: string;
}

export type EnqueueParentTaskNotification = (
  notification: ParentTaskNotificationCommand,
) => undefined;

export interface ExploreSubagentPortOptions {
  /** runtime 工厂保留的子实例（含 turn 已结束但仍有辅助工作）由同一 owner 释放。 */
  closeOwnedRuntimes?: () => Promise<void>;
  runExploreAgent: (
    request: ExploreSubagentRuntimeRequest,
    options?: SubagentRunOptions,
  ) => Promise<ExploreSubagentRuntimeResult>;
  emitParentEvent: (event: SessionEvent, traceContext: TraceContext) => Promise<void>;
  // background completion 必须同步写入父 runtime command queue；
  // 返回 undefined 可让 TypeScript 拒绝 async enqueue，避免 fake-notified。
  enqueueParentTaskNotification?: EnqueueParentTaskNotification;
  outputRootDir?: string;
  /**
   * 用户 / 项目 / 插件 profile 的**迟绑定**读取（spec `subagent-settings-sync.md` D3）：
   * 每次派发现算，profile 清单热重载后下一发即生效。
   * 与 `maxConcurrentSubagents` 同一模式：端口不得持有构造期副本。
   */
  getProfiles?: () => readonly AgentProfile[];
  /**
   * 内置子代理模型覆盖**迟绑定**读取（同上）：每次派发现算 built-in profiles，
   * 设置页热更新 runtime config 后下一发即生效。
   */
  getBuiltInModelSelectionOverrides?: () => BuiltInSubagentModelSelectionOverrides;
  /**
   * child session 最后一次落盘的时间（毫秒），session 不存在时返回 undefined。冷恢复后 SendMessage 找回子代理时
   * 用它判断 child 还在不在、上一次运行是否已被进程退出中断；缺省时只恢复已写下终态的子代理。
   */
  readChildSessionUpdatedAt?: (childSessionId: SessionId) => Promise<number | undefined>;
  /**
   * 父 transcript 的 Agent part 记下的子代理输出文件（父会话 resume 时建的内存索引）。冷恢复后 SendMessage 只按它
   * 找 metadata.json，不按当前存储配置推算；没有记录（旧 transcript、to 写错）时返回 undefined。
   */
  findTranscriptAgentOutputFile?: (agentId: string) => string | undefined;
  profiles?: readonly AgentProfile[];
  getAgentDefinitions?: GetAgentDefinitions;
  builtInModelSelectionOverrides?: Partial<
    Record<"general-purpose" | "Explore", import("@zcode/shared").ModelSelection>
  >;
  builtInModelInheritParent?: readonly ("general-purpose" | "Explore")[];
  runtimeTaskRegistry?: RuntimeTaskRegistry;
  createAgentId?: () => string;
  /**
   * 按 agentId 从持久化数据重建一个**终态** task 快照（spec `subagent-session-messaging.md` D9）。
   *
   * 进程重启后 registry 是空的，`agent_*` 在内存里查不到；但子会话与 lifecycle entry 都还在
   * 库中。没有这条回落，`SendMessage(to: "agent_*")` 会报「No active local_agent task found」——
   * 而 agent 其实没消失，只是不在内存里。端口不直接依赖 session store，由调用方注入读取。
   */
  findPersistedSubagentTask?: (
    agentId: string,
  ) => Promise<RuntimeTaskSnapshot | undefined> | RuntimeTaskSnapshot | undefined;
  getAllowedTools?: (profile: AgentProfile) => readonly string[];
  inactivityTimeoutMs?: number;
  autoBackgroundMs?: number;
  /**
   * 进程级驻留座位闸门的容量读数（配置 `subagents.maxConcurrent`，缺省 10）。
   * 每次派发等座时迟绑定读取：改配置后新派发生效，不召回已在跑的。
   */
  maxConcurrentSubagents?: number;
  /** 座位闸门（缺省进程级单例）；测试注入独立实例以隔离进程级计数。 */
  seatGate?: SubagentSeatGate;
  logger?: Logger;
  /** 父 runtime 的 hook runner；存在时在 SubagentSpawned/SubagentStopped 发射点同步跑生命周期 hook。 */
  hookRunner?: HookRunner;
  /** P3：父 runtime 的消息历史注入回调；生命周期 hook 返回 additionalContext 时调用。 */
  injectHookAdditionalContext?: (
    eventName: HookEventName,
    additionalContexts: readonly string[],
  ) => void;
}

/**
 * 闲时轮（借用前台模型）禁止后台。Agent 默认语义已是后台，此时不能报错，只能降级为前台
 * （等同 wait:true）。沿用旧文案，让模型与用户都能看见这次没有真的后台执行。
 */
const BACKGROUND_DENIED_FOREGROUND_NOTICE =
  "Idle-time tasks do not support background agents. This agent ran in the foreground (equivalent to wait: true) instead.";

/** 降级说明追加在子代理正文之后，避免覆盖它自己的最终回复。 */
function withBackgroundDeniedNotice(output: AgentOutput): AgentOutput {
  if (output.status !== "completed") return output;
  return {
    ...output,
    content: [...output.content, { text: BACKGROUND_DENIED_FOREGROUND_NOTICE, type: "text" }],
  };
}

export function createExploreSubagentPort(options: ExploreSubagentPortOptions): SubagentPort {
  const pending = new Set<Promise<unknown>>();
  const cleanupErrors: unknown[] = [];
  const shutdown = new AbortController();
  let closed = false;
  let closePromise: Promise<void> | undefined;
  // agentId → 这个 agent 当前执行还没结束的工作（07-subagent.md「SendMessage 当前范围」）：child 执行、child runtime
  // 的关闭（失败时句柄留给 owner 关闭）、后台运行与收尾、停止入口的收尾、恢复的准备、启动阶段补写的终态事件。task 是
  // 终态不代表这些工作已结束；这里有记录时 SendMessage 不恢复。前台启动的收尾在 Agent 结果返回前做完：child 自己
  // 结束时，模型拿到 agentId 时只可能还剩 child runtime 的关闭；中止时还可能剩 child 执行和启动阶段补写的终态事件。
  const agentWork = new Map<string, Set<Promise<unknown>>>();
  const track = <T>(work: Promise<T>, critical = false, agentId?: string): Promise<T> => {
    pending.add(work);
    if (agentId !== undefined) {
      const works = agentWork.get(agentId) ?? new Set<Promise<unknown>>();
      works.add(work);
      agentWork.set(agentId, works);
    }
    const release = (): void => {
      pending.delete(work);
      if (agentId === undefined) return;
      const works = agentWork.get(agentId);
      works?.delete(work);
      if (works?.size === 0) agentWork.delete(agentId);
    };
    void work.then(release, (error: unknown) => {
      release();
      if (critical) cleanupErrors.push(error);
    });
    return work;
  };
  const runExploreAgent = options.runExploreAgent;
  const emitParentEvent = options.emitParentEvent;
  // 同一 agent 的生命周期事件必须共用一条写链；stopTask 才能排在已发起的 Spawned 后。
  // 失败只拒绝本次写入，不能成为下一条事件的永久前置拒绝。
  const lifecycleWriteChains = new Map<string, Promise<void>>();
  options = {
    ...options,
    emitParentEvent: (event, traceContext) => {
      const agentId = subagentLifecycleEventAgentId(event);
      if (!agentId) return emitParentEvent(event, traceContext);
      const previous = lifecycleWriteChains.get(agentId) ?? Promise.resolve();
      const write = previous
        .catch(() => undefined)
        .then(() => emitParentEvent(event, traceContext));
      lifecycleWriteChains.set(agentId, write);
      const release = (): void => {
        if (lifecycleWriteChains.get(agentId) === write) lifecycleWriteChains.delete(agentId);
      };
      void write.then(release, release);
      return write;
    },
    runExploreAgent: (request, runOptions) => {
      // child runtime 的关闭也记在 agentId 名下。直接设在这次调用新建的 request 上，不复制：request.background
      // 是 getter，复制会固定成启动时的值。
      request.registerCleanup = (cleanup) => void track(cleanup, false, request.agentId);
      // task 记为终态时 child 可能还在收尾（看门狗超时、停止后），abort 后也可能一直不 settle：按 agentId 记下，
      // settle 才算这次执行的 child 结束，不用 registry 状态或超时推断。
      return track(
        runExploreAgent(request, {
          ...runOptions,
          signal: runOptions?.signal
            ? AbortSignal.any([runOptions.signal, shutdown.signal])
            : shutdown.signal,
        }),
        false,
        request.agentId,
      );
    },
  };
  const registry = options.runtimeTaskRegistry ?? new InMemoryRuntimeTaskRegistry();
  const abortControllers = new Map<string, AbortController>();
  const borrowedForegroundAgentIds = new Set<string>();
  // 迟读而非构造期烘焙：配置热重载（内置覆盖 / 插件覆盖 / 启用状态）只改 runtime config，
  // 端口在每次派发时按当前值现算 profile 清单。getAgentDefinitions 是最完整的源
  // （已含内置覆盖归一化），先于本地 getProfiles 回调；两者都缺时才落回构造期的 profiles。
  const resolveProfiles = () =>
    normalizeAgentProfiles(options.getProfiles?.() ?? options.profiles ?? [], {
      builtInModelSelectionOverrides:
        options.getBuiltInModelSelectionOverrides?.() ?? options.builtInModelSelectionOverrides,
      // 合并 B3：迟绑定骨架保留 fork 的 resolveProfiles，补传上游 builtInModelInheritParent（跟随主模型名单）。
      builtInModelInheritParent: options.builtInModelInheritParent,
    });
  const getProfiles = () => options.getAgentDefinitions?.().activeAgents ?? resolveProfiles();
  const autoBackgroundMs = normalizeAutoBackgroundMs(options.autoBackgroundMs);

  const port: SubagentPort & { start: NonNullable<SubagentPort["start"]> } = {
    async launch(
      rawRequest: SubagentLaunchRequest,
      launchOptions?: SubagentLaunchOptions,
    ): Promise<AgentOutput> {
      const { profile, request } = resolveAgentProfileForRequest(getProfiles(), rawRequest);
      const executionRequest = toSubagentExecutionRequest(request);
      const waitRequested = rawRequest.wait === true;
      const profileRequestsBackground = profile.background === true;
      const backgroundDenied = launchOptions?.modelOverride?.background === "deny";
      // 后台路径有意不带 `callModelSelection`（调用级 `Agent.model` 的**选型**）：`start` 只接
      // 普通 Model 继承，没有「选型」通道，SendMessage 复活同样没有。这是记录在案的不对称——
      // 调用级选型只在本次前台 run 生效，工具描述与 contracts 的 `callModelSelection` 都明说了
      // 这一点，不要让两处看起来一致。
      // 例外是 `callModelInherit`：它不是选型而是「别用 profile 的选择」，不需要 Model 实例与
      // request dependencies，所以两条路都带（否则用户要的「这一发跟着会话走」在默认的后台
      // 派发下会被静默丢掉）。`onChildSessionReady` 同理两条路都带：它是子会话就绪的回执，
      // 与启停前后台无关。
      const startBackground = () =>
        port.start(executionRequest, {
          signal: launchOptions?.signal,
          ...(launchOptions?.model ? { model: launchOptions.model } : {}),
          ...(launchOptions?.callModelInherit ? { callModelInherit: true as const } : {}),
          ...(launchOptions?.modelOverride ? { modelOverride: launchOptions.modelOverride } : {}),
          ...(launchOptions?.onChildSessionReady
            ? { onChildSessionReady: launchOptions.onChildSessionReady }
            : {}),
        });
      // Agent 总在后台运行（开关打开）：本次执行禁止后台时改为前台运行，不报错（07-subagent.md「ZCode 当前实现」）。
      // 不能沿用下面的报错分支：总在后台时每个 Agent 调用都“请求后台”，禁止后台的执行里会全部失败。
      // `wait: true` 优先于 alwaysBackground：否则 fork 的 Agent(wait:true) 会静默变后台。
      if (rawRequest.alwaysBackground === true && !waitRequested) {
        return backgroundDenied ? port.run(executionRequest, launchOptions) : startBackground();
      }
      // 修复原因：这条硬冲突必须排在 alwaysBackground 分支**之后**。总在后台时每次调用都「请求后台」，
      // 禁止后台的执行里会全部撞上它——正是上面那条注释要避免的形态。只有开关关闭（或显式 wait 优先
      // 落回前台判断）时才按 profile 语义报错：profile 显式配置的后台 + 闲时轮借用前台模型是硬冲突，
      // 保持 BACKGROUND_UNAVAILABLE，不用「前台化」静默改写配置语义（spec 失败语义：文案不变）。
      if (profileRequestsBackground && backgroundDenied) {
        throw createCoreError(
          CoreErrorType.ToolExecutionFailed,
          "Idle-time tasks do not support background agents. Run this agent in the foreground.",
          {
            context: {
              code: AgentErrorCode.BACKGROUND_UNAVAILABLE,
              agentType: rawRequest.agentType,
              parentToolCallId: rawRequest.parentToolCallId,
            },
            recoverable: true,
          },
        );
      }
      // 上游「可选后台」形态的判据：wait 优先，其次 run_in_background / profile。
      const upstreamBackgroundRequested = waitRequested
        ? false
        : rawRequest.runInBackground === true || profileRequestsBackground;
      // fork「缺省即后台」：只有显式 wait:true 才前台，profile 显式要求后台时仍后台。
      const forkBackgroundRequested = !waitRequested || profileRequestsBackground;
      // 修复原因：只有开关**显式关闭**（alwaysBackground === false）才用上游表达式。字段缺席必须沿用
      // fork 的缺省即后台——否则老调用方拿到的是上游「省略即前台」，Agent 会静默从前台语义变成前台等待。
      const backgroundRequested =
        rawRequest.alwaysBackground === false
          ? upstreamBackgroundRequested
          : forkBackgroundRequested;
      if (backgroundRequested) {
        if (backgroundDenied) {
          // 走到这里后台只可能来自「默认」或模型显式 run_in_background（profile 显式后台上面已拒绝）。
          // 闲时轮不能后台，但默认路径若报错会让闲时每一发 Agent 都失败，只能降级为前台（等同 wait:true），
          // 并把降级如实写进结果与日志。
          options.logger?.warn(BACKGROUND_DENIED_FOREGROUND_NOTICE, {
            ...traceContextToLogContext(request.trace),
            agentType: request.agentType,
            event: "subagent.background.downgraded",
            module: "core.subagent",
            parentToolCallId: request.parentToolCallId,
            status: "started",
          });
          return withBackgroundDeniedNotice(await port.run(executionRequest, launchOptions));
        }
        return startBackground();
      }
      return port.run(executionRequest, launchOptions);
    },

    async run(
      rawRequest: SubagentRunRequest,
      runOptions?: SubagentRunOptions,
    ): Promise<AgentOutput> {
      const { profile, request } = resolveAgentProfileForRequest(getProfiles(), rawRequest);
      const lifecycle = createSubagentLifecycle(options, request, profile);
      const startedAt = new Date(lifecycle.startedAt);
      // 只有 deny 的 override 才占住前台；background: "allow"（闲时任务）允许被自动转后台。
      const hasForegroundModelOverride = runOptions?.modelOverride?.background === "deny";

      registry.register(
        createRuntimeTaskSnapshot({
          isBackgrounded: false,
          lifecycle,
          request,
          startedAt,
          status: "running",
          ...(hasForegroundModelOverride ? { foregroundModelOverride: true } : {}),
        }),
      );
      registerInputRevivalBindingForTask(options, registry, request, lifecycle);
      try {
        await writeAgentMetadataFile(lifecycle, request, "running");
      } catch (error) {
        // 启动元数据写入失败时，child runtime 还没有开始执行；
        // 保留 running task 会让父 runtime 误以为仍有后台任务并持续 defer。按 registry 处理，与就绪前失败同一规则。
        if (
          settleSubagentSetupFailure(registry, lifecycle, () =>
            registry.remove(lifecycle.agentId),
          ) === "stopped"
        ) {
          throw createSubagentStoppedByUserError(lifecycle, request);
        }
        throw error;
      }

      // 立即发送抢占时的唯一判断：executor 调用它；前台等待中本 run 也在同一次 abort 里调用，两次结果一致。
      // 只有前台等待中（race 期间）才认领：转后台后本 run 在几个微任务内返回启动结果，executor 仍能及时取消。
      // 启动阶段、收尾阶段（child 已完成、失败或闲置超时）、本次执行禁止后台或任务已结束时照旧取消。
      let claimable = false;
      const decideInputPreemption = (): InputPreemptionHandling => {
        if (!claimable) return "cancel";
        if (registry.get(lifecycle.agentId)?.isBackgrounded === true) return "wait";
        if (!registry.requestBackground(lifecycle.agentId)) return "cancel";
        options.logger?.info("Foreground subagent moved to background", {
          ...traceContextToLogContext(lifecycle.runTraceContext),
          agentId: lifecycle.agentId,
          event: "subagent.foreground.backgrounded",
          module: "core.subagent",
          parentToolCallId: request.parentToolCallId,
          trigger: INPUT_PREEMPTION_ABORT_REASON_KIND,
        });
        return "wait";
      };
      runOptions?.inputPreemption?.register(decideInputPreemption);
      const taskAbort = createSubagentTaskAbortController(
        abortControllers,
        lifecycle.agentId,
        runOptions?.signal,
        // 调用方没传接管点时不接管：父级 abort 一律取消 child。
        runOptions?.inputPreemption ? decideInputPreemption : undefined,
      );
      // 进程级座位闸门：等座放在看门狗武装**之前**——等座是合法等待（有人在跑才有座可等），
      // 不该吃 inactivity 计时被误杀；取消能力由 taskAbort 提供（父 signal / TaskStop）。
      // 失败走与元数据写失败同形的清理：没有 child runtime 在跑，不留下 fake running 条目。
      let seat: SubagentSeatLease | undefined;
      try {
        seat = await acquireSubagentSeat(options, taskAbort.signal);
      } catch (error) {
        taskAbort.dispose();
        registry.remove(lifecycle.agentId);
        throw error;
      }
      if (hasForegroundModelOverride) {
        borrowedForegroundAgentIds.add(lifecycle.agentId);
      }
      const activityWatchdog = createTaskActivityWatchdog(options, request, lifecycle, taskAbort);
      const readyGate = createSubagentSessionReadyGate();
      // 本次运行的模型用量事件（完成的 step 与失败请求）。成功路径读 childResult.events；child turn
      // 报错时 events 不随错误返回，失败交接（部分报告、usage）与转后台后的失败通知只能从这里取。
      const runModelEvents: SessionEvent[] = [];
      // 已发起的 SubagentSpawned 写入；启动阶段的 catch 据此决定是否补写终态、补写排在哪次写入之后。
      let spawnedWritten: Promise<void> | undefined;
      // onSessionReady 入口即代表 child 已真实落盘；更早的失败不能给出可续跑身份。
      let childReady = false;
      // child persistence/resume 可能在 onSessionReady 前永久挂起；watchdog 和
      // abort guard 必须覆盖完整 setup，而不能把 Ready 当成取消能力的安装边界。
      activityWatchdog.start();
      const completionPromise = runAgentToCompletion(
        options,
        request,
        lifecycle,
        registry,
        {
          signal: taskAbort.signal,
          ...(runOptions?.model ? { model: runOptions.model } : {}),
          ...(runOptions?.modelOverride ? { modelOverride: runOptions.modelOverride } : {}),
          // 前台通道是调用级 `Agent.model` 唯一的去处（后台 start 与复活都不带它）。
          ...(runOptions?.callModelSelection
            ? { callModelSelection: runOptions.callModelSelection }
            : {}),
          // 显式继承两条路都带（见 launch 的后台分支注释）。
          ...(runOptions?.callModelInherit ? { callModelInherit: true as const } : {}),
        },
        {
          reportActivity: activityWatchdog.reportActivity,
          onEvent: collectRunModelEvents(lifecycle, runModelEvents),
        },
        {
          onSessionReady: async () => {
            childReady = true;
            const spawnedPayload = createForegroundSubagentSpawnedPayload(
              options,
              request,
              lifecycle,
            );
            // 修复原因：启动阶段被停止后 child 的持久化照样做完并调用这里。原来只看 Spawned 是否已开始写：
            // stopTask 先提交 killed、Spawned 还没开始写时，前台任务要等 SubagentStopped(stopped) 写完才取消
            // child，这期间仍会写出排在终态之后的 Spawned，投影把子代理改回运行中。宣布开始运行前后都读
            // registry（三个入口共用 announceSubagentStart）；拒绝的错误只用来结束 child，Agent 的结果由启动
            // catch 按 registry 决定。
            await announceSubagentStart({
              lifecycle,
              onChildSessionReady: runOptions?.onChildSessionReady,
              onSpawnedWrite: (write) => {
                spawnedWritten = write;
              },
              options,
              payload: spawnedPayload,
              registry,
              request,
              signal: taskAbort.signal,
            });
            // 合并 B4/B5：上游 announce 骨架后补跑 fork 生命周期 hooks（payload 同一份）。
            await runSubagentLifecycleHooks(
              options,
              SessionEventType.SubagentSpawned,
              request,
              spawnedPayload,
            );
            readyGate.resolve();
          },
        },
      );
      void completionPromise.catch((error: unknown) => readyGate.reject(error));
      try {
        await guardSubagentPromiseWithAbort(
          readyGate.promise,
          request,
          lifecycle,
          taskAbort.signal,
        );
      } catch (error) {
        // 父级 abort 可能只是普通 Error，不能只靠 catch 到的错误类型判断取消；watchdog 也复用该 signal，
        // 但它的 CoreError 是超时失败事实，不能一并当成用户取消。
        const isCancellation = (): boolean =>
          (taskAbort.signal.aborted && !isCoreError(taskAbort.signal.reason)) ||
          classifySubagentFailure(error).kind === "cancelled";
        activityWatchdog.stop();
        borrowedForegroundAgentIds.delete(lifecycle.agentId);
        // 启动阶段的父会话事件与 Agent 结果只按 registry 决定，与就绪后的主 catch 同一判断。
        // 修复原因（2026-11-12）：停止入口（stopTask）先把本次执行改成 killed，并负责写
        // SubagentStopped(stopped)。原来这里仍移除记录：stopTask 写完产物再读 registry 时读不到，就不写终态，
        // 子代理只剩 Spawned；Agent 结果也随先到的错误变成普通失败。现在保留记录，结果与主 catch 相同。
        // 撤销登记与下面读 spawnedWritten 在同一段同步代码里：之后的 onSessionReady 读不到任务，不再写 Spawned。
        if (
          settleSubagentSetupFailure(registry, lifecycle, () =>
            registry.remove(lifecycle.agentId),
          ) === "stopped"
        ) {
          throw createSubagentStoppedByUserError(lifecycle, request);
        }
        // 合并 B6 嫁接：上游 settleSubagentSetupFailure 为第一道闸，之后保留 fork 三项——
        // 1) child 已真实落盘（childReady）但 Spawned 未发起时先补一条，不伪造未落盘身份；
        // 2) 非取消失败等待 spawnedWritten 落地再写终态（P3：不等则父模型立刻 SendMessage 地址不可用）；
        // 3) 终态分词 stopped/failed 与 createSubagentFailureError 交接。座位由外层 finally 归还。
        if (childReady && !spawnedWritten && !isCancellation()) {
          spawnedWritten = emitSubagentEvent(
            options,
            SessionEventType.SubagentSpawned,
            request,
            lifecycle.runTraceContext,
            createForegroundSubagentSpawnedPayload(options, request, lifecycle),
          );
        }
        if (spawnedWritten) {
          const totalDurationMs = Date.now() - lifecycle.startedAt;
          const errorMessage =
            error instanceof Error ? selectExecutionErrorMessage(error) : String(error);
          let spawnedWriteFailed = false;
          try {
            await spawnedWritten;
          } catch {
            spawnedWriteFailed = true;
          }
          if (!spawnedWriteFailed) {
            const terminalStatus = isCancellation() ? "stopped" : "failed";
            void track(
              emitForegroundSubagentTerminated(
                options,
                request,
                lifecycle,
                totalDurationMs,
                errorMessage,
                terminalStatus,
              ),
              false,
              lifecycle.agentId,
            );
            if (terminalStatus === "failed") {
              throw createSubagentFailureError(
                error,
                request,
                lifecycle,
                totalDurationMs,
                runModelEvents,
              );
            }
          }
        }
        throw error;
      }

      options.logger?.info("Explore subagent spawned", {
        ...traceContextToLogContext(lifecycle.runTraceContext),
        agentId: lifecycle.agentId,
        agentType: request.agentType,
        event: "subagent.spawned",
        module: "core.subagent",
        parentToolCallId: request.parentToolCallId,
        status: "started",
      });
      const guardedCompletionPromise = guardSubagentPromiseWithAbort(
        completionPromise,
        request,
        lifecycle,
        taskAbort.signal,
      );

      let autoBackgroundTimer: AutoBackgroundTimer | undefined;
      // 转后台时在本帧内显式停表（见 backgrounded 分支）：后台执行体仍由原 completion
      // promise 持有，但它的进度由 background-stall 观察，不归前台 inactivity 计时管。
      let handedOffToBackground = false;
      try {
        autoBackgroundTimer =
          !hasForegroundModelOverride && autoBackgroundMs !== undefined
            ? createAutoBackgroundTimer(
                registry,
                lifecycle.agentId,
                autoBackgroundMs,
                taskAbort.signal,
              )
            : undefined;
        const backgroundRequestPromise = !hasForegroundModelOverride
          ? registry
              .waitForBackgroundRequest(lifecycle.agentId, { signal: taskAbort.signal })
              .then((task) => ({
                kind: task ? ("backgrounded" as const) : ("ignored" as const),
              }))
          : undefined;
        claimable = !hasForegroundModelOverride;
        const foregroundWait = Promise.race([
          guardedCompletionPromise.then((completed) => ({
            completed,
            kind: "completed" as const,
          })),
          ...(backgroundRequestPromise ? [backgroundRequestPromise] : []),
          ...(autoBackgroundTimer ? [autoBackgroundTimer.promise] : []),
        ]);
        let winner: Awaited<typeof foregroundWait> | { error: unknown; kind: "failed" };
        // 修复原因：child 失败或闲置超时让等待以异常结束，原来直接进入下面的失败收尾，认领一直开着、
        // 也不读 registry：收尾期间立即发送会被认领，executor 要等失败收尾写完，registry 却标为后台。
        // 异常也作为等待结果，所有出口都在同一段同步代码里关闭认领、读 registry。
        try {
          winner = await foregroundWait;
        } catch (error) {
          winner = { error, kind: "failed" };
        }
        claimable = false;
        // 修复原因：转后台与 child 完成或失败几乎同时发生时，race 可能先选中 child 的结果，而 registry
        // 已标为后台、executor 也已按 wait 等着；前台再返回结果就和 registry 矛盾。以 registry 为准
        // 走后台分支，结果经 task-notification 送回。
        const movedToBackground =
          winner.kind === "backgrounded" ||
          (!hasForegroundModelOverride && registry.get(lifecycle.agentId)?.isBackgrounded === true);

        if (movedToBackground) {
          handedOffToBackground = true;
          taskAbort.detachParent();
          // 转后台即停表：后台无进展由 background-stall 报告给父会话，不中止执行。旧实现在
          // 这里把 owner 移交给最终结算，可 child 仍持有 reportActivity，一次静默就够把已经
          // 转后台的 Agent 当失败杀掉（上游 v3.18 的停滞看门狗与本仓前台 inactivity 计时同窗口）。
          activityWatchdog.stop();
          // 失败已知时直接按这个错误收尾：等待因闲置超时等 abort 结束时，child 可能永远不返回。
          const childOutcome: typeof completionPromise =
            winner.kind === "failed" ? Promise.reject(winner.error) : completionPromise;
          // 一次执行只走一条收尾：完成收尾抛出的写入错误不转进失败收尾（07-subagent.md 后台流程第 7 步）。
          void track(
            childOutcome
              .then(
                (completed) =>
                  finalizeBackgroundCompletion(options, request, lifecycle, registry, completed),
                (error: unknown) =>
                  finalizeBackgroundFailure(
                    options,
                    request,
                    lifecycle,
                    registry,
                    error,
                    runModelEvents,
                  ),
              )
              .finally(() => {
                taskAbort.dispose();
                // 座位随执行体移交给后台 continuation：前台帧不归还，由结算点归还。
                seat?.release();
              }),
            true,
            lifecycle.agentId,
          );
          return createAgentBackgroundedOutput(request, lifecycle);
        }
        if (winner.kind === "failed") throw winner.error;

        const completed =
          winner.kind === "completed" ? winner.completed : await guardedCompletionPromise;
        if (
          registry.get(lifecycle.agentId)?.executionId === lifecycle.executionId &&
          registry.get(lifecycle.agentId)?.status === "killed"
        ) {
          throw createSubagentStoppedByUserError(lifecycle, request);
        }
        activityWatchdog.stop();
        taskAbort.dispose();
        borrowedForegroundAgentIds.delete(lifecycle.agentId);

        let completedClaimed = false;
        registry.update(lifecycle.agentId, (task) => {
          if (task.executionId !== lifecycle.executionId || isTerminalRuntimeTask(task))
            return task;
          completedClaimed = true;
          return {
            ...withoutRunningState(task),
            status: "completed",
            completedAt: new Date(),
            output: completed.output,
            usage: {
              durationMs: completed.output.totalDurationMs,
              modelUsage: completed.output.usage,
              toolUseCount: completed.output.totalToolUseCount,
              totalTokens: completed.output.totalTokens,
            },
          };
        });
        if (!completedClaimed) {
          throw createSubagentStoppedByUserError(lifecycle, request);
        }
        const artifactFailure = await writeAgentArtifactsOrWarn(
          options,
          lifecycle,
          { background: false, status: "completed" },
          () => writeCompletedAgentArtifacts(lifecycle, request, completed.output),
        );

        const stoppedPayload = {
          agentId: lifecycle.agentId,
          executionId: lifecycle.executionId,
          agentType: request.agentType,
          childSessionId: lifecycle.childSessionId,
          parentToolCallId: request.parentToolCallId,
          status: "completed",
          totalDurationMs: completed.output.totalDurationMs,
          totalToolUseCount: completed.output.totalToolUseCount,
          totalTokens: completed.output.totalTokens,
        };
        await emitSubagentEvent(
          options,
          SessionEventType.SubagentStopped,
          request,
          lifecycle.runTraceContext,
          stoppedPayload,
        );
        await runSubagentLifecycleHooks(
          options,
          SessionEventType.SubagentStopped,
          request,
          stoppedPayload,
        );
        // 终态已提交、SubagentStopped 已写：工具调用照原来以写入错误失败（外层 catch 见终态直接抛出）。
        if (artifactFailure) throw artifactFailure.error;

        options.logger?.info("Explore subagent completed", {
          ...traceContextToLogContext(lifecycle.runTraceContext),
          agentId: lifecycle.agentId,
          durationMs: completed.output.totalDurationMs,
          event: "subagent.completed",
          module: "core.subagent",
          status: "completed",
          totalToolUseCount: completed.output.totalToolUseCount,
          totalTokens: completed.output.totalTokens,
        });

        return completed.output;
      } catch (error) {
        activityWatchdog.stop();
        taskAbort.dispose();
        borrowedForegroundAgentIds.delete(lifecycle.agentId);
        if (
          registry.get(lifecycle.agentId)?.executionId === lifecycle.executionId &&
          registry.get(lifecycle.agentId)?.status === "killed"
        ) {
          // Bug 根因：单项停止已提交 killed 后，abort guard 的迟到拒绝会把它覆写为 failed。
          // 只结束原 Agent 工具，不取消父 turn，也不把它冒充为 completed。
          throw createSubagentStoppedByUserError(lifecycle, request);
        }
        if (
          registry.get(lifecycle.agentId)?.executionId === lifecycle.executionId &&
          isTerminalRuntimeTask(registry.get(lifecycle.agentId)!)
        ) {
          throw error;
        }
        // 修复原因：父级 abort 在 child 就绪后不会再经过启动 catch，原实现仍把普通取消记成
        // failed 并生成失败交接。取消与 provider 失败必须分开：只写 stopped，不污染可续跑身份。
        const isCancellation =
          (taskAbort.signal.aborted && !isCoreError(taskAbort.signal.reason)) ||
          classifySubagentFailure(error).kind === "cancelled";
        if (isCancellation) {
          if (registry.get(lifecycle.agentId)?.executionId === lifecycle.executionId) {
            registry.remove(lifecycle.agentId);
          }
          const totalDurationMs = Date.now() - lifecycle.startedAt;
          const errorMessage =
            error instanceof Error ? selectExecutionErrorMessage(error) : String(error);
          const spawned = spawnedWritten ?? Promise.resolve();
          void track(
            spawned.then(() =>
              emitForegroundSubagentTerminated(
                options,
                request,
                lifecycle,
                totalDurationMs,
                errorMessage,
                "stopped",
              ),
            ),
          ).catch((emitError: unknown) => {
            options.logger?.warn("Cancelled subagent terminal event failed", {
              ...traceContextToLogContext(lifecycle.runTraceContext),
              agentId: lifecycle.agentId,
              errorMessage: emitError instanceof Error ? emitError.message : String(emitError),
              event: "subagent.cancellation.terminal_event_failed",
              module: "core.subagent",
              parentToolCallId: request.parentToolCallId,
            });
          });
          throw error;
        }
        const totalDurationMs = Date.now() - lifecycle.startedAt;
        // 修复原因（2026-11-09）：这里原来直接读 error.message。child turn 抛的是 Turn failure wrapper，
        // message 是 "Turn execution failed"，provider 原文在 cause 里；task error（TaskOutput 读它）、
        // metadata.json、输出文件和 SubagentStopped 因此都只有 wrapper 文字。与后台失败一样取根因原文。
        const errorMessage =
          error instanceof Error ? selectExecutionErrorMessage(error) : String(error);
        let failedClaimed = false;
        registry.update(lifecycle.agentId, (task) => {
          if (task.executionId !== lifecycle.executionId || isTerminalRuntimeTask(task))
            return task;
          failedClaimed = true;
          return {
            ...withoutRunningState(task),
            status: "failed",
            completedAt: new Date(),
            error: errorMessage,
            usage: { durationMs: totalDurationMs },
          };
        });
        if (!failedClaimed) throw error;
        const artifactFailure = await writeAgentArtifactsOrWarn(
          options,
          lifecycle,
          { background: false, status: "failed" },
          () => writeFailedAgentArtifacts(lifecycle, request, errorMessage),
        );
        await emitForegroundSubagentTerminated(
          options,
          request,
          lifecycle,
          totalDurationMs,
          errorMessage,
          "failed",
        );
        // 与原来相同：写文件失败时工具调用以这个 I/O 错误失败，不附部分报告。
        if (artifactFailure) throw artifactFailure.error;

        throw createSubagentFailureError(
          error,
          request,
          lifecycle,
          totalDurationMs,
          runModelEvents,
        );
      } finally {
        if (!handedOffToBackground) {
          activityWatchdog.stop();
          // 终局收口：前台完成/失败/取消都在此归还座位（lease 幂等，重复归还不多放）；
          // 转后台的座位随执行体交给 continuation，不在此归还。
          seat?.release();
        }
        autoBackgroundTimer?.cancel();
      }
    },

    async start(
      rawRequest: SubagentStartRequest,
      startOptions?: SubagentStartOptions,
    ): Promise<AgentBackgroundedOutput> {
      const { profile, request } = resolveAgentProfileForRequest(getProfiles(), rawRequest);
      const lifecycle = createSubagentLifecycle(options, request, profile);
      const startedAt = new Date(lifecycle.startedAt);
      const output = createAgentBackgroundedOutput(request, lifecycle);

      registry.register(
        createRuntimeTaskSnapshot({
          isBackgrounded: true,
          lifecycle,
          request,
          startedAt,
          status: "running",
        }),
      );
      registerInputRevivalBindingForTask(options, registry, request, lifecycle);
      try {
        await writeAgentMetadataFile(lifecycle, request, "running");
      } catch (error) {
        // setup 失败时移除 registry 记录，避免 fake running background task；按 registry 处理，与就绪前失败同一规则。
        if (
          settleSubagentSetupFailure(registry, lifecycle, () =>
            registry.remove(lifecycle.agentId),
          ) === "stopped"
        ) {
          throw createSubagentStoppedByUserError(lifecycle, request);
        }
        throw error;
      }

      const taskAbort = createSubagentTaskAbortController(abortControllers, lifecycle.agentId);
      if (startOptions?.signal?.aborted) {
        taskAbort.abort(startOptions.signal.reason);
      }
      const readyGate = createSubagentSessionReadyGate();
      // 合并 B8：按签名重组——fork 签名（taskAbort 实参）保留，上游 track 包装与 announce 骨架接入。
      void track(
        runBackgroundAgent(
          options,
          request,
          lifecycle,
          registry,
          taskAbort,
          {
            signal: taskAbort.signal,
            ...(startOptions?.model ? { model: startOptions.model } : {}),
            // 继承这条在后台也带（见 launch 的分支注释）：它不是一个选型，只是一个开关。
            ...(startOptions?.callModelInherit ? { callModelInherit: true as const } : {}),
            ...(startOptions?.modelOverride ? { modelOverride: startOptions.modelOverride } : {}),
          },
          {
            onSessionReady: async () => {
              const spawnedPayload = {
                agentId: lifecycle.agentId,
                taskId: lifecycle.agentId,
                executionId: lifecycle.executionId,
                agentType: request.agentType,
                background: true,
                childSessionId: lifecycle.childSessionId,
                description: request.description,
                prompt: request.prompt,
                parentToolCallId: request.parentToolCallId,
                status: "running",
                allowedTools: [...resolveAllowedTools(profile, options)],
                outputFile: lifecycle.outputFile,
                model: profile.modelSelection
                  ? `${profile.modelSelection.providerId}/${profile.modelSelection.modelId}`
                  : undefined,
              };
              await announceSubagentStart({
                lifecycle,
                onChildSessionReady: startOptions?.onChildSessionReady,
                options,
                payload: spawnedPayload,
                registry,
                request,
                signal: taskAbort.signal,
              });
              // announce 后补跑 fork 生命周期 hooks（与前台入口同一顺序）。
              await runSubagentLifecycleHooks(
                options,
                SessionEventType.SubagentSpawned,
                request,
                spawnedPayload,
              );
              readyGate.resolve();
            },
            onSessionStartFailed: readyGate.reject,
          },
        ),
        true,
        lifecycle.agentId,
      );
      try {
        await readyGate.promise;
      } catch (error) {
        taskAbort.abort(error);
        if (
          settleSubagentSetupFailure(registry, lifecycle, () =>
            registry.remove(lifecycle.agentId),
          ) === "stopped"
        ) {
          throw createSubagentStoppedByUserError(lifecycle, request);
        }
        throw error;
      }

      options.logger?.info("Explore subagent background task started", {
        ...traceContextToLogContext(lifecycle.runTraceContext),
        agentId: lifecycle.agentId,
        agentType: request.agentType,
        event: "subagent.background.started",
        module: "core.subagent",
        parentToolCallId: request.parentToolCallId,
        status: "started",
      });
      return output;
    },

    async getTask(taskId: string): Promise<SubagentTaskSnapshot | undefined> {
      return registry.get(taskId);
    },

    async backgroundTask(taskId: string): Promise<SubagentTaskSnapshot | undefined> {
      if (borrowedForegroundAgentIds.has(taskId)) {
        return registry.get(taskId);
      }
      registry.requestBackground(taskId);
      return registry.get(taskId);
    },

    async waitForTask(
      taskId: string,
      waitOptions?: SubagentWaitOptions,
    ): Promise<SubagentTaskSnapshot | undefined> {
      return registry.waitForTerminal(taskId, { signal: waitOptions?.signal });
    },

    async stopTask(
      taskId: string,
      stopOptions?: SubagentStopOptions,
    ): Promise<SubagentTaskSnapshot | undefined> {
      if (stopOptions?.signal?.aborted) {
        throw stopOptions.signal.reason ?? new Error("Subagent stop aborted");
      }
      const task = registry.get(taskId);
      if (!task || task.type !== "local_agent") return undefined;
      if (
        stopOptions?.expectedExecutionId !== undefined &&
        task.executionId !== stopOptions.expectedExecutionId
      )
        return undefined;
      if (isTerminalRuntimeTask(task)) return undefined;

      // 「谁停的」先落 registry 再铸造终态：通知在 finalizeBackgroundStopped 里现铸，
      // registry 是两者之间唯一的共享状态（与 workflow 停止分支同一顺序理由）。
      // 不填即系统清扫，通知会说「系统停的」。
      if (stopOptions?.initiator !== undefined) {
        registry.update(taskId, (current) => ({
          ...current,
          stopInitiator: stopOptions.initiator,
        }));
      }
      const stopped = createBackgroundStoppedTask(registry, task, stopOptions?.initiator);
      if (!stopped) return undefined;
      // 终态更新会唤醒 waiter 并清理 map，必须先持有本次执行的控制器引用。
      const controller = abortControllers.get(taskId);
      let claimed = false;
      registry.update(taskId, (current) => {
        if (current !== stopped.previousTask || isTerminalRuntimeTask(current)) return current;
        claimed = true;
        return stopped.task;
      });
      if (!claimed) return undefined;
      const abortTask = (): void => {
        controller?.abort(new Error(`${BACKGROUND_AGENT_STOPPED_STATE.message}: ${taskId}`));
        if (abortControllers.get(taskId) === controller) abortControllers.delete(taskId);
        // 输入复活轮（spec subagent-input-revival.md A6）不在 runner 的 abortControllers 里：
        // 终态与 stopped 通知已落定，真实执行的轮只能经桥的 stopTurn 停掉。
        if (task.inputRevival) requestStopInputRevivalTurn(task.childSessionId);
      };
      // 后台任务在提交 killed 的同一段同步代码里取消 child、入队 killed 通知（07-subagent.md 后台流程第 7 步「停止的
      // 顺序」）：按 registry 判断的读取方（后台任务追踪器、TaskOutput、-p 的退出判断）看到 killed 时通知一定已在队列里。
      // 修复原因：原来先等写停止产物再入队。这段时间里追踪器读到 killed、还没 notified，多写一条 BackgroundTaskCompleted；
      // TaskOutput 读到终态时先标 notified，停止入口随后入队落空，以 notification was not enqueued 报错。
      let notificationFailed = false;
      if (stopped.previousTask.isBackgrounded) {
        abortTask();
        notificationFailed = !enqueueBackgroundNotification(
          options,
          registry,
          taskId,
          createStoppedNotification(stopped),
          stopped.traceContext,
        );
      }
      // 收尾与提交 killed 在同一段同步代码里记在 agentId 名下：SendMessage 读到 killed 时一定也读到它。
      const finishing = track(
        finalizeBackgroundStopped(options, registry, stopped, notificationFailed),
        false,
        taskId,
      );
      try {
        return await finishing;
      } finally {
        // 前台任务写完停止产物和 SubagentStopped 才取消 child（顺序不变）。
        abortTask();
      }
    },

    async sendMessage(
      request: SubagentSendMessageRequest,
      sendOptions?: SubagentSendMessageOptions,
    ): Promise<SubagentSendMessageResult> {
      return sendMessageToLocalAgent(
        options,
        getProfiles,
        registry,
        abortControllers,
        request,
        sendOptions,
        track,
        (task) => agentWork.has(task.agentId),
      );
    },
  };

  // 后台只脱离父 turn；owner 始终持有真实执行和收尾链，不能把 abort guard 返回当作关闭完成。
  const admit =
    <A extends unknown[], R>(operation: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> => {
      if (closed) return Promise.reject(new Error("Subagent owner is closed"));
      return track(operation(...args));
    };
  return {
    ...port,
    launch: admit(port.launch),
    run: admit(port.run),
    start: admit(port.start),
    sendMessage: admit(port.sendMessage!),
    close: () => {
      closed = true;
      closePromise ??= (async () => {
        // 沿单任务停止链先提交终态再取消，避免 abort guard 与停止入口竞争发布终态。
        // 全部 stop 并行发起；某个终态写入失败也必须继续广播 owner 取消。
        const stopped = await Promise.allSettled(
          Object.values(registry.all())
            .filter((task) => task.type === "local_agent" && !isTerminalRuntimeTask(task))
            .map((task) => port.stopTask!(task.taskId)),
        );
        shutdown.abort(new Error("Session runtime closed"));
        for (const controller of abortControllers.values())
          controller.abort(shutdown.signal.reason);
        while (pending.size > 0) await Promise.allSettled(pending);
        // 释放失败属于本次尝试；不能把它写入永久事件错误账，否则重试成功也无法关闭。
        const errors = [...cleanupErrors];
        try {
          await options.closeOwnedRuntimes?.();
        } catch (error) {
          errors.push(error);
        }
        for (const result of stopped) if (result.status === "rejected") errors.push(result.reason);
        if (errors.length > 0) throw new AggregateError(errors, "Subagent cleanup failed");
      })().catch((error) => {
        closePromise = undefined;
        throw error;
      });
      return closePromise;
    },
  };
}

interface SubagentLifecycle {
  agentId: string;
  executionId: string;
  childSessionId: SessionId;
  metadataFile: string;
  outputFile: string;
  taskOutputFile: string;
  profile: AgentProfile;
  startedAt: number;
  runTraceContext: TraceContext;
  childTraceContext: TraceContext;
}

type AgentProfileResolution =
  | { kind: "matched"; profile: AgentProfile }
  | { availableAgentTypes: readonly string[]; kind: "not_found" }
  | {
      availableAgentTypes: readonly string[];
      kind: "ambiguous";
      matches: readonly string[];
    };

interface AutoBackgroundTimer {
  cancel(): void;
  promise: Promise<{ kind: "backgrounded" | "ignored" }>;
}

interface SubagentTaskAbortHandle {
  abort(reason?: unknown): void;
  detachParent(): void;
  dispose(): void;
  signal: AbortSignal;
}

function createSubagentTaskAbortController(
  abortControllers: Map<string, AbortController>,
  agentId: string,
  parentSignal?: AbortSignal,
  decideInputPreemption?: () => InputPreemptionHandling,
): SubagentTaskAbortHandle {
  const controller = new AbortController();
  abortControllers.set(agentId, controller);
  const onParentAbort = (): void => {
    const reason = parentSignal?.reason;
    // 立即发送抢占且判断为 wait：child 已转后台，不随父级取消。
    if (isInputPreemptionAbortReason(reason) && decideInputPreemption?.() === "wait") return;
    controller.abort(reason ?? new Error(`Subagent task aborted: ${agentId}`));
  };
  if (parentSignal?.aborted) {
    onParentAbort();
  } else {
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  }

  const detachParent = (): void => {
    parentSignal?.removeEventListener("abort", onParentAbort);
  };
  const dispose = (): void => {
    detachParent();
    if (abortControllers.get(agentId) === controller) {
      abortControllers.delete(agentId);
    }
  };

  return {
    abort: (reason?: unknown) => controller.abort(reason),
    detachParent,
    dispose,
    signal: controller.signal,
  };
}

function normalizeAutoBackgroundMs(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.trunc(value);
}

function createAutoBackgroundTimer(
  registry: RuntimeTaskRegistry,
  agentId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): AutoBackgroundTimer {
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolvePromise!: (value: { kind: "backgrounded" | "ignored" }) => void;

  const complete = (value: { kind: "backgrounded" | "ignored" }): void => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    resolvePromise(value);
  };
  const onAbort = (): void => {
    complete({ kind: "ignored" });
  };
  const promise = new Promise<{ kind: "backgrounded" | "ignored" }>((resolve) => {
    resolvePromise = resolve;
    if (signal?.aborted) {
      complete({ kind: "ignored" });
      return;
    }

    timer = setTimeout(() => {
      complete({
        kind: registry.requestBackground(agentId) ? "backgrounded" : "ignored",
      });
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

  return {
    cancel: () => complete({ kind: "ignored" }),
    promise,
  };
}

function resolveAgentProfileForRequest(
  profiles: readonly AgentProfile[],
  request: SubagentRunRequest,
): { profile: AgentProfile; request: SubagentRunRequest } {
  const resolution = resolveAgentProfileByType(profiles, request.agentType);
  if (resolution.kind === "matched") {
    const { profile } = resolution;
    return {
      profile,
      request:
        profile.name === request.agentType
          ? request
          : {
              ...request,
              // 模型可能按大小写/分隔符近似写 subagent_type；后续
              // toolset、事件和 metadata 都依赖 canonical agentType，必须在入口统一收敛。
              agentType: profile.name,
            },
    };
  }

  if (resolution.kind === "ambiguous") {
    throw createCoreError(
      CoreErrorType.ToolExecutionFailed,
      [
        `Agent type '${request.agentType}' is ambiguous`,
        `matches ${resolution.matches.join(", ")}`,
        `Use the exact name: ${resolution.matches.join(" or ")}`,
      ].join(" — "),
      {
        context: {
          code: AgentErrorCode.UNKNOWN_AGENT_TYPE,
          agentType: request.agentType,
          matches: resolution.matches,
          parentToolCallId: request.parentToolCallId,
        },
        recoverable: true,
      },
    );
  }

  throw createCoreError(
    CoreErrorType.ToolExecutionFailed,
    `Agent type '${request.agentType}' not found. Available agents: ${resolution.availableAgentTypes.join(", ")}`,
    {
      context: {
        code: AgentErrorCode.UNKNOWN_AGENT_TYPE,
        agentType: request.agentType,
        availableAgentTypes: resolution.availableAgentTypes,
        parentToolCallId: request.parentToolCallId,
      },
      recoverable: true,
    },
  );
}

function resolveAgentProfileByType(
  profiles: readonly AgentProfile[],
  requestedAgentType: string,
): AgentProfileResolution {
  const exact = profiles.find((candidate) => candidate.name === requestedAgentType);
  if (exact) return { kind: "matched", profile: exact };

  const availableAgentTypes = profiles.map((profile) => profile.name);

  const requestedNormalized = normalizeAgentTypeForMatch(requestedAgentType);
  if (!requestedNormalized) return { availableAgentTypes, kind: "not_found" };

  const normalizedMatches = profiles.filter(
    (candidate) => normalizeAgentTypeForMatch(candidate.name) === requestedNormalized,
  );
  if (normalizedMatches.length === 1) {
    return { kind: "matched", profile: normalizedMatches[0] };
  }
  if (normalizedMatches.length > 1) {
    return {
      availableAgentTypes,
      kind: "ambiguous",
      matches: normalizedMatches.map((profile) => profile.name),
    };
  }

  return { availableAgentTypes, kind: "not_found" };
}

function normalizeAgentTypeForMatch(agentType: string): string | undefined {
  const normalized = agentType
    .trim()
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{White_Space}\p{Pd}_]+/gu, "");
  return normalized.length > 0 ? normalized : undefined;
}

function toSubagentExecutionRequest(request: SubagentLaunchRequest): SubagentRunRequest {
  // 三个派发开关都只属于 launch 的分派决策，下传到 run/start 会让它们变成执行语义。
  const {
    wait: _wait,
    alwaysBackground: _alwaysBackground,
    runInBackground: _runInBackground,
    ...executionRequest
  } = request;
  return executionRequest;
}

function createSubagentLifecycle(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  profile: AgentProfile,
): SubagentLifecycle {
  const agentId = options.createAgentId?.() ?? `agent_${crypto.randomUUID()}`;
  const childSessionId = createSessionId(`subagent_${agentId}`);
  const startedAt = Date.now();
  const agentOutputDir = join(
    resolveAgentOutputRootDir(options.outputRootDir),
    request.sessionId,
    agentId,
  );
  const metadataFile = join(agentOutputDir, "metadata.json");
  const outputFile = join(agentOutputDir, "output.txt");
  const taskOutputFile = join(agentOutputDir, "task.output");
  const runTraceContext = createChildTraceContext(request.trace, {
    sessionId: request.sessionId,
    turnId: request.turnId,
    attributes: {
      agentId,
      agentType: request.agentType,
      parentToolCallId: request.parentToolCallId,
    },
  });
  const childTraceContext = createChildTraceContext(runTraceContext, {
    sessionId: childSessionId,
    rootSessionId: runTraceContext.rootSessionId ?? request.sessionId,
    turnId: request.turnId,
    attributes: {
      agentId,
      agentType: request.agentType,
      parentSessionId: request.sessionId,
      parentToolCallId: request.parentToolCallId,
    },
  });

  return {
    agentId,
    executionId: crypto.randomUUID(),
    childSessionId,
    metadataFile,
    outputFile,
    taskOutputFile,
    profile,
    startedAt,
    runTraceContext,
    childTraceContext,
  };
}

/**
 * 从已有任务快照重建 lifecycle。
 * `executionId` 由调用方传入「正在执行的那一次」：复活轮的开轮登记与轮末结算各建一次
 * lifecycle，若不共用同一个 id，finalize* 的执行归属守卫会认不出自己的任务而静默返回。
 */
function createSubagentLifecycleFromTask(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  profile: AgentProfile,
  task: RuntimeTaskSnapshot,
  executionId?: string,
): SubagentLifecycle | undefined {
  if (!task.childSessionId) return undefined;
  const agentId = task.agentId;
  const childSessionId = task.childSessionId;
  const startedAt = Date.now();
  // 续接沿用这次运行定下的输出目录；快照没有 outputFile 时按原来的规则推算（保持引入结构化字段之前的行为）。
  const agentOutputDir = task.outputFile
    ? dirname(task.outputFile)
    : join(resolveAgentOutputRootDir(options.outputRootDir), request.sessionId, agentId);
  const metadataFile = join(agentOutputDir, "metadata.json");
  const outputFile = join(agentOutputDir, "output.txt");
  const taskOutputFile = join(agentOutputDir, "task.output");
  const runTraceContext = createChildTraceContext(request.trace, {
    sessionId: request.sessionId,
    turnId: request.turnId,
    attributes: {
      agentId,
      agentType: request.agentType,
      parentToolCallId: request.parentToolCallId,
      resumed: true,
    },
  });
  const childTraceContext = createChildTraceContext(runTraceContext, {
    sessionId: childSessionId,
    rootSessionId: runTraceContext.rootSessionId ?? request.sessionId,
    turnId: request.turnId,
    attributes: {
      agentId,
      agentType: request.agentType,
      parentSessionId: request.sessionId,
      parentToolCallId: request.parentToolCallId,
      resumed: true,
    },
  });

  return {
    agentId,
    executionId: executionId ?? crypto.randomUUID(),
    childSessionId,
    metadataFile,
    outputFile,
    taskOutputFile,
    profile,
    startedAt,
    runTraceContext,
    childTraceContext,
  };
}

async function sendMessageToLocalAgent(
  options: ExploreSubagentPortOptions,
  getProfiles: () => readonly AgentProfile[],
  registry: RuntimeTaskRegistry,
  abortControllers: Map<string, AbortController>,
  request: SubagentSendMessageRequest,
  sendOptions: SubagentSendMessageOptions | undefined,
  track: <T>(work: Promise<T>, critical?: boolean, agentId?: string) => Promise<T>,
  hasUnfinishedPreviousRun: (task: RuntimeTaskSnapshot) => boolean,
): Promise<SubagentSendMessageResult> {
  if (sendOptions?.signal?.aborted) {
    return createSendMessageFailure(request, `SendMessage was aborted for ${request.to}.`);
  }

  const task = registry.get(request.to);
  const liveTask = task && task.type === "local_agent" ? task : undefined;
  // spec D9：registry 未命中不等于 agent 不存在。进程重启/会话重新接管后注册表为空，但子会话
  // 与 lifecycle entry 还在库里；用重建的终态快照走同一条续跑路径，而不是报「找不到任务」。
  // 只接受终态快照：非终态意味着"本进程正在跑"，那种情况注册表一定有它。
  let resolvedTask: RuntimeTaskSnapshot | undefined = liveTask;
  // 找不到目标时的文案随寻址面区分：宿主提供了持久化寻址端口（fork 的 D9 路径）时沿用 fork
  // 文案；只有回退到上游 metadata.json 冷恢复时才用上游文案。两份文案各有契约测试
  // （background-task-control 的 D9 用例 / subagent-cold-resume），合并时不能统一成一句。
  let addressedPersistedTask = false;
  if (!resolvedTask) {
    if (options.findPersistedSubagentTask) {
      addressedPersistedTask = true;
      const persistedTask = await options.findPersistedSubagentTask(request.to);
      resolvedTask =
        persistedTask &&
        persistedTask.type === "local_agent" &&
        isTerminalRuntimeTask(persistedTask)
          ? persistedTask
          : undefined;
    } else {
      // 宿主没有提供 persisted 寻址端口时才回退到上游的 metadata.json 冷恢复。
      // 修复原因（2026-11-10）：registry 只在进程内存里，冷恢复后之前的子代理都不在里面。
      const restored = await restoreLocalAgentTaskFromRunMetadata(options, request);
      // 读文件期间另一次 SendMessage 可能已恢复同一目标：以 registry 为准，不再起第二个 runtime。
      // 这只协调本进程内的调用。两个进程同时打开同一父会话时，两边可能各自从同一份 metadata.json 恢复同一个
      // child；当前产品不支持多进程同时打开同一会话，所以不加跨进程锁（07-subagent.md「SendMessage 当前范围」）。
      const restoredTask = registry.get(request.to) ?? restored;
      resolvedTask = restoredTask && restoredTask.type === "local_agent" ? restoredTask : undefined;
    }
  }
  if (!resolvedTask) {
    return createSendMessageFailure(
      request,
      addressedPersistedTask
        ? `No active local_agent task found for target ${request.to}.`
        : `No agent named '${request.to}' is reachable.\nUse the agentId returned in the Agent result to message a local agent.`,
    );
  }

  const message = createRuntimeTaskMessage(request);
  if (!isTerminalRuntimeTask(resolvedTask)) {
    return deliverMessageToRunningAgent(options, request, resolvedTask, message);
  }

  // 修复原因（2026-11-10）：这里原来只看 registry 是否终态。看门狗超时、停止时 runner 先提交
  // failed / killed，child runtime 收到中止后还在收尾；此时恢复会在同一个 child session 上再起一个
  // runtime，两次运行交错写这个 child session。旧运行结束前拒绝恢复，registry 终态不变。
  // 修复原因（2026-11-20）：停止入口提交 killed 后还要写产物、写终态事件（后台执行还发 killed 通知）；恢复准备期间
  // 被停止的执行没有 child 在跑，原来这段时间里恢复会登记新的执行，停止入口随后按 agentId 读到新的执行：不写终态
  // 事件、通知标到新的执行上、停止的 metadata.json 写在新的执行之后。停止收尾结束前同样拒绝。
  // 修复原因（2026-11-21）：原来 child 还有常驻工作（例如还在跑的后台 Bash）时执行先返回，旧 runtime 在后台继续
  // 运行（已发布版本用 retire()），这时恢复，新旧 runtime 交错写同一个 child session。另外，收尾改为先认领终态、
  // 再写结果文件和终态事件之后，认领到写完事件之间恢复，上一次执行的 BackgroundTaskCompleted（不带 executionId）
  // 会排在新执行之后，把新执行的后台行标成已结束。现在上一次执行在 agentId 名下的全部工作结束前一律拒绝
  // （07-subagent.md「SendMessage 当前范围」）。
  if (hasUnfinishedPreviousRun(resolvedTask)) {
    options.logger?.info("Refused to resume a local agent whose previous run is still stopping", {
      ...traceContextToLogContext(request.trace),
      agentId: resolvedTask.agentId,
      childSessionId: resolvedTask.childSessionId,
      event: "subagent.send_message.resume_refused",
      module: "core.subagent",
      parentToolCallId: request.parentToolCallId,
      reason: "previous_run_stopping",
    });
    return createSendMessageFailure(
      request,
      `Cannot resume local agent ${resolvedTask.agentId}: its previous run is still stopping. Wait a moment, then send the message again. If this keeps failing, start a new Agent instead.`,
    );
  }

  // 恢复的准备也记在 agentId 名下：resumeTerminalAgentInBackground 在第一次 await 之前同步登记新的执行，这里随即
  // 在同一段同步代码里记下准备，准备有结果之前另一次 SendMessage 不恢复。
  return track(
    resumeTerminalAgentInBackground(
      options,
      getProfiles(),
      registry,
      abortControllers,
      resolvedTask,
      request,
      message,
      sendOptions,
      track,
    ),
    false,
    resolvedTask.agentId,
  );
}

/**
 * 投递给运行中的 agent：sink 按 07-subagent.md「SendMessage 当前范围」依次尝试（parked 时新的一轮、steer 进当前这一轮）。
 * sink 抛错（steer 进不去）或这次运行还没注册 sink（正在启动）时返回失败，不排队。
 * 修复原因：原来这两种情况把消息放进任务的待投递列表，回执说 queued，但列表只在注册 sink 时读一次，之后进入
 * 列表的消息没有人读，运行结束时丢弃。
 */
async function deliverMessageToRunningAgent(
  options: ExploreSubagentPortOptions,
  request: SubagentSendMessageRequest,
  task: RuntimeTaskSnapshot,
  message: RuntimeTaskMessage,
): Promise<SubagentSendMessageResult> {
  let reason = "no_message_sink";
  if (task.messageSink) {
    try {
      const delivery = await task.messageSink.send(message);
      return createSendMessageSuccess(task, message, delivery);
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
  }
  options.logger?.info("Running local agent could not take a SendMessage", {
    ...traceContextToLogContext(request.trace),
    agentId: task.agentId,
    event: "subagent.send_message.not_taken",
    module: "core.subagent",
    parentToolCallId: request.parentToolCallId,
    reason,
  });
  return createSendMessageFailure(
    request,
    `${task.agentId} could not take the message right now. Nothing was queued; send it again in a moment. If it has finished by then, SendMessage resumes it with the message.`,
  );
}

async function resumeTerminalAgentInBackground(
  options: ExploreSubagentPortOptions,
  profiles: readonly AgentProfile[],
  registry: RuntimeTaskRegistry,
  abortControllers: Map<string, AbortController>,
  task: RuntimeTaskSnapshot,
  request: SubagentSendMessageRequest,
  message: RuntimeTaskMessage,
  sendOptions: SubagentSendMessageOptions | undefined,
  track: <T>(work: Promise<T>, critical?: boolean, agentId?: string) => Promise<T>,
): Promise<SubagentSendMessageResult> {
  const profile = profiles.find((candidate) => candidate.name === task.agentType);
  if (!profile) {
    return createSendMessageFailure(
      request,
      `Cannot resume local agent ${task.agentId}: profile ${task.agentType} is unavailable.`,
    );
  }

  const resumeRequest: SubagentRunRequest = {
    sessionId: request.sessionId,
    turnId: request.turnId,
    parentToolCallId: request.parentToolCallId,
    agentType: task.agentType,
    // summary 只用于预览，不改任务描述。
    // 修复原因：恢复时用 summary 作描述，完成通知和卡片标题都会变成这次消息的摘要。
    description: task.description,
    prompt: request.message,
    workingDirectory: request.workingDirectory,
    workspaceRoot: request.workspaceRoot,
    trace: request.trace,
  };
  const lifecycle = createSubagentLifecycleFromTask(options, resumeRequest, profile, task);
  if (!lifecycle) {
    return createSendMessageFailure(
      request,
      `Cannot resume local agent ${task.agentId}: missing child session id.`,
    );
  }
  const startedAt = new Date(lifecycle.startedAt);
  const previousTask = task;
  registry.register(
    createRuntimeTaskSnapshot({
      isBackgrounded: true,
      lifecycle,
      request: resumeRequest,
      startedAt,
      status: "running",
    }),
  );
  registerInputRevivalBindingForTask(options, registry, resumeRequest, lifecycle);
  // SendMessage resume setup 失败不能覆盖原 terminal task：还原旧 snapshot，避免一个未启动的新 turn 卡成 running。
  // 按 registry 处理（与前台、后台启动同一规则）：恢复准备期间已被停止，或被停止后又被恢复成另一次执行时，不碰
  // 记录，返回被停止的结果（先 SendMessage、后停止就不唤醒）。
  const settleSetupFailure = () =>
    settleSubagentSetupFailure(registry, lifecycle, () => registry.register(previousTask));
  try {
    await writeAgentMetadataFile(lifecycle, resumeRequest, "running", {
      resumedAt: new Date().toISOString(),
      resumedFromMessageId: message.id,
    });
  } catch (error) {
    if (settleSetupFailure() === "stopped")
      return createResumeStoppedResult(options, request, task.agentId);
    throw error;
  }

  const taskAbort = createSubagentTaskAbortController(abortControllers, lifecycle.agentId);
  const readyGate = createSubagentSessionReadyGate();
  void track(
    runBackgroundAgent(
      options,
      resumeRequest,
      lifecycle,
      registry,
      taskAbort,
      {
        signal: taskAbort.signal,
        model: sendOptions?.model,
        modelOverride: sendOptions?.modelOverride,
      },
      {
        resumeFromStore: true,
        onSessionReady: async () => {
          const revived = registry.get(lifecycle.agentId);
          if (revived) {
            await emitBackgroundTaskRunningEvent(
              options,
              resumeRequest,
              lifecycle.runTraceContext,
              revived,
            );
          }
          const spawnedPayload = {
            agentId: lifecycle.agentId,
            taskId: lifecycle.agentId,
            executionId: lifecycle.executionId,
            agentType: resumeRequest.agentType,
            background: true,
            childSessionId: lifecycle.childSessionId,
            description: resumeRequest.description,
            outputFile: lifecycle.outputFile,
            parentToolCallId: resumeRequest.parentToolCallId,
            prompt: resumeRequest.prompt,
            resumed: true,
            status: "running",
          };
          await announceSubagentStart({
            lifecycle,
            options,
            payload: spawnedPayload,
            registry,
            request: resumeRequest,
            signal: taskAbort.signal,
          });
          await runSubagentLifecycleHooks(
            options,
            SessionEventType.SubagentSpawned,
            resumeRequest,
            spawnedPayload,
          );
          readyGate.resolve();
        },
        onSessionStartFailed: readyGate.reject,
      },
    ),
    true,
    lifecycle.agentId,
  );
  try {
    await readyGate.promise;
  } catch (error) {
    taskAbort.abort(error);
    if (settleSetupFailure() === "stopped")
      return createResumeStoppedResult(options, request, task.agentId);
    throw error;
  }
  // terminal 状态属于旧 snapshot，但 resume 输出路径属于新 lifecycle；
  // 旧 snapshot 的可选 outputFile 不能用于本次 provider-visible 结果。
  return createSendMessageSuccess(
    { ...task, outputFile: lifecycle.outputFile },
    message,
    "resumed_background",
  );
}

/**
 * 冷恢复后 registry 里没有这个子代理：按父 transcript 记下的输出文件，读同目录的 metadata.json 重建终态快照，
 * 供 SendMessage 续接。metadata.json 是唯一跨进程保留的终态（见 readSubagentRunMetadata）；索引只来自本会话的
 * transcript，所以只能找回本会话的子代理。
 * 快照不先写进 registry：恢复路径会同步登记 running，失败时把它作为旧快照写回。
 * 写回的快照带 restoredFromRunMetadata 标记：它不是本实例的任务，子代理目录不把它算作「本实例有活事实」
 * （07-subagent.md「上一代 runtime 遗留的 Agent」）。
 */
async function restoreLocalAgentTaskFromRunMetadata(
  options: ExploreSubagentPortOptions,
  request: SubagentSendMessageRequest,
): Promise<RuntimeTaskSnapshot | undefined> {
  // 每次找回只写一条 info：结果或不恢复的原因。只有 registry 里没有目标（冷恢复后、to 写错）才走到这里，频率很低。
  const log = (outcome: string, context: Record<string, unknown> = {}) =>
    options.logger?.info("Local agent cold restore from run metadata", {
      ...traceContextToLogContext(request.trace),
      agentId: request.to,
      event: "subagent.send_message.cold_restore",
      module: "core.subagent",
      outcome,
      parentToolCallId: request.parentToolCallId,
      ...context,
    });
  // 修复原因（2026-11-10）：原来按当前配置推算 <outputRootDir>/<父会话>/<agentId>，用户改过存储配置就找不到；
  // 现在只用父 transcript 里记下的输出文件，路径只有这一个来源。
  const outputFile = options.findTranscriptAgentOutputFile?.(request.to);
  if (!outputFile) {
    log("not_in_transcript");
    return undefined;
  }
  const run = await readSubagentRunMetadata({ agentId: request.to, outputFile });
  if (!run) {
    log("no_metadata");
    return undefined;
  }
  if (!run.childSessionId || !run.profileId || run.parentSessionId !== request.sessionId) {
    // 记下对不上的字段名：区分 metadata.json 缺字段，还是它属于另一个父会话。
    const mismatch = Object.entries({
      childSessionId: !run.childSessionId,
      parentSessionId: run.parentSessionId !== request.sessionId,
      profileId: !run.profileId,
    }).flatMap(([field, wrong]) => (wrong ? [field] : []));
    log("metadata_mismatch", { mismatch });
    return undefined;
  }
  const childUpdatedAt = await options.readChildSessionUpdatedAt?.(run.childSessionId);
  // child session 不存在时无法从历史续接。
  if (options.readChildSessionUpdatedAt && childUpdatedAt === undefined) {
    log("child_session_missing", { childSessionId: run.childSessionId });
    return undefined;
  }
  const status = restoredTaskStatus(run.status, childUpdatedAt);
  if (!status) {
    log("may_be_running_elsewhere", { childSessionId: run.childSessionId, childUpdatedAt });
    return undefined;
  }
  // 这里只是重建好了快照：之后的恢复仍可能失败（例如 profile 已不可用），所以不叫 restored。
  log("snapshot_rebuilt", {
    childSessionId: run.childSessionId,
    metadataStatus: run.status,
    restoredStatus: status,
  });
  // 只填恢复路径会读的字段：恢复时同步登记新的 running 快照，这份只在恢复失败时写回 registry。
  // outputFile 必须带上：恢复的运行按它的目录写 metadata.json，否则会写到当前配置的目录，transcript 里记下的
  // 那份停在旧状态，下次冷恢复读到的是过期的终态。
  // restoredFromRunMetadata 必须带上：修复原因（2026-11-24，终审）——目录按登记表里「有没有记录」判断本实例有没有
  // 活事实，恢复失败后写回的这份快照没有标记，被当成有记录，停在工具调用上的子代理又显示成 running。
  return {
    taskId: request.to,
    agentId: request.to,
    agentType: run.profileId,
    childSessionId: run.childSessionId,
    description: run.description ?? "",
    isBackgrounded: true,
    notified: true,
    outputFile,
    parentSessionId: request.sessionId,
    restoredFromRunMetadata: true,
    startedAt: new Date(),
    status,
    taskType: "local_agent",
    type: "local_agent",
  };
}

function restoredTaskStatus(
  status: SubagentRunMetadataStatus,
  childUpdatedAt: number | undefined,
): RuntimeTaskSnapshot["status"] | undefined {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "stopped":
      return "killed";
    case "running":
    case "parked":
      // 那次运行没有写下终态（parked 是在等自己的后台工作，同样没有结束）。child 在本进程启动前就不再写入，才是被进程退出中断（与恢复时的中断对账
      // 用同一个写入时间判断，见 collectPreviousRuntimeAgentInterruptions）；否则可能还有别的进程在跑它，不恢复。
      // 对账还要求 child 没有终态，这里不要求：child 已有最后结果时照样按 failed 恢复，续接不受影响，
      // 只是成功文案写 stopped (failed)。
      return childUpdatedAt !== undefined && childUpdatedAt < performance.timeOrigin
        ? "failed"
        : undefined;
  }
}

function createRuntimeTaskMessage(request: SubagentSendMessageRequest): RuntimeTaskMessage {
  return {
    id: `msg_${crypto.randomUUID()}`,
    message: request.message,
    traceContext: request.trace,
  };
}

function createSendMessageSuccess(
  task: Pick<RuntimeTaskSnapshot, "agentId" | "outputFile" | "status" | "taskId">,
  message: RuntimeTaskMessage,
  delivery: "steered" | "new_turn" | "resumed_background",
): SubagentSendMessageResult {
  const providerMessage =
    delivery === "new_turn"
      ? // agent parked，消息开始新的一轮：这一轮结束后它一定会再通知一次（再次 parked 的中间通知或终态通知）。
        `Message queued for delivery to ${task.agentId} at its next tool round. If it finishes first, it is resumed with the message and notifies again, so wait for that notification before resending.`
      : delivery === "resumed_background"
        ? `Agent "${task.agentId}" was stopped (${task.status}); resumed it in the background with your message. You'll be notified when it finishes. Output: ${task.outputFile}`
        : `Message ${message.id} was sent to its active turn for local agent ${task.agentId}.`;
  return {
    status: "success",
    messageId: message.id,
    delivery: delivery === "new_turn" ? "queued" : delivery,
    agentId: task.agentId,
    taskId: task.taskId,
    outputFile: task.outputFile,
    message: providerMessage,
  };
}

function createSendMessageFailure(
  request: SubagentSendMessageRequest,
  error: string,
): SubagentSendMessageResult {
  return {
    status: "failed",
    messageId: `msg_${crypto.randomUUID()}`,
    agentId: request.to,
    error,
    message: error,
  };
}

async function runAgentToCompletion(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
  registry: RuntimeTaskRegistry,
  runOptions?: SubagentRunOptions,
  monitorOptions: { onEvent?: (event: SessionEvent) => void; reportActivity?: () => void } = {},
  executionOptions: SubagentExecutionOptions = {},
): Promise<{ events: SessionEvent[]; output: AgentCompletedOutput }> {
  let sessionReady = false;
  const notifySessionReady = async () => {
    if (sessionReady) return;
    await executionOptions.onSessionReady?.();
    sessionReady = true;
  };
  const childResult = await options.runExploreAgent(
    {
      agentId: lifecycle.agentId,
      executionId: lifecycle.executionId,
      agentType: request.agentType,
      allowedTools: resolveAllowedTools(lifecycle.profile, options),
      // 显式 background Agent 的 child tool 会被镜像到父会话；
      // 过去丢失这个来源会让父 turn 把仍在运行的 child tool 误当前台孤儿收口。这里必须
      // 保留 getter，foreground 后续转后台时，每条 mirror event 才会读取 registry 当前值，
      // 而不是继续携带 child 启动时的 false 快照。
      get background() {
        return registry.get(lifecycle.agentId)?.isBackgrounded === true;
      },
      disallowedTools: lifecycle.profile.disallowedTools,
      sessionId: lifecycle.childSessionId,
      description: request.description,
      maxTurns: lifecycle.profile.maxTurns,
      onEvent: monitorOptions.onEvent,
      onParked: (state) => noteParked(options, request, lifecycle, registry, state),
      onUnparked: () => noteUnparked(options, request, lifecycle, registry),
      onSessionReady: notifySessionReady,
      permissionMode: lifecycle.profile.permissionMode,
      prompt: request.prompt,
      profile: lifecycle.profile,
      registerMessageSink: createMessageSinkRegistration(lifecycle, registry),
      reportActivity: monitorOptions.reportActivity,
      resumeFromStore: executionOptions.resumeFromStore,
      systemPrompt: lifecycle.profile.systemPrompt,
      workingDirectory: request.workingDirectory,
      workspaceRoot: request.workspaceRoot,
      traceContext: lifecycle.childTraceContext,
    },
    runOptions,
  );
  // 测试桩和旧注入实现可能尚未主动调用 readiness hook；真实 AgentRuntime 会在
  // persist 后调用。回落只保证兼容，不改变生产链路的 persist-before-spawn 顺序。
  await notifySessionReady();

  const usage = aggregateModelUsage(childResult.events);
  const totalTokens = usage?.totalTokens;
  const totalToolUseCount = resolveSubagentToolUseCount(childResult.events);
  const totalDurationMs = Date.now() - lifecycle.startedAt;

  const output: AgentCompletedOutput = {
    status: "completed",
    agentId: lifecycle.agentId,
    agentType: request.agentType,
    description: request.description,
    prompt: request.prompt,
    content: [
      {
        type: "text",
        text: resolveSubagentReport(childResult),
      },
    ],
    totalToolUseCount,
    totalDurationMs,
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...(usage === undefined ? {} : { usage }),
  };

  return { events: childResult.events, output };
}

/**
 * 前台 run、后台 runBackgroundAgent（含 SendMessage 复活）共用的等座入口：
 * 容量每次读当前配置（迟绑定），闸门缺省进程级单例——一个进程里所有会话共享
 * 同一份驻留预算。
 */
async function acquireSubagentSeat(
  options: ExploreSubagentPortOptions,
  signal?: AbortSignal,
): Promise<SubagentSeatLease> {
  const gate = options.seatGate ?? getSubagentSeatGate();
  return gate.acquire({
    ...(signal ? { signal } : {}),
    ...(options.maxConcurrentSubagents === undefined
      ? {}
      : { capacity: options.maxConcurrentSubagents }),
  });
}

/**
 * 前台 run 与后台 runBackgroundAgent 共用的看门狗装配：同一 inactivityTimeoutMs
 * 注入点与缺省（与模型流 idle 同源常量），让「任何在跑的子代理都有看门狗」只有一处实现。
 */
function createTaskActivityWatchdog(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
  taskAbort: SubagentTaskAbortHandle,
): ReturnType<typeof createSubagentActivityWatchdog> {
  return createSubagentActivityWatchdog({
    abort: taskAbort.abort,
    lifecycle,
    logger: options.logger,
    request,
    signal: taskAbort.signal,
    timeoutMs: options.inactivityTimeoutMs ?? DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS,
  });
}

/**
 * 后台启动的子代理一轮结束、还有自己的后台工作（07-subagent.md「子代理自己的后台工作」）：任务仍是 running，
 * 标 parked，metadata.json 写 parked，给 main 发 BackgroundTaskUpdated；后台工作里没有后台 Agent 时给 main 发
 * 中间通知。有后台 Agent 时不发，它的终态通知会让 child runtime 开始新的一轮。
 */
function noteParked(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
  registry: RuntimeTaskRegistry,
  state: SubagentParkedState,
): void {
  let parked = false;
  registry.update(lifecycle.agentId, (task) => {
    if (task.executionId !== lifecycle.executionId || isTerminalRuntimeTask(task)) return task;
    parked = true;
    return { ...task, parked: true };
  });
  if (!parked) return;
  const waitsOnAgents = state.runningBackgroundTasks.some(
    (task) => runtimeTaskTypeOf(task) === "local_agent",
  );
  options.logger?.info("Subagent parked", {
    ...traceContextToLogContext(lifecycle.runTraceContext),
    agentId: lifecycle.agentId,
    backgroundTaskCount: state.runningBackgroundTasks.length,
    event: "subagent.parked",
    module: "core.subagent",
    waitsOnAgents,
  });
  void rewriteAgentMetadataStatus(lifecycle, "parked").catch((error: unknown) =>
    warnMetadataStatusFailed(options, lifecycle, "parked", error),
  );
  emitParkedChangedEvent(options, request, lifecycle, true);
  if (waitsOnAgents) return;
  const usage = aggregateModelUsage(state.result.events);
  enqueueBackgroundNotification(
    options,
    registry,
    lifecycle.agentId,
    {
      agentId: lifecycle.agentId,
      agentType: request.agentType,
      description: request.description,
      outputFile: lifecycle.outputFile,
      parentToolCallId: String(request.parentToolCallId),
      result: resolveSubagentReport(state.result),
      status: "parked",
      totalDurationMs: Date.now() - lifecycle.startedAt,
      totalTokens: usage?.totalTokens,
      totalToolUseCount: resolveSubagentToolUseCount(state.result.events),
      usage,
    },
    lifecycle.runTraceContext,
  );
}

/**
 * parked 之后 child runtime 开始新的一轮：去掉 parked，metadata.json 写回 running，给 main 发
 * BackgroundTaskUpdated。
 */
function noteUnparked(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
  registry: RuntimeTaskRegistry,
): void {
  let unparked = false;
  registry.update(lifecycle.agentId, (task) => {
    if (task.executionId !== lifecycle.executionId || task.parked !== true) return task;
    unparked = true;
    const { parked: _parked, ...rest } = task;
    // parked 期间没有进展，lastProgressAt 停在 parked 之前；从开始新的一轮时重新计时，否则无进展提醒马上触发。
    return rest.activity
      ? { ...rest, activity: { ...rest.activity, lastProgressAt: Date.now() } }
      : rest;
  });
  if (!unparked) return;
  options.logger?.info("Subagent unparked", {
    ...traceContextToLogContext(lifecycle.runTraceContext),
    agentId: lifecycle.agentId,
    event: "subagent.unparked",
    module: "core.subagent",
  });
  void rewriteAgentMetadataStatus(lifecycle, "running").catch((error: unknown) =>
    warnMetadataStatusFailed(options, lifecycle, "running", error),
  );
  emitParkedChangedEvent(options, request, lifecycle, false);
}

/**
 * 运行中的 parked 变化只由这里发给 main 的后台任务投影（App 的后台工作面读它）；终态事件带
 * parked: false。不靠 Agent 工具的后台任务追踪器：它每秒才读一次快照，SendMessage 恢复的运行也没有它。
 * 事件按调用顺序写入 event store：noteParked / noteUnparked 都在 waitForChildRunEnd 结束之前调用，
 * 终态事件在它结束之后发，所以终态之后不会再出现 parked。只带任务身份、描述、status 和 parked，
 * 没带的字段在合并时保持原值。
 */
function emitParkedChangedEvent(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
  parked: boolean,
): void {
  void emitSubagentEvent(
    options,
    SessionEventType.BackgroundTaskUpdated,
    request,
    lifecycle.runTraceContext,
    {
      taskId: lifecycle.agentId,
      toolName: "Agent",
      taskKind: "subagent",
      childSessionId: lifecycle.childSessionId,
      description: request.description,
      status: "running",
      parked,
    },
  ).catch((error: unknown) =>
    options.logger?.warn("Failed to emit subagent parked change", {
      ...traceContextToLogContext(lifecycle.runTraceContext),
      agentId: lifecycle.agentId,
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "subagent.parked.event_failed",
      module: "core.subagent",
      parked,
    }),
  );
}

function warnMetadataStatusFailed(
  options: ExploreSubagentPortOptions,
  lifecycle: SubagentLifecycle,
  status: "running" | "parked",
  error: unknown,
): void {
  options.logger?.warn("Failed to update subagent metadata status", {
    ...traceContextToLogContext(lifecycle.runTraceContext),
    agentId: lifecycle.agentId,
    errorMessage: error instanceof Error ? error.message : String(error),
    event: "subagent.metadata.status_update_failed",
    metadataStatus: status,
    module: "core.subagent",
    status: "failed",
  });
}

function createSubagentActivityWatchdog(options: {
  abort: (reason?: unknown) => void;
  lifecycle: SubagentLifecycle;
  logger?: Logger;
  request: SubagentRunRequest;
  signal: AbortSignal;
  timeoutMs: number;
}): {
  reportActivity: () => void;
  start: () => void;
  stop: () => void;
} {
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    return {
      reportActivity: () => {},
      start: () => {},
      stop: () => {},
    };
  }

  let lastActivityAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // stop 是终局语义（settle 必停表）：执行体结算后迟到的子会话事件不得再把表重新
  // 武装成一个无人负责的僵尸 timer——否则它到点会 abort 一个已 dispose 的任务。
  // 转后台后 child 仍持有 reportActivity，若 stop 后还能重挂，后台 Agent 静默一个窗口
  // 就会被当作失败杀掉；后台无进展只由 background-stall 报告给父会话，不中止。
  let stopped = false;

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const stop = () => {
    stopped = true;
    clearTimer();
  };

  const schedule = () => {
    if (stopped) return;
    clearTimer();
    if (options.signal.aborted) return;
    timer = setTimeout(() => {
      const idleMs = Date.now() - lastActivityAt;
      const error = createCoreError(
        CoreErrorType.ToolTimeout,
        `Subagent was inactive for ${options.timeoutMs}ms`,
        {
          context: {
            code: AgentErrorCode.CHILD_RUNTIME_FAILED,
            agentId: options.lifecycle.agentId,
            agentType: options.request.agentType,
            idleMs,
            parentToolCallId: options.request.parentToolCallId,
            timeoutMs: options.timeoutMs,
          },
          recoverable: true,
          retryable: true,
        },
      );
      options.logger?.warn("Explore subagent activity watchdog fired", {
        ...traceContextToLogContext(options.lifecycle.runTraceContext),
        agentId: options.lifecycle.agentId,
        agentType: options.request.agentType,
        event: "subagent.activity_timeout",
        idleMs,
        module: "core.subagent",
        parentToolCallId: options.request.parentToolCallId,
        status: "failed",
        timeoutMs: options.timeoutMs,
      });
      options.abort(error);
    }, options.timeoutMs);
  };

  const reportActivity = () => {
    lastActivityAt = Date.now();
    schedule();
  };

  return {
    reportActivity,
    start: reportActivity,
    stop,
  };
}

function guardSubagentPromiseWithAbort<T>(
  promise: Promise<T>,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;

  // 子运行时或模型适配器在 abort 后可能永不 settle；外层 Agent 必须自己监听
  // 父 signal，否则 `Agent` 工具会一直停在 running，直到用户手动 Stop。
  return new Promise<T>((resolve, reject) => {
    let settled = false;

    const settle = (callback: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abortHandler);
      callback();
    };

    const abortHandler = () => {
      if (isCoreError(signal.reason)) {
        settle(() => reject(signal.reason));
        return;
      }
      settle(() =>
        reject(
          createCoreError(
            CoreErrorType.ToolCancelled,
            "Agent was cancelled before the subagent returned findings or background launch completed",
            {
              cause: signal.reason instanceof Error ? signal.reason : undefined,
              context: {
                code: AgentErrorCode.CHILD_RUNTIME_FAILED,
                agentId: lifecycle.agentId,
                taskId: lifecycle.agentId,
                executionId: lifecycle.executionId,
                agentType: request.agentType,
                parentToolCallId: request.parentToolCallId,
              },
              recoverable: true,
            },
          ),
        ),
      );
    };

    promise.then(
      (completed) => settle(() => resolve(completed)),
      (error: unknown) => settle(() => reject(error)),
    );

    if (signal.aborted) {
      abortHandler();
      return;
    }
    signal.addEventListener("abort", abortHandler, { once: true });
  });
}

async function runBackgroundAgent(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
  registry: RuntimeTaskRegistry,
  taskAbort: SubagentTaskAbortHandle,
  runOptions?: SubagentRunOptions,
  executionOptions: SubagentExecutionOptions = {},
): Promise<void> {
  let sessionReady = false;
  let seat: SubagentSeatLease | undefined;
  let activityWatchdog: ReturnType<typeof createTaskActivityWatchdog> | undefined;
  // 本次运行的模型用量事件：失败通知里的部分报告与用量从这里取。
  const runModelEvents: SessionEvent[] = [];
  try {
    let completed: { events: SessionEvent[]; output: AgentCompletedOutput };
    try {
      // 与 child 就绪时同一判断：registry 已换成另一次执行时也不启动（07-subagent.md 执行流程第 11 步）。SendMessage
      // 在上一次执行的工作全部结束前不恢复，生产上记录不会换成另一次执行，这里留作防御。
      // 修复原因（2026-11-20）：这里原来只看是否终态，记录已换成另一次执行时本次的 child 照样启动，与新的执行同时
      // 打开同一个 child session，直到就绪时才被拒绝。
      if (!isLiveSubagentExecution(registry, lifecycle)) {
        executionOptions.onSessionStartFailed?.(new Error("Subagent stopped during startup"));
        return;
      }
      runOptions?.signal?.throwIfAborted();
      // 进程级座位闸门（复活即占座）：等座在看门狗武装**之前**——等座是合法等待，不该吃
      // inactivity 计时；取消能力由 taskAbort 提供（TaskStop / 父 signal）。等座被拒时
      // acquire 不占座，经下面 sessionStartFailed 分支交回 start()/复活入口的既有失败路径。
      seat = await acquireSubagentSeat(options, taskAbort.signal);
      // 后台与前台同构：派发前就武装看门狗（覆盖 child 持久化/恢复这段可能永久挂起的
      // setup），活动事件经 runExploreAgent 的 reportActivity 由子会话事件订阅送入。
      activityWatchdog = createTaskActivityWatchdog(options, request, lifecycle, taskAbort);
      activityWatchdog.start();
      completed = await guardSubagentPromiseWithAbort(
        runAgentToCompletion(
          options,
          request,
          lifecycle,
          registry,
          runOptions,
          {
            onEvent: collectRunModelEvents(lifecycle, runModelEvents),
            reportActivity: activityWatchdog.reportActivity,
          },
          {
            ...executionOptions,
            onSessionReady: async () => {
              await executionOptions.onSessionReady?.();
              sessionReady = true;
            },
          },
        ),
        request,
        lifecycle,
        taskAbort.signal,
      );
    } catch (error) {
      if (!sessionReady) {
        executionOptions.onSessionStartFailed?.(error);
        return;
      }
      await finalizeBackgroundFailure(options, request, lifecycle, registry, error, runModelEvents);
      return;
    }
    // 一次执行只走一条收尾：完成收尾抛出的写入错误不转进失败收尾（07-subagent.md 后台流程第 7 步）。
    // 修复原因：原来完成收尾写文件失败时进入下面的失败收尾，已经完成的运行被报成 failed，失败原因是写入错误。
    await finalizeBackgroundCompletion(options, request, lifecycle, registry, completed);
  } finally {
    // 不变式：在跑就有表，settle 必停表。
    activityWatchdog?.stop();
    taskAbort.dispose();
    // 终局收口：completed / failed / 看门狗超时 / TaskStop / 复活失败统一在此归还座位
    //（lease 幂等，同一次 settle 只释放一次）。
    seat?.release();
  }
}

interface SubagentExecutionOptions {
  resumeFromStore?: boolean;
  onSessionReady?: () => Promise<void>;
  onSessionStartFailed?: (error: unknown) => void;
}

/**
 * child 就绪时宣布子代理开始运行（写 SubagentSpawned）。前台启动、后台启动、SendMessage 恢复三个入口共用
 * （07-subagent.md 执行流程第 11 步）：
 * - 写之前读 registry：本次执行已移除、已换执行或已是终态（停止入口先提交 killed）时不写，抛错让 child 收尾。
 * - 写完后再看一次取消信号和 registry：写入期间被取消或停止同样抛错。Spawned 已写出：被停止时终态由停止入口写；
 *   没被停止时只有前台启动的失败处理补写 SubagentStopped(failed)，后台启动和恢复撤销登记、不补写终态。
 *   onChildSessionReady 只要 Spawned 写完就调用，在这次检查之前。
 * onSpawnedWrite 在发起写入时同步拿到写入的 promise：前台启动的失败处理要排在它之后补写终态。
 * 修复原因（2026-11-19）：后台启动与 SendMessage 恢复原来各写一份、不读 registry。恢复准备期间被停止时，
 * 「开始运行」排在「已停止」之后，界面一直显示运行中，停止无效。
 */
async function announceSubagentStart(input: {
  lifecycle: SubagentLifecycle;
  onChildSessionReady?: SubagentStartOptions["onChildSessionReady"];
  onSpawnedWrite?: (write: Promise<void>) => void;
  options: ExploreSubagentPortOptions;
  payload: Record<string, unknown>;
  registry: RuntimeTaskRegistry;
  request: SubagentRunRequest;
  signal: AbortSignal;
}): Promise<void> {
  const { lifecycle } = input;
  assertLiveSubagentExecution(input);
  const write = emitSubagentEvent(
    input.options,
    SessionEventType.SubagentSpawned,
    input.request,
    lifecycle.runTraceContext,
    input.payload,
  );
  input.onSpawnedWrite?.(write);
  await write;
  input.onChildSessionReady?.({
    agentId: lifecycle.agentId,
    childSessionId: lifecycle.childSessionId,
    outputFile: lifecycle.outputFile,
  });
  input.signal.throwIfAborted();
  assertLiveSubagentExecution(input);
}

/** 本次执行仍是 registry 里没结束的那一次；否则抛错（已取消时抛取消原因）。 */
function assertLiveSubagentExecution(input: {
  lifecycle: SubagentLifecycle;
  registry: RuntimeTaskRegistry;
  signal: AbortSignal;
}): void {
  if (isLiveSubagentExecution(input.registry, input.lifecycle)) return;
  input.signal.throwIfAborted();
  throw new Error(`${SUBAGENT_STOPPED_BEFORE_READY_MESSAGE}: ${input.lifecycle.agentId}`);
}

/** registry 里这个 agentId 的记录仍属于本次执行，且没有进入终态。 */
function isLiveSubagentExecution(
  registry: RuntimeTaskRegistry,
  lifecycle: SubagentLifecycle,
): boolean {
  const current = registry.get(lifecycle.agentId);
  return current?.executionId === lifecycle.executionId && !isTerminalRuntimeTask(current);
}

/**
 * 启动准备失败（写启动元数据失败、child 就绪前失败或被拒绝）时按 registry 处理，三个入口共用
 * （07-subagent.md 执行流程第 11 步）：
 * - 记录仍是本次执行、且没被停止：调用 rollback 撤销登记（rolled_back）：新启动移除记录，恢复放回恢复前的终态快照。
 * - 其他情况不碰这条记录，按被停止处理（stopped）：本次执行已被停止入口收口为 killed（终态事件和通知归
 *   stopTask）。记录已换成另一次执行时也一样：SendMessage 在上一次执行的工作全部结束前不恢复，生产上走不到，留作防御。
 * 修复原因（2026-11-19）：后台启动与恢复原来不看 registry 就移除记录或放回旧快照，盖掉停止入口提交的 killed，
 * stopTask 随后读不到自己的执行，不写终态事件。
 * 修复原因（2026-11-20）：写停止产物失败时停止收尾曾提前结束，另一次 SendMessage 能在本次准备结束前登记新的执行；
 * 那时记录已属于另一次执行，这里照旧抛出原错误，SendMessage 以内部错误结束，不返回被停止的结果。
 */
function settleSubagentSetupFailure(
  registry: RuntimeTaskRegistry,
  lifecycle: SubagentLifecycle,
  rollback: () => void,
): "rolled_back" | "stopped" {
  const current = registry.get(lifecycle.agentId);
  if (current?.executionId !== lifecycle.executionId || current.status === "killed")
    return "stopped";
  rollback();
  return "rolled_back";
}

/** 恢复准备期间被停止：不恢复，消息没有送达（07-subagent.md「SendMessage 当前范围」）。 */
function createResumeStoppedResult(
  options: ExploreSubagentPortOptions,
  request: SubagentSendMessageRequest,
  agentId: string,
): SubagentSendMessageResult {
  options.logger?.info("Local agent was stopped before a resume could take the message", {
    ...traceContextToLogContext(request.trace),
    agentId,
    event: "subagent.send_message.resume_stopped",
    module: "core.subagent",
    parentToolCallId: request.parentToolCallId,
  });
  return createSendMessageFailure(
    request,
    `${agentId} was stopped before it could take the message. The message was not delivered.`,
  );
}

function createSubagentSessionReadyGate(): {
  promise: Promise<void>;
  reject(error: unknown): void;
  resolve(): void;
} {
  let resolvePromise!: () => void;
  let rejectPromise!: (error: unknown) => void;
  const promise = new Promise<void>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  let settled = false;
  return {
    promise,
    reject: (error) => {
      if (settled) return;
      settled = true;
      rejectPromise(error);
    },
    resolve: () => {
      if (settled) return;
      settled = true;
      resolvePromise();
    },
  };
}

function createMessageSinkRegistration(
  lifecycle: Pick<SubagentLifecycle, "agentId" | "runTraceContext">,
  registry: RuntimeTaskRegistry,
): (sink: RuntimeTaskMessageSink) => void {
  return (sink) => {
    registry.update(lifecycle.agentId, (task) => ({
      ...task,
      messageSink: sink,
    }));
  };
}

function createRuntimeTaskSnapshot(input: {
  isBackgrounded: boolean;
  lifecycle: SubagentLifecycle;
  request: SubagentRunRequest;
  startedAt: Date;
  status: RuntimeTaskSnapshot["status"];
  foregroundModelOverride?: boolean;
}): RuntimeTaskSnapshot {
  return {
    taskId: input.lifecycle.agentId,
    executionId: input.lifecycle.executionId,
    agentId: input.lifecycle.agentId,
    agentType: input.request.agentType,
    childSessionId: input.lifecycle.childSessionId,
    description: input.request.description,
    isBackgrounded: input.isBackgrounded,
    ...(input.foregroundModelOverride ? { foregroundModelOverride: true } : {}),
    outputFile: input.lifecycle.outputFile,
    parentToolCallId: input.request.parentToolCallId,
    parentSessionId: input.request.sessionId,
    prompt: input.request.prompt,
    startedAt: input.startedAt,
    status: input.status,
    taskType: "local_agent",
    traceContext: input.lifecycle.runTraceContext,
    type: "local_agent",
    turnId: input.request.turnId,
  };
}

/** 终态快照不带只属于运行中的状态：消息投递（sink）与 parked。 */
function withoutRunningState(task: RuntimeTaskSnapshot): RuntimeTaskSnapshot {
  const { messageSink: _messageSink, parked: _parked, ...snapshot } = task;
  return snapshot;
}

function createAgentBackgroundedOutput(
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
): AgentBackgroundedOutput {
  return {
    status: "async_launched",
    isAsync: true,
    agentId: lifecycle.agentId,
    agentType: request.agentType,
    description: request.description,
    prompt: request.prompt,
    childSessionId: lifecycle.childSessionId,
    backgroundTaskId: lifecycle.agentId,
    outputFile: lifecycle.outputFile,
    canReadOutputFile: request.callerCanReadOutputFile === true,
  };
}

/**
 * 后台完成、失败的收尾（07-subagent.md 后台流程第 7 步）。先在同一段同步代码里认领终态、把通知放进父命令队列，
 * 再写结果文件，最后写终态事件。先认领的一方赢，没认领到（已被停止入口收口）就什么都不写。
 * 认领和入队不能分开：-p 的退出判断、后台任务追踪器、TaskOutput 按 registry 判断，看到终态时通知必须已在队列里。
 * 修复原因：原来先写结果文件再认领，写文件期间被停止时两边都写文件，registry 是 killed，metadata.json 却可能是
 * completed。
 */
async function finalizeBackgroundCompletion(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
  registry: RuntimeTaskRegistry,
  completed: { output: AgentCompletedOutput },
): Promise<void> {
  const notification: LocalAgentTaskNotificationInput = {
    agentId: completed.output.agentId,
    agentType: completed.output.agentType,
    description: completed.output.description,
    outputFile: lifecycle.outputFile,
    parentToolCallId: String(request.parentToolCallId),
    result: completed.output.content.map((block) => block.text).join("\n\n"),
    status: "completed",
    totalDurationMs: completed.output.totalDurationMs,
    totalTokens: completed.output.totalTokens,
    totalToolUseCount: completed.output.totalToolUseCount,
    usage: completed.output.usage,
  };
  const completedAt = new Date();
  let claimed = false;
  const task = registry.update(lifecycle.agentId, (current) => {
    if (current.executionId !== lifecycle.executionId || isTerminalRuntimeTask(current))
      return current;
    claimed = true;
    return {
      ...withoutRunningState(current),
      status: "completed",
      completedAt,
      output: completed.output,
      usage: {
        durationMs: completed.output.totalDurationMs,
        modelUsage: completed.output.usage,
        toolUseCount: completed.output.totalToolUseCount,
        totalTokens: completed.output.totalTokens,
      },
    };
  });
  if (!claimed) return;
  enqueueBackgroundNotification(
    options,
    registry,
    lifecycle.agentId,
    notification,
    lifecycle.runTraceContext,
  );
  const artifactFailure = await writeAgentArtifactsOrWarn(
    options,
    lifecycle,
    { background: true, status: "completed" },
    () => writeCompletedAgentArtifacts(lifecycle, request, completed.output),
  );
  if (task) {
    await emitBackgroundTaskCompletedEvent(options, request, lifecycle.runTraceContext, task);
  }

  const completedPayload = {
    agentId: lifecycle.agentId,
    executionId: lifecycle.executionId,
    agentType: request.agentType,
    background: true,
    childSessionId: lifecycle.childSessionId,
    parentToolCallId: request.parentToolCallId,
    status: "completed",
    outputFile: lifecycle.outputFile,
    totalDurationMs: completed.output.totalDurationMs,
    totalToolUseCount: completed.output.totalToolUseCount,
    totalTokens: completed.output.totalTokens,
  };
  await emitSubagentEvent(
    options,
    SessionEventType.SubagentStopped,
    request,
    lifecycle.runTraceContext,
    completedPayload,
  );
  await runSubagentLifecycleHooks(
    options,
    SessionEventType.SubagentStopped,
    request,
    completedPayload,
  );

  options.logger?.info("Subagent background task completed", {
    ...traceContextToLogContext(lifecycle.runTraceContext),
    agentId: lifecycle.agentId,
    durationMs: completed.output.totalDurationMs,
    event: "subagent.background.completed",
    module: "core.subagent",
    status: "completed",
    totalToolUseCount: completed.output.totalToolUseCount,
    totalTokens: completed.output.totalTokens,
  });
  if (artifactFailure) throw artifactFailure.error;
}

/** 后台失败的收尾，顺序与 finalizeBackgroundCompletion 相同。 */
async function finalizeBackgroundFailure(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
  registry: RuntimeTaskRegistry,
  error: unknown,
  runModelEvents: readonly SessionEvent[],
): Promise<void> {
  // background runner 收到的通常是 Turn failure wrapper，直接读 message
  // 会把 provider 的 429 原文替换成通用的 “Turn execution failed”；这里只选择
  // wrapper 下的根因 message，不压缩空白或截断 provider 原文。
  const errorMessage = error instanceof Error ? selectExecutionErrorMessage(error) : String(error);
  const completedAt = new Date();
  const totalDurationMs = Date.now() - lifecycle.startedAt;
  const notification: LocalAgentTaskNotificationInput = {
    agentId: lifecycle.agentId,
    agentType: request.agentType,
    description: request.description,
    error: errorMessage,
    // 失败分类必须在这里算：只有这一层还握着原始 error 对象，通知本身只拿得到字符串。
    failureRecovery: classifySubagentFailure(error),
    outputFile: lifecycle.outputFile,
    parentToolCallId: String(request.parentToolCallId),
    // 修复原因（2026-11-09）：失败通知原来不带 <result>，后台子代理跑了很多步后失败，父模型拿不到
    // 已写出的正文，只能从头重跑。与同步失败取同一段部分报告；没有正文时不带。
    result: findLatestSubagentStepText(runModelEvents),
    status: "failed",
    totalDurationMs,
  };
  let claimed = false;
  const task = registry.update(lifecycle.agentId, (current) => {
    if (current.executionId !== lifecycle.executionId || isTerminalRuntimeTask(current))
      return current;
    claimed = true;
    return {
      ...withoutRunningState(current),
      status: "failed",
      completedAt,
      error: errorMessage,
      usage: { durationMs: totalDurationMs },
    };
  });
  if (!claimed) return;
  enqueueBackgroundNotification(
    options,
    registry,
    lifecycle.agentId,
    notification,
    lifecycle.runTraceContext,
  );
  const artifactFailure = await writeAgentArtifactsOrWarn(
    options,
    lifecycle,
    { background: true, status: "failed" },
    () => writeFailedAgentArtifacts(lifecycle, request, errorMessage),
  );
  if (task) {
    await emitBackgroundTaskCompletedEvent(options, request, lifecycle.runTraceContext, task);
  }

  const failedPayload = {
    agentId: lifecycle.agentId,
    executionId: lifecycle.executionId,
    agentType: request.agentType,
    background: true,
    childSessionId: lifecycle.childSessionId,
    parentToolCallId: request.parentToolCallId,
    status: "failed",
    outputFile: lifecycle.outputFile,
    totalDurationMs,
    error: errorMessage,
  };
  await emitSubagentEvent(
    options,
    SessionEventType.SubagentStopped,
    request,
    lifecycle.runTraceContext,
    failedPayload,
  );
  await runSubagentLifecycleHooks(
    options,
    SessionEventType.SubagentStopped,
    request,
    failedPayload,
  );

  options.logger?.warn("Subagent background task failed", {
    ...traceContextToLogContext(lifecycle.runTraceContext),
    agentId: lifecycle.agentId,
    errorMessage,
    event: "subagent.background.failed",
    module: "core.subagent",
    status: "failed",
  });
  if (artifactFailure) throw artifactFailure.error;
}

interface StoppedBackgroundAgentTask {
  initiator: SubagentStopOptions["initiator"];
  previousTask: RuntimeTaskSnapshot;
  task: RuntimeTaskSnapshot;
  totalDurationMs: number;
  traceContext: TraceContext;
}

const BACKGROUND_AGENT_STOPPED_STATE = {
  backgroundEventStatus: "cancelled",
  message: "Background agent task stopped.",
  notificationStatus: "stopped",
  registryStatus: "killed",
  subagentEventStatus: "stopped",
} as const;

const SUBAGENT_STOPPED_BEFORE_READY_MESSAGE = "Subagent stopped before its session was ready";

function createBackgroundStoppedTask(
  registry: RuntimeTaskRegistry,
  task: RuntimeTaskSnapshot,
  initiator: SubagentStopOptions["initiator"],
): StoppedBackgroundAgentTask | undefined {
  const current = registry.get(task.taskId);
  if (!current || isTerminalRuntimeTask(current)) return undefined;

  const completedAt = new Date();
  const totalDurationMs = Math.max(0, completedAt.getTime() - current.startedAt.getTime());
  const stopped: RuntimeTaskSnapshot = {
    ...withoutRunningState(current),
    status: BACKGROUND_AGENT_STOPPED_STATE.registryStatus,
    completedAt,
    error: BACKGROUND_AGENT_STOPPED_STATE.message,
    usage: {
      durationMs: totalDurationMs,
    },
  };

  const traceContext = traceContextFromRuntimeTask(stopped);
  return { initiator, previousTask: current, task: stopped, totalDurationMs, traceContext };
}

/** 停止入口的 killed 通知；后台任务在提交 killed 的同一段同步代码里入队（见 stopTask）。 */
function createStoppedNotification(
  stopped: StoppedBackgroundAgentTask,
): LocalAgentTaskNotificationInput {
  return {
    agentId: stopped.task.agentId,
    agentType: stopped.task.agentType,
    description: stopped.task.description,
    outputFile: stopped.task.outputFile ?? "",
    parentToolCallId: String(stopped.task.parentToolCallId ?? stopped.task.taskId),
    status: BACKGROUND_AGENT_STOPPED_STATE.notificationStatus,
    stopInitiator: stopped.initiator,
    totalDurationMs: stopped.totalDurationMs,
  };
}

/**
 * 停止入口提交 killed 之后的收尾：写停止产物，再写终态事件（07-subagent.md 后台流程第 7 步「停止的顺序」）。
 * 后台任务的取消和 killed 通知已由 stopTask 在提交 killed 的同一段同步代码里做完；notificationFailed 是那次入队的结果。
 */
async function finalizeBackgroundStopped(
  options: ExploreSubagentPortOptions,
  registry: RuntimeTaskRegistry,
  stopped: StoppedBackgroundAgentTask,
  notificationFailed: boolean,
): Promise<RuntimeTaskSnapshot | undefined> {
  let artifactFailure: { error: unknown } | undefined;
  try {
    await writeStoppedAgentArtifacts(stopped.task);
  } catch (error) {
    // killed 已提交；产物写入失败不能阻断结束事件，否则后续 Stop 被拒后胶囊永久残留。
    // 先完成取消和终态发布，再向调用方报告原始文件错误。
    artifactFailure = { error };
    options.logger?.warn("Failed to write stopped subagent artifacts", {
      ...traceContextToLogContext(stopped.traceContext),
      event: "subagent.stop.artifacts.failed",
      module: "core.subagent",
      taskId: stopped.task.taskId,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  }
  // killed 已提交，通知没能入队也不能阻断终态投影，否则胶囊会残留不可停止的 running 行；最后再报告。
  const committed = registry.get(stopped.task.taskId);
  if (
    !committed ||
    committed.executionId !== stopped.task.executionId ||
    committed.status !== "killed"
  ) {
    if (artifactFailure) throw artifactFailure.error;
    return stopped.task;
  }
  if (stopped.previousTask.isBackgrounded) {
    await emitRuntimeTaskBackgroundCompletedEvent(options, committed, stopped.traceContext);
  }
  await emitRuntimeTaskSubagentStoppedEvent(
    options,
    committed,
    stopped.traceContext,
    stopped.totalDurationMs,
  );
  options.logger?.info("Subagent background task stopped", {
    ...traceContextToLogContext(stopped.traceContext),
    agentId: stopped.task.agentId,
    event: "subagent.background.stopped",
    module: "core.subagent",
    status: BACKGROUND_AGENT_STOPPED_STATE.backgroundEventStatus,
  });
  if (artifactFailure) throw artifactFailure.error;
  if (notificationFailed) {
    throw new Error(
      `Background agent task stopped notification was not enqueued: ${stopped.task.taskId}`,
    );
  }
  return committed;
}

async function emitBackgroundTaskCompletedEvent(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  traceContext: TraceContext,
  task: RuntimeTaskSnapshot,
): Promise<void> {
  if (!isTerminalRuntimeTask(task)) return;
  await emitSubagentEvent(
    options,
    SessionEventType.BackgroundTaskCompleted,
    request,
    traceContext,
    {
      taskId: task.taskId,
      toolCallId: String(request.parentToolCallId),
      toolName: "Agent",
      taskKind: "subagent",
      childSessionId: task.childSessionId,
      cancellable: false,
      // 事件合并时忽略缺席的字段：从 parked 进入终态时不显式带 false，投影里会留下 parked: true。
      parked: false,
      description: task.description,
      status: task.status,
      startedAt: task.startedAt,
      completedAt: task.completedAt ?? new Date(),
      outputPath: task.outputFile,
      terminalId: task.taskId,
    },
  );
}

/**
 * 续跑（SendMessage resume / 输入复活）把注册表条目重新注册为 running 时，向父会话
 * 补发 BackgroundTaskStarted：投影只由 BackgroundTask* 事件驱动，不补这条，投影会
 * 永久停在旧生命的终态（TaskStop 拒绝、面板显示已结束，而注册表明明在跑）。
 * Started 的 reducer 是整条替换语义，旧生命的 completedAt/outputTail 不会带进新生命。
 */
async function emitBackgroundTaskRunningEvent(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  traceContext: TraceContext,
  task: RuntimeTaskSnapshot,
): Promise<void> {
  await emitSubagentEvent(options, SessionEventType.BackgroundTaskStarted, request, traceContext, {
    taskId: task.taskId,
    toolCallId: String(task.parentToolCallId ?? request.parentToolCallId),
    toolName: "Agent",
    taskKind: "subagent",
    childSessionId: task.childSessionId,
    cancellable: true,
    description: task.description,
    status: "running",
    startedAt: task.startedAt,
    outputPath: task.outputFile,
    terminalId: task.taskId,
  });
}

async function emitRuntimeTaskBackgroundCompletedEvent(
  options: ExploreSubagentPortOptions,
  task: RuntimeTaskSnapshot,
  traceContext: TraceContext,
): Promise<void> {
  if (!task.parentSessionId) return;
  const event = createSessionEvent(
    SessionEventType.BackgroundTaskCompleted,
    task.parentSessionId,
    {
      taskId: task.taskId,
      toolCallId: String(task.parentToolCallId ?? task.taskId),
      toolName: "Agent",
      taskKind: "subagent",
      childSessionId: task.childSessionId,
      cancellable: false,
      // 与 emitBackgroundTaskCompletedEvent 相同：显式带 false，不留下运行中的 parked。
      parked: false,
      description: task.description,
      status: BACKGROUND_AGENT_STOPPED_STATE.backgroundEventStatus,
      startedAt: task.startedAt,
      completedAt: task.completedAt ?? new Date(),
      outputPath: task.outputFile,
      terminalId: task.taskId,
    },
    {
      turnId: task.turnId,
      traceId: traceContext.traceId,
    },
  );
  await options.emitParentEvent(event, traceContext);
}

async function emitRuntimeTaskSubagentStoppedEvent(
  options: ExploreSubagentPortOptions,
  task: RuntimeTaskSnapshot,
  traceContext: TraceContext,
  totalDurationMs: number,
): Promise<void> {
  if (!task.parentSessionId) return;
  const event = createSessionEvent(
    SessionEventType.SubagentStopped,
    task.parentSessionId,
    {
      agentId: task.agentId,
      executionId: task.executionId,
      agentType: task.agentType,
      background: task.isBackgrounded === true,
      childSessionId: task.childSessionId,
      parentToolCallId: task.parentToolCallId,
      status: BACKGROUND_AGENT_STOPPED_STATE.subagentEventStatus,
      outputFile: task.outputFile,
      totalDurationMs,
      error: task.error,
    },
    {
      turnId: task.turnId,
      traceId: traceContext.traceId,
    },
  );
  await options.emitParentEvent(event, traceContext);
  await runSubagentLifecycleHooks(
    options,
    SessionEventType.SubagentStopped,
    {
      agentType: task.agentType,
      description: task.description,
      parentToolCallId: task.parentToolCallId,
      prompt: task.prompt,
      sessionId: task.parentSessionId,
      trace: traceContextFromRuntimeTask(task),
      turnId: task.turnId,
    },
    {
      agentId: task.agentId,
      agentType: task.agentType,
      childSessionId: task.childSessionId,
      parentToolCallId: task.parentToolCallId,
      status: BACKGROUND_AGENT_STOPPED_STATE.subagentEventStatus,
      totalDurationMs,
      error: task.error,
    },
  );
}

// ============================================================
// 输入复活（spec `subagent-input-revival.md`）
// ============================================================
//
// 子会话被输入（v4 sendText 直发等）重新驱动时，这轮不在任何 runner 执行体手里。
// 两个入口把它纳回既有生命周期：开轮 `reviveSubagentTaskForInputTurn` 重新注册 running，
// 轮末 `settleSubagentInputRevival*` 走 finalize* 结算。所有权判据是快照上的
// `inputRevival` 标记（D3）：派发轮与 SendMessage 复活轮开轮前已由 runner 注册为
// 非终态或无标记，下面两处对它们恒 no-op，杜绝双结算。

/** 输入轮宿主：turn 挂钩所在的子 runtime 提供的最小面（结构化声明，不引入 runtime 依赖边）。 */
export interface SubagentInputTurnHost {
  steerTurn(input: string | TurnSteerInput): Promise<TurnSteerResult>;
  stopActiveForegroundExecution?(options?: { reason?: string }): unknown;
  /**
   * 子会话首条**真实** user 消息的正文（spec D10 边界 2）。
   *
   * 跨进程重建的请求来自 lifecycle entry，那里没有原文 prompt；而结算会把 prompt 写进
   * metadata.json，缺了它就会用空串覆盖掉派发时那份。子会话自己的历史才是原文的唯一
   * 权威，所以由宿主在复活开轮时补回，不拿描述或本轮新消息冒充。
   */
  readInitialPrompt?(): string | undefined;
}

interface SubagentInputRevivalBinding extends SubagentInputRevivalBindingBase {
  options: ExploreSubagentPortOptions;
  registry: RuntimeTaskRegistry;
  /** 最近一次构造该任务的执行请求（原始派发或最近一次 SendMessage 复活）。 */
  request: SubagentRunRequest;
}

/** 三处快照注册点共用的登记（run / start / SendMessage resume）。 */
function registerInputRevivalBindingForTask(
  options: ExploreSubagentPortOptions,
  registry: RuntimeTaskRegistry,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
): void {
  registerInputRevivalBinding({
    agentId: lifecycle.agentId,
    childSessionId: lifecycle.childSessionId,
    parentSessionId: request.sessionId,
    options,
    registry,
    request,
  });
}

/**
 * 冷恢复重建登记（spec D10）：父会话按持久化 lifecycle entry 把子会话重新挂回桥。
 *
 * 与上面的执行体登记走同一个 `registerInputRevivalBinding`，区别只在**请求来源**——
 * 这里没有派发时的活对象，`request` 由调用方从 entry 重建（不含 prompt，复活开轮时补）。
 * 返回是否真的写入：已存在活绑定（同进程派发/续跑）时不覆盖，调用方据此记账。
 */
export function registerPersistedInputRevivalBinding(input: {
  options: ExploreSubagentPortOptions;
  registry: RuntimeTaskRegistry;
  request: SubagentRunRequest;
  agentId: string;
  childSessionId: SessionId;
  parentSessionId: SessionId;
}): boolean {
  if (getInputRevivalBinding(input.childSessionId)) return false;
  registerInputRevivalBinding({
    agentId: input.agentId,
    childSessionId: input.childSessionId,
    parentSessionId: input.parentSessionId,
    options: input.options,
    registry: input.registry,
    request: input.request,
  });
  return true;
}

function resolveInputRevivalProfile(
  binding: SubagentInputRevivalBinding,
  agentType: string,
): AgentProfile {
  const profile = binding.options.getProfiles?.().find((candidate) => candidate.name === agentType);
  // profile 被删除只影响 metadata 的 profileSnapshot；结算与事件不能因此缺席。
  return profile ?? { name: agentType, description: "", source: "built-in", systemPrompt: "" };
}

function inputRevivalRequest(
  binding: SubagentInputRevivalBinding,
  context: { turnId: TurnId; traceContext: TraceContext },
): SubagentRunRequest {
  // 通知锚点沿用最近一次构造请求的 parentToolCallId（D2/通知锚点）：翻的是原始
  // Agent 卡片或最近一次 SendMessage 卡片，与 runner 复活路径同语义。
  return { ...binding.request, turnId: context.turnId, trace: context.traceContext };
}

/**
 * 复活轮的任务来源（spec D10）：注册表优先——同进程派发/续跑的任务在内存里，最新且权威；
 * 未命中时按父会话的 lifecycle entry 重建终态快照。进程重启后注册表为空，但子会话与
 * 那条 entry 都还在库里，agent 没有消失、只是不在内存。
 *
 * 非终态一律不复活：那意味着「本进程正在跑」，注册表必然命中；重建路径上出现非终态
 * 只能是陈旧值（spawn-only），重建器已把它归一为 `lost`，这里再守一道。
 */
async function resolveRevivableTask(
  binding: SubagentInputRevivalBinding,
): Promise<RuntimeTaskSnapshot | undefined> {
  const live = binding.registry.get(binding.agentId);
  if (live) {
    return live.type === "local_agent" && isTerminalRuntimeTask(live) ? live : undefined;
  }
  const persisted = await binding.options.findPersistedSubagentTask?.(binding.agentId);
  return persisted && persisted.type === "local_agent" && isTerminalRuntimeTask(persisted)
    ? persisted
    : undefined;
}

/**
 * 输入轮开轮钩（`executeTurnCommand` 入口，仅 subagent_child）。
 * 只在任务已终态时复活：非终态说明本轮由 runner 执行体持有（开轮前已注册 running），
 * 归 runner 结算。任何失败只 warn——复活失败退化为现状（该轮无通知），不阻断用户输入。
 */
export async function reviveSubagentTaskForInputTurn(
  childSessionId: SessionId,
  host: SubagentInputTurnHost,
  context: { turnId: TurnId; traceContext: TraceContext },
): Promise<void> {
  const binding = getInputRevivalBinding<SubagentInputRevivalBinding>(childSessionId);
  if (!binding) return;
  try {
    const task = await resolveRevivableTask(binding);
    if (!task) return;

    const request = inputRevivalRequest(binding, context);
    // D10 边界 2：跨进程重建的请求没有原文 prompt。结算会把它写进 metadata.json，
    // 缺了就会用空串覆盖派发时那份，所以从子会话自己的首条真实 user 消息补回并缓存，
    // 轮末结算复用同一个请求对象。
    if (!request.prompt) {
      const initialPrompt = host.readInitialPrompt?.();
      if (initialPrompt) {
        request.prompt = initialPrompt;
        binding.request.prompt = initialPrompt;
      }
    }
    const lifecycle = createSubagentLifecycleFromTask(
      binding.options,
      request,
      resolveInputRevivalProfile(binding, request.agentType),
      task,
    );
    if (!lifecycle) return;

    // 保留身份面；丢弃上一命的执行态（正文/用量/停止原因），避免 TaskOutput 读到旧命内容。
    const {
      completedAt: _completedAt,
      error: _error,
      foregroundModelOverride: _foregroundModelOverride,
      messageSink: _messageSink,
      output: _output,
      stopInitiator: _stopInitiator,
      usage: _usage,
      ...identity
    } = task;
    binding.registry.register({
      ...identity,
      // 上一命的 executionId 属于已结束的执行；复活轮自己这一命用 lifecycle 的 id，
      // 轮末结算据此才能通过 finalize* 的执行归属守卫。
      executionId: lifecycle.executionId,
      status: "running",
      notified: false,
      inputRevival: true,
      // 无前台等待者：SendMessage 对它走 sink steer，而非释放前台等待。
      isBackgrounded: true,
      startedAt: new Date(),
      turnId: context.turnId,
      traceContext: context.traceContext,
    });
    // stopTask 要停的是真实执行的轮：复活轮没有 runner 的 AbortController，只能经桥停。
    binding.stopTurn = () => {
      host.stopActiveForegroundExecution?.({ reason: "subagent input revival stopped" });
    };
    createMessageSinkRegistration(
      lifecycle,
      binding.registry,
    )(createSubagentMessageSink(host, { traceContext: context.traceContext }));

    const revivedTask = binding.registry.get(binding.agentId);
    if (revivedTask) {
      await emitBackgroundTaskRunningEvent(
        binding.options,
        request,
        lifecycle.runTraceContext,
        revivedTask,
      );
    }
    // 复活可见性（spec subagent-input-revival.md D8）：父代理只持有上一命的终态快照，
    // 用户面板发起的复活对它不可见——不补这条「又活了」，它会照旧重开一个重复子代理。
    // SendMessage 续跑的工具回执已自带同义句（resumed it in the background），
    // 这里只覆盖面板直发的 input revival。
    // 刻意不经 enqueueBackgroundNotification：那条路会 claim notified，把终态通知堵死。
    binding.options.enqueueParentTaskNotification?.({
      originMeta: {
        backgroundSource: "subagent",
        title: request.description.trim() || binding.agentId,
        workId: binding.agentId,
      },
      taskId: binding.agentId,
      text: formatLocalAgentTaskRevivedNotification({
        agentId: binding.agentId,
        agentType: request.agentType,
        description: request.description,
        outputFile: lifecycle.outputFile,
        parentToolCallId: String(request.parentToolCallId ?? binding.agentId),
      }),
      traceContext: context.traceContext,
    });
    const spawnedPayload = {
      agentId: binding.agentId,
      taskId: binding.agentId,
      executionId: lifecycle.executionId,
      agentType: request.agentType,
      background: true,
      childSessionId,
      description: request.description,
      outputFile: lifecycle.outputFile,
      parentToolCallId: request.parentToolCallId,
      prompt: request.prompt,
      resumed: true,
      status: "running",
    };
    await emitSubagentEvent(
      binding.options,
      SessionEventType.SubagentSpawned,
      request,
      lifecycle.runTraceContext,
      spawnedPayload,
    );
    await runSubagentLifecycleHooks(
      binding.options,
      SessionEventType.SubagentSpawned,
      request,
      spawnedPayload,
    );
    binding.options.logger?.info("Subagent input revival registered", {
      ...traceContextToLogContext(context.traceContext),
      agentId: binding.agentId,
      childSessionId,
      event: "subagent.input_revival.registered",
      module: "core.subagent",
      parentToolCallId: request.parentToolCallId,
      status: "started",
    });
  } catch (error) {
    binding.options.logger?.warn("Subagent input revival failed to register", {
      ...traceContextToLogContext(context.traceContext),
      childSessionId,
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "subagent.input_revival.failed",
      module: "core.subagent",
      status: "failed",
    });
  }
}

/** 输入轮成功终局：复用 finalizeBackgroundCompletion（产物/事件/hook/通知一体）。 */
export async function settleSubagentInputRevivalSuccess(
  childSessionId: SessionId,
  context: { turnId: TurnId; traceContext: TraceContext },
  result: { events: SessionEvent[]; response: string },
): Promise<void> {
  const binding = getInputRevivalBinding<SubagentInputRevivalBinding>(childSessionId);
  if (!binding) return;
  try {
    const task = binding.registry.get(binding.agentId);
    // 所有权与终态双守卫：非复活轮归 runner；stopTask 抢先结算的不再二次结算。
    if (!task?.inputRevival || isTerminalRuntimeTask(task)) return;
    binding.stopTurn = undefined;
    const request = inputRevivalRequest(binding, context);
    const lifecycle = createSubagentLifecycleFromTask(
      binding.options,
      request,
      resolveInputRevivalProfile(binding, request.agentType),
      task,
      task.executionId,
    );
    if (!lifecycle) return;
    const usage = aggregateModelUsage(result.events);
    const totalTokens = usage?.totalTokens;
    const totalToolUseCount = resolveSubagentToolUseCount(result.events);
    const output: AgentCompletedOutput = {
      status: "completed",
      agentId: binding.agentId,
      agentType: request.agentType,
      description: request.description,
      prompt: request.prompt,
      content: [{ type: "text", text: result.response }],
      totalDurationMs: Date.now() - task.startedAt.getTime(),
      totalToolUseCount,
      ...(totalTokens === undefined ? {} : { totalTokens }),
      ...(usage === undefined ? {} : { usage }),
    };
    await finalizeBackgroundCompletion(binding.options, request, lifecycle, binding.registry, {
      output,
    });
    binding.options.logger?.info("Subagent input revival completed", {
      ...traceContextToLogContext(context.traceContext),
      agentId: binding.agentId,
      childSessionId,
      event: "subagent.input_revival.completed",
      module: "core.subagent",
      status: "completed",
      totalToolUseCount,
    });
  } catch (error) {
    binding.options.logger?.warn("Subagent input revival settlement failed", {
      ...traceContextToLogContext(context.traceContext),
      childSessionId,
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "subagent.input_revival.settle_failed",
      module: "core.subagent",
      status: "failed",
    });
  }
}

/** 输入轮失败/中止终局：复用 finalizeBackgroundFailure（错误原文进父通知）。 */
export async function settleSubagentInputRevivalFailure(
  childSessionId: SessionId,
  context: { turnId: TurnId; traceContext: TraceContext },
  error: unknown,
): Promise<void> {
  const binding = getInputRevivalBinding<SubagentInputRevivalBinding>(childSessionId);
  if (!binding) return;
  try {
    const task = binding.registry.get(binding.agentId);
    if (!task?.inputRevival || isTerminalRuntimeTask(task)) return;
    binding.stopTurn = undefined;
    const request = inputRevivalRequest(binding, context);
    const lifecycle = createSubagentLifecycleFromTask(
      binding.options,
      request,
      resolveInputRevivalProfile(binding, request.agentType),
      task,
      task.executionId,
    );
    if (!lifecycle) return;
    // 输入复活轮的事件由宿主 turn 持有，终局钩子只拿得到 error：没有可回收的部分报告。
    await finalizeBackgroundFailure(
      binding.options,
      request,
      lifecycle,
      binding.registry,
      error,
      [],
    );
    binding.options.logger?.info("Subagent input revival failed", {
      ...traceContextToLogContext(context.traceContext),
      agentId: binding.agentId,
      childSessionId,
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "subagent.input_revival.turn_failed",
      module: "core.subagent",
      status: "failed",
    });
  } catch (settleError) {
    binding.options.logger?.warn("Subagent input revival settlement failed", {
      ...traceContextToLogContext(context.traceContext),
      childSessionId,
      errorMessage: settleError instanceof Error ? settleError.message : String(settleError),
      event: "subagent.input_revival.settle_failed",
      module: "core.subagent",
      status: "failed",
    });
  }
}

function enqueueBackgroundNotification(
  options: ExploreSubagentPortOptions,
  registry: RuntimeTaskRegistry,
  taskId: string,
  notification: LocalAgentTaskNotificationInput,
  traceContext: TraceContext,
): boolean {
  if (!options.enqueueParentTaskNotification) {
    options.logger?.warn("Skipped subagent background notification without parent queue", {
      ...traceContextToLogContext(traceContext),
      event: "subagent.background.notification.skipped",
      module: "core.subagent",
      taskId,
    });
    return false;
  }

  const task = registry.get(taskId);
  if (!task || task.notified) {
    options.logger?.debug("Skipped duplicate subagent background notification", {
      ...traceContextToLogContext(traceContext),
      event: "subagent.background.notification.duplicate",
      module: "core.subagent",
      reason: task ? "already_notified" : "task_missing",
      taskId,
    });
    return false;
  }

  try {
    options.enqueueParentTaskNotification({
      originMeta: {
        backgroundSource: "subagent",
        title: task.description.trim() || taskId,
        workId: taskId,
        // 通知文本与结构化终态出自同一份输入，App 不解析文本。中间通知（parked）不是终态，不带
        // subagentResult，也不计入「消费了后台 Agent 结果」的埋点（见 isBackgroundSubagentNotice）。
        ...(notification.status === "parked"
          ? { subagentInterim: true as const }
          : {
              subagentResult: localAgentSubagentResult({
                error: notification.error,
                status: notification.status,
              }),
            }),
      },
      taskId,
      // 三个 finalize 调用方都已先把 registry 更新为终态，此处读到的即宣告状态；
      // 任务缺席时留空——投递时没有宣告状态就不消解，保守投递。
      ...(task && isTerminalRuntimeTask(task) ? { announcedTaskStatus: task.status } : {}),
      text: formatLocalAgentTaskNotification(notification),
      traceContext,
    });
  } catch (error) {
    options.logger?.warn("Failed to enqueue subagent background notification", {
      ...traceContextToLogContext(traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "subagent.background.notification.failed",
      module: "core.subagent",
      taskId,
    });
    return false;
  }

  // 中间通知不占用终态通知：运行结束时同一个 task-id 还要再通知一次。
  if (notification.status !== "parked") {
    registry.update(taskId, (current) =>
      current.notified
        ? current
        : {
            ...current,
            notified: true,
          },
    );
  }
  options.logger?.info?.("Subagent background notification enqueued", {
    ...traceContextToLogContext(traceContext),
    event: "subagent.background.notification.enqueued",
    module: "core.subagent",
    taskId,
    ...(notification.status === "parked" ? { interim: true } : {}),
  });
  return true;
}

function traceContextFromRuntimeTask(task: RuntimeTaskSnapshot): TraceContext {
  return (
    task.traceContext ?? {
      traceId: createTraceId(),
      spanId: `span_${task.taskId}`,
      sessionId: task.parentSessionId,
      turnId: task.turnId,
    }
  );
}

async function emitSubagentEvent(
  options: ExploreSubagentPortOptions,
  type: SessionEventType,
  request: SubagentRunRequest,
  traceContext: TraceContext,
  payload: Record<string, unknown>,
): Promise<void> {
  const event = createSessionEvent(type, request.sessionId, payload, {
    turnId: request.turnId,
    traceId: traceContext.traceId,
  });
  await options.emitParentEvent(event, traceContext);
}

interface SubagentHookRequestLike {
  agentType: string;
  description: string;
  parentToolCallId?: string;
  prompt?: string;
  sessionId: SessionId;
  trace: TraceContext;
  turnId?: TurnId;
  workingDirectory?: string;
}

/**
 * 在 SubagentSpawned/SubagentStopped 事件发射点同步运行父 runtime 的
 * SubagentStart/SubagentStop hook。hook 执行失败只告警，不阻断子代理生命周期。
 */
async function runSubagentLifecycleHooks(
  options: ExploreSubagentPortOptions,
  eventType: SessionEventType,
  request: SubagentHookRequestLike,
  payload: Record<string, unknown>,
): Promise<void> {
  if (!options.hookRunner) return;
  try {
    const baseInput = {
      agentId: String(payload.agentId ?? ""),
      agentType: request.agentType,
      childSessionId: (payload.childSessionId ?? request.sessionId) as SessionId,
      cwd: request.workingDirectory ?? "",
      description: request.description,
      mode: "build" as const,
      parentToolCallId: request.parentToolCallId,
      sessionId: request.sessionId,
      timestamp: new Date().toISOString(),
      traceId: request.trace.traceId,
      turnId: request.turnId ?? request.trace.turnId,
    };
    if (eventType === SessionEventType.SubagentSpawned) {
      const result = await options.hookRunner.run({
        ...baseInput,
        hookEventName: HookEventName.SubagentStart,
        model: payload.model as string | undefined,
        prompt: String(payload.prompt ?? request.prompt ?? ""),
      });
      // SubagentStart 声明“仅注入上下文”（spec §4.1）：hook 返回的上下文写入父会话消息历史。
      options.injectHookAdditionalContext?.(HookEventName.SubagentStart, result.additionalContexts);
    } else if (eventType === SessionEventType.SubagentStopped) {
      const result = await options.hookRunner.run({
        ...baseInput,
        error: payload.error as string | undefined,
        hookEventName: HookEventName.SubagentStop,
        status: payload.status as "completed" | "failed" | "stopped",
        totalDurationMs: payload.totalDurationMs as number | undefined,
        totalTokens: payload.totalTokens as number | undefined,
        totalToolUseCount: payload.totalToolUseCount as number | undefined,
      });
      // SubagentStop 声明“可阻断 + 注入上下文”（spec §4.1）：hook 返回的上下文写入父会话消息历史。
      options.injectHookAdditionalContext?.(HookEventName.SubagentStop, result.additionalContexts);
    }
  } catch (error) {
    options.logger?.warn("Subagent lifecycle hook failed", {
      ...traceContextToLogContext(request.trace),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "subagent.hook.failed",
      module: "core.subagent",
      subagentEvent: eventType,
    });
  }
}

/** 前台 Spawned 载荷只有一份；启动失败补写与 child 就绪发射必须保持同一身份。 */
function createForegroundSubagentSpawnedPayload(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
): Record<string, unknown> {
  return {
    agentId: lifecycle.agentId,
    taskId: lifecycle.agentId,
    executionId: lifecycle.executionId,
    agentType: request.agentType,
    childSessionId: lifecycle.childSessionId,
    description: request.description,
    prompt: request.prompt,
    parentToolCallId: request.parentToolCallId,
    status: "running",
    allowedTools: [...resolveAllowedTools(lifecycle.profile, options)],
    model: lifecycle.profile.modelSelection
      ? `${lifecycle.profile.modelSelection.providerId}/${lifecycle.profile.modelSelection.modelId}`
      : undefined,
  };
}

/** 前台就绪后失败与启动阶段非取消失败共用交接，避免两条路径逐渐漂移。 */
function createSubagentFailureError(
  error: unknown,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
  totalDurationMs: number,
  runModelEvents: SessionEvent[],
): CoreError {
  const recoveryGuidance = formatSubagentFailureGuidance(
    classifySubagentFailure(error),
    lifecycle.agentId,
  );
  const usage = aggregateModelUsage(runModelEvents);
  const handback = {
    agentId: lifecycle.agentId,
    report: findLatestSubagentStepText(runModelEvents),
    // 交接 schema 要求非负；墙钟回拨时耗时为负，不能让整段交接（含 agentId）被校验丢弃。
    totalDurationMs: Math.max(0, totalDurationMs),
    totalToolUseCount: countSubagentStepToolCalls(runModelEvents),
    ...(usage?.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
  };
  if (isCoreError(error)) {
    // 不能为了塞指引再套一层 CoreError：交接函数刻意挂在原对象上（身份与 stack 不变），
    // 多包一层会让父模型看到 "Turn execution failed" 而不是 provider 根因，续跑判据也会失准。
    return withAgentFailureHandback(error, handback);
  }

  return withAgentFailureHandback(
    createCoreError(CoreErrorType.ToolExecutionFailed, "Explore subagent failed", {
      cause: error instanceof Error ? error : undefined,
      // 这层只描述父 Agent toolcall 的生命周期失败；真实 provider/model
      // 错误在 cause 链里，应作为 UI hover 与父模型 tool result 的主摘要。
      context: withErrorPayloadRole(
        {
          code: AgentErrorCode.CHILD_RUNTIME_FAILED,
          agentId: lifecycle.agentId,
          agentType: request.agentType,
          modelGuidance: recoveryGuidance,
          parentToolCallId: request.parentToolCallId,
        },
        ErrorPayloadRole.Wrapper,
      ),
      recoverable: true,
    }),
    handback,
  );
}

/** 前台 Agent 的终态事件；就绪后的失败与启动阶段补写共用这一份载荷。 */
async function emitForegroundSubagentTerminated(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
  totalDurationMs: number,
  errorMessage: string,
  status: "failed" | "stopped",
): Promise<void> {
  const terminalPayload = {
    agentId: lifecycle.agentId,
    executionId: lifecycle.executionId,
    agentType: request.agentType,
    childSessionId: lifecycle.childSessionId,
    parentToolCallId: request.parentToolCallId,
    status,
    totalDurationMs,
    error: errorMessage,
  };
  await emitSubagentEvent(
    options,
    SessionEventType.SubagentStopped,
    request,
    lifecycle.runTraceContext,
    terminalPayload,
  );
  // SubagentStop 的发射点不在这里重复：启动阶段也走同一个 helper，放外面必漏一处。
  await runSubagentLifecycleHooks(
    options,
    SessionEventType.SubagentStopped,
    request,
    terminalPayload,
  );
}

/** 本次执行已被 stopTask 收口为 killed 时，前台 Agent 工具的统一结果。 */
function createSubagentStoppedByUserError(
  lifecycle: SubagentLifecycle,
  request: SubagentRunRequest,
): CoreError {
  return createCoreError(CoreErrorType.ToolCancelled, "Subagent was stopped by user", {
    context: { agentId: lifecycle.agentId, parentToolCallId: request.parentToolCallId },
    recoverable: true,
  });
}

/**
 * 收尾写结果文件（output.txt、task.output、metadata.json）。失败时只记 warn、返回这个错误，不抛出：调用方照样写
 * 终态事件（后台另发通知），最后再抛出它，与停止路径相同（07-subagent.md 后台流程第 7 步、「sync agent 收尾」）。
 * 修复原因：写文件失败原来直接抛错。后台失败收尾因此不提交终态，任务一直停在 running（parked 时还带 parked），
 * main 收不到通知；前台不写 SubagentStopped，V4 里子代理一直显示运行中，停止也无效。
 */
async function writeAgentArtifactsOrWarn(
  options: ExploreSubagentPortOptions,
  lifecycle: SubagentLifecycle,
  log: { background: boolean; status: "completed" | "failed" },
  write: () => Promise<void>,
): Promise<{ error: unknown } | undefined> {
  try {
    await write();
    return undefined;
  } catch (error) {
    options.logger?.warn("Failed to write subagent artifacts", {
      ...traceContextToLogContext(lifecycle.runTraceContext),
      agentId: lifecycle.agentId,
      background: log.background,
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "subagent.artifacts_failed",
      module: "core.subagent",
      status: log.status,
    });
    return { error };
  }
}

async function writeCompletedAgentArtifacts(
  lifecycle: SubagentLifecycle,
  request: SubagentRunRequest,
  output: AgentCompletedOutput,
): Promise<void> {
  const text = output.content.map((block) => block.text).join("\n\n");
  await writeAgentOutputFiles(lifecycle, text);
  // 子 agent 事件已由 session event store 持久化，不再重复写入 transcript sidecar。
  await writeAgentMetadataFile(lifecycle, request, "completed", {
    completedAt: new Date().toISOString(),
    totalDurationMs: output.totalDurationMs,
    totalTokens: output.totalTokens,
    totalToolUseCount: output.totalToolUseCount,
    usage: output.usage,
  });
}

async function writeFailedAgentArtifacts(
  lifecycle: SubagentLifecycle,
  request: SubagentRunRequest,
  errorMessage: string,
): Promise<void> {
  await writeAgentOutputFiles(lifecycle, errorMessage);
  await writeAgentMetadataFile(lifecycle, request, "failed", {
    completedAt: new Date().toISOString(),
    error: errorMessage,
  });
}

async function writeStoppedAgentArtifacts(task: RuntimeTaskSnapshot): Promise<void> {
  if (!task.outputFile) return;
  const outputDir = dirname(task.outputFile);
  const content = `${BACKGROUND_AGENT_STOPPED_STATE.message}\n`;
  await writeTextFile(task.outputFile, content);
  await writeTextFile(join(outputDir, "task.output"), content);
  const metadataFile = join(outputDir, "metadata.json");
  await writeMetadataInOrder(metadataFile, () =>
    writeTextFile(
      metadataFile,
      `${JSON.stringify(
        {
          agentId: task.agentId,
          childSessionId: task.childSessionId,
          completedAt: new Date().toISOString(),
          description: task.description,
          outputFile: task.outputFile,
          parentSessionId: task.parentSessionId,
          parentToolUseId: task.parentToolCallId,
          profileId: task.agentType,
          prompt: task.prompt,
          status: BACKGROUND_AGENT_STOPPED_STATE.subagentEventStatus,
          taskOutputFile: join(outputDir, "task.output"),
          updatedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
    ),
  );
}

async function writeAgentOutputFiles(
  lifecycle: Pick<SubagentLifecycle, "outputFile" | "taskOutputFile">,
  content: string,
): Promise<void> {
  await writeTextFile(lifecycle.outputFile, content);
  await writeTextFile(lifecycle.taskOutputFile, content);
}

function resolveAgentOutputRootDir(outputRootDir: string | undefined): string {
  return outputRootDir ?? join(tmpdir(), "zcode-agents");
}

export type SubagentRunMetadataStatus = "running" | "parked" | "completed" | "failed" | "stopped";
const SUBAGENT_RUN_METADATA_STATUSES = new Set<string>([
  "running",
  "parked",
  "completed",
  "failed",
  "stopped",
]);

export interface SubagentRunMetadata {
  status: SubagentRunMetadataStatus;
  /** 最近一次 SendMessage 恢复的时间（毫秒）；同一个 agentId 之前那次运行的通知早于它。 */
  resumedAt?: number;
  /** 终态写下的时间（毫秒）。 */
  completedAt?: number;
  /** 以下字段供冷恢复后的 SendMessage 重建 task 快照；旧文件或格式不对时缺省。 */
  childSessionId?: SessionId;
  description?: string;
  parentSessionId?: string;
  profileId?: string;
}

/** Agent 工具结算时一起写进 part.metadata 的结构化事实（后台启动另有 background）。 */
export type StructuredSubagentFacts = Record<string, unknown> & {
  agentId: string;
  childSessionId: string;
  outputFile: string;
};

/**
 * Agent part 是否带 Agent 工具结算写下的结构化事实：agentId、childSessionId、outputFile 三项都在才是新 part，
 * 只读这些字段；否则是升级前写下的旧 part，按原来的逻辑读启动回执文本。子会话目录查询（bootstrap）与恢复时的
 * 崩溃对账共用这一个判据，同一个 part 在界面投影与给模型的提醒里不会一边按新、一边按旧。
 */
export function hasStructuredSubagentFacts(
  partMetadata: unknown,
): partMetadata is StructuredSubagentFacts {
  if (!partMetadata || typeof partMetadata !== "object") return false;
  const metadata = partMetadata as Record<string, unknown>;
  return (
    typeof metadata.agentId === "string" &&
    typeof metadata.childSessionId === "string" &&
    typeof metadata.outputFile === "string"
  );
}

/**
 * 读 Agent 输出目录里 metadata.json 记下的最近一次执行状态。它是唯一跨进程保留的终态：启动和
 * SendMessage 恢复时写 running，完成、失败、停止（含 runtime 正常关闭时的统一停止）时改写；
 * 进程意外退出时停在 running。SubagentStopped 等事件只在进程内存的 event store 里，新进程读不到。
 * 新 part（Agent part 上记有结构化 outputFile）的读取入口：恢复期间的对账（core）、子代理投影（bootstrap 的
 * sessions 查询、TUI 观察）与冷恢复后的 SendMessage 共用它。路径只用 part 上记下的输出文件（metadata.json 在
 * 同一目录），不按当前存储配置推算：用户之后改了存储配置也能找到。没有结构化字段的旧 part 用
 * readLegacySubagentRunMetadata。
 * 读不到、格式不对或不属于这个 Agent 时返回 undefined，由调用方按其它事实判断。
 */
export async function readSubagentRunMetadata(input: {
  agentId: string;
  outputFile: string;
}): Promise<SubagentRunMetadata | undefined> {
  return readMetadataIn(dirname(input.outputFile), input.agentId);
}

/**
 * 没有结构化字段的旧 Agent part（升级前写下）用的读取入口，逻辑与引入结构化字段之前一模一样：
 * 启动回执里的 output_file 优先，读不到时再按 runner 的目录布局 `<outputRootDir>/<父会话>/<agentId>` 找。
 * 修复原因（2026-11-11，!3624 评审 CR-01）：只按结构化 outputFile 读时，升级前的后台 Agent 读不到
 * metadata.json，冷查询里被正常停止的旧 Agent 不再显示为 cancelled。新 part 不走这里。
 */
export async function readLegacySubagentRunMetadata(input: {
  agentId: string;
  outputFile?: string;
  outputRootDir?: string;
  parentSessionId: string;
}): Promise<SubagentRunMetadata | undefined> {
  const conventionalDir = join(
    resolveAgentOutputRootDir(input.outputRootDir),
    input.parentSessionId,
    input.agentId,
  );
  const outputDirs = input.outputFile
    ? [dirname(input.outputFile), conventionalDir]
    : [conventionalDir];
  for (const outputDir of new Set(outputDirs)) {
    const metadata = await readMetadataIn(outputDir, input.agentId);
    if (metadata) return metadata;
  }
  return undefined;
}

async function readMetadataIn(
  outputDir: string,
  agentId: string,
): Promise<SubagentRunMetadata | undefined> {
  try {
    const metadata = JSON.parse(await readFile(join(outputDir, "metadata.json"), "utf8")) as Record<
      string,
      unknown
    >;
    if (metadata.agentId !== agentId || typeof metadata.status !== "string") {
      return undefined;
    }
    if (!SUBAGENT_RUN_METADATA_STATUSES.has(metadata.status)) return undefined;
    const resumedAt = isoTimeMs(metadata.resumedAt);
    const completedAt = isoTimeMs(metadata.completedAt);
    const childSessionId = nonEmptyString(metadata.childSessionId);
    const description = nonEmptyString(metadata.description);
    const parentSessionId = nonEmptyString(metadata.parentSessionId);
    const profileId = nonEmptyString(metadata.profileId);
    return {
      status: metadata.status as SubagentRunMetadataStatus,
      ...(resumedAt !== undefined ? { resumedAt } : {}),
      ...(completedAt !== undefined ? { completedAt } : {}),
      ...(childSessionId ? { childSessionId: childSessionId as SessionId } : {}),
      ...(description ? { description } : {}),
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(profileId ? { profileId } : {}),
    };
  } catch {
    return undefined;
  }
}

function subagentLifecycleEventAgentId(event: SessionEvent): string | undefined {
  if (
    event.type !== SessionEventType.SubagentSpawned &&
    event.type !== SessionEventType.SubagentStopped
  ) {
    return undefined;
  }
  const payload = event.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  return nonEmptyString((payload as Record<string, unknown>).agentId);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isoTimeMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : time;
}

async function writeAgentMetadataFile(
  lifecycle: SubagentLifecycle,
  request: SubagentRunRequest,
  status: "running" | "completed" | "failed" | "stopped",
  extra: Record<string, unknown> = {},
): Promise<void> {
  await writeMetadataInOrder(lifecycle.metadataFile, () =>
    writeTextFile(
      lifecycle.metadataFile,
      `${JSON.stringify(
        {
          agentId: lifecycle.agentId,
          childSessionId: lifecycle.childSessionId,
          createdAt: new Date(lifecycle.startedAt).toISOString(),
          cwd: request.workingDirectory,
          description: request.description,
          metadataFile: lifecycle.metadataFile,
          outputFile: lifecycle.outputFile,
          parentSessionId: request.sessionId,
          parentToolUseId: request.parentToolCallId,
          profileId: request.agentType,
          profileSnapshot: lifecycle.profile,
          prompt: request.prompt,
          status,
          taskOutputFile: lifecycle.taskOutputFile,
          updatedAt: new Date().toISOString(),
          workspaceRoot: request.workspaceRoot,
          ...extra,
        },
        null,
        2,
      )}\n`,
    ),
  );
}

/**
 * 只改 metadata.json 的 status（parked / running），其余字段（含 SendMessage 恢复时记下的 resumedAt）保持不变。
 * 已写下终态时不改。
 */
function rewriteAgentMetadataStatus(
  lifecycle: SubagentLifecycle,
  status: "running" | "parked",
): Promise<void> {
  return writeMetadataInOrder(lifecycle.metadataFile, async () => {
    const current: unknown = JSON.parse(await readFile(lifecycle.metadataFile, "utf8"));
    if (!isRecord(current) || (current.status !== "running" && current.status !== "parked")) return;
    await writeTextFile(
      lifecycle.metadataFile,
      `${JSON.stringify({ ...current, status, updatedAt: new Date().toISOString() }, null, 2)}\n`,
    );
  });
}

// metadata.json 的写入按调用顺序执行。parked / running 的改写由回调发起、不被等待，不能晚于之后的终态写入落盘。
const metadataWrites = new Map<string, Promise<void>>();

function writeMetadataInOrder(path: string, write: () => Promise<void>): Promise<void> {
  const next = (metadataWrites.get(path) ?? Promise.resolve()).then(write, write);
  metadataWrites.set(path, next);
  const forget = (): void => {
    if (metadataWrites.get(path) === next) metadataWrites.delete(path);
  };
  next.then(forget, forget);
  return next;
}

function aggregateModelUsage(events: SessionEvent[]): ModelUsage | undefined {
  let usage: ModelUsage | undefined;

  for (const event of events) {
    if (!isModelUsageEvent(event)) continue;
    const payload = event.payload;
    if (!isRecord(payload) || !isRecord(payload.usage)) {
      continue;
    }

    const modelUsage = payload.usage as ModelUsage;
    if (!hasModelUsage(modelUsage)) continue;
    usage ??= {};
    addUsage(usage, modelUsage);
  }

  return usage;
}

// 与主 turn 共用失败事件的用量事实，不增加独立汇总状态：完成的 step 与已计费的失败请求都算。
function isModelUsageEvent(event: SessionEvent): boolean {
  return (
    event.type === SessionEventType.ModelComplete ||
    (event.type === SessionEventType.ModelNetworkStatus &&
      isRecord(event.payload) &&
      event.payload.type === "model_request_failed")
  );
}

/**
 * 收集本次运行的模型用量事件，供失败交接与后台失败通知取部分报告和用量。
 * event sink 也转发其他 session 的事件，只收本 child session 的；不缓存流式增量，
 * 数组只持有事件引用，事件本身仍由 event store 持有。
 */
function collectRunModelEvents(
  lifecycle: SubagentLifecycle,
  events: SessionEvent[],
): (event: SessionEvent) => void {
  return (event) => {
    if (event.sessionId === lifecycle.childSessionId && isModelUsageEvent(event)) {
      events.push(event);
    }
  };
}

function resolveSubagentToolUseCount(events: SessionEvent[]): number {
  let turnCompleteToolCallCount = 0;
  let sawTurnCompleteToolCallCount = false;

  for (const event of events) {
    if (event.type !== SessionEventType.TurnComplete || !isRecord(event.payload)) {
      continue;
    }
    const toolCallCount = event.payload.toolCallCount;
    if (typeof toolCallCount !== "number" || !Number.isFinite(toolCallCount)) {
      continue;
    }
    sawTurnCompleteToolCallCount = true;
    turnCompleteToolCallCount += toolCallCount;
  }

  if (sawTurnCompleteToolCallCount) {
    return turnCompleteToolCallCount;
  }

  // ToolCallResult/ToolCallError 会直接 append 到 event store，
  // 不一定回填进 child TurnResult.events；child TurnComplete 里的 toolCallCount
  // 才是运行时 loopState 累计出的权威子 agent 工具调用数。
  return events.filter(
    (event) =>
      event.type === SessionEventType.ToolCallResult ||
      event.type === SessionEventType.ToolCallError,
  ).length;
}

// 修复原因（ZCT-2119028473032097792）：TurnResult.response 只是最后一个模型 step 的正文。子代理常把报告
// 写在带工具调用的那一步，最后一步只回空正文，父会话因此收到空报告，只能再唤醒补发。最后一步为空时，
// 倒序取本次运行最近一个非空的 ModelComplete 正文；只取正文，不取 reasoning。
// 只认子代理主循环的 step：轮中压缩等 sidecar 请求也往本轮 events 写 ModelComplete，
// 不按 querySource 过滤时会先碰到压缩摘要，把整段会话摘要当成报告交给父会话。
function resolveSubagentReport(
  childResult: Pick<ExploreSubagentRuntimeResult, "events" | "response">,
): string {
  if (childResult.response.trim().length > 0) {
    return childResult.response;
  }
  return findLatestSubagentStepText(childResult.events) ?? childResult.response;
}

/** 倒序取本次运行最近一段非空的子代理 step 正文；同步报告与同步失败的部分报告共用这条规则。 */
function findLatestSubagentStepText(events: readonly SessionEvent[]): string | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (!event || !isSubagentModelStep(event)) continue;
    const content = event.payload.content;
    if (typeof content === "string" && content.trim().length > 0) {
      return content;
    }
  }
  return undefined;
}

// 失败的 turn 没有 TurnComplete.toolCallCount，按本次运行各 step 请求的工具调用数相加。
function countSubagentStepToolCalls(events: readonly SessionEvent[]): number {
  let count = 0;
  for (const event of events) {
    if (!isSubagentModelStep(event)) continue;
    const toolCallCount = event.payload.toolCallCount;
    if (typeof toolCallCount === "number" && Number.isFinite(toolCallCount)) {
      count += toolCallCount;
    }
  }
  return count;
}

function isSubagentModelStep(
  event: SessionEvent,
): event is SessionEvent & { payload: Record<string, unknown> } {
  return (
    event.type === SessionEventType.ModelComplete &&
    isRecord(event.payload) &&
    event.payload.querySource === SUBAGENT_QUERY_SOURCE
  );
}

function addUsage(target: ModelUsage, next: ModelUsage): void {
  addOptionalUsageNumber(target, "inputTokens", next.inputTokens);
  addOptionalUsageNumber(target, "outputTokens", next.outputTokens);
  addOptionalUsageNumber(target, "totalTokens", resolveTotalTokens(next));
  addOptionalUsageNumber(target, "cacheReadTokens", next.cacheReadTokens);
  addOptionalUsageNumber(target, "cacheWriteTokens", next.cacheWriteTokens);
  addOptionalUsageNumber(target, "reasoningTokens", next.reasoningTokens);
  const webSearchRequests = next.serverToolUse?.webSearchRequests ?? 0;
  const webFetchRequests = next.serverToolUse?.webFetchRequests ?? 0;
  if (webSearchRequests > 0 || webFetchRequests > 0) {
    target.serverToolUse ??= {};
    target.serverToolUse.webSearchRequests =
      (target.serverToolUse.webSearchRequests ?? 0) + webSearchRequests;
    target.serverToolUse.webFetchRequests =
      (target.serverToolUse.webFetchRequests ?? 0) + webFetchRequests;
  }
}

function addOptionalUsageNumber(
  target: ModelUsage,
  key: keyof Pick<
    ModelUsage,
    | "inputTokens"
    | "outputTokens"
    | "totalTokens"
    | "cacheReadTokens"
    | "cacheWriteTokens"
    | "reasoningTokens"
  >,
  value: number | undefined,
): void {
  if (value === undefined) return;
  target[key] = (target[key] ?? 0) + value;
}

function resolveTotalTokens(usage: ModelUsage): number | undefined {
  if (usage.totalTokens !== undefined) return usage.totalTokens;
  if (
    usage.inputTokens === undefined &&
    usage.outputTokens === undefined &&
    usage.cacheReadTokens === undefined &&
    usage.cacheWriteTokens === undefined
  ) {
    return undefined;
  }
  return getModelUsageTotalTokens(usage);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveAllowedTools(
  profile: AgentProfile,
  options: ExploreSubagentPortOptions,
): readonly string[] {
  const profileTools = isBuiltInExploreAgentProfile(profile)
    ? (options.getAllowedTools?.(profile) ?? EXPLORE_AGENT_ALLOWED_TOOLS)
    : profile.tools;
  const baseTools = [...(profileTools ?? [])];
  const disallowed = new Set(profile.disallowedTools ?? []);
  if (profile.skills && profile.skills.length > 0 && !disallowed.has("Skill")) {
    baseTools.push("Skill");
  }
  return filterSubagentChildToolNames(baseTools, profile.disallowedTools);
}

async function writeTextFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
}
