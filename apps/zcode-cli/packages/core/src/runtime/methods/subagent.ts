/* eslint-disable max-lines -- subagent runtime wiring 集中衔接 child runtime、tool pool、权限、MCP 与 activity watchdog，拆分需单独迁移。 */
import {
  RESPOND_TO_COORDINATOR_TOOL_NAME,
  SESSION_ENTRY_MODEL_SELECTION,
  SessionEventType,
  SkillNotFoundError,
  parseModelSelectionValue,
} from "@zcode/contracts";
import type {
  CollaborationMode,
  SessionEvent,
  SubagentRunOptions,
  WorkspaceId,
} from "@zcode/contracts";
import { inheritPermissionMode, restrictPermissionMode } from "@zcode/contracts";
import {
  defaultScheduler,
  buildExploreAllowedTools,
  buildExploreAgentPrompt,
  createExploreSubagentPort,
  createCoreError,
  CoreErrorType,
} from "../deps.js";
import type { ExploreSubagentPortOptions } from "../../subagent/runner.js";
import type {
  ExploreSubagentRuntimeRequest,
  McpConnectionSnapshot,
  Model,
  ModelSelection,
  SkillContent,
  SkillLoadOutcome,
  SkillOperationOptions,
  SkillPort,
  SubagentPort,
} from "../deps.js";
import { resolveExecutionState } from "@zcode/shared";
import type { AgentRuntimeInternal } from "../internal.js";
import type { AgentRuntime } from "../agent-runtime.js";
import { cloneModelSelection } from "../model-selection.js";
import { resolveSubagentSelection } from "../helpers/subagent-selection.js";
import type { AgentRuntimeDeps } from "../types.js";
import { toMcpToolName } from "../../mcp/index.js";
import { createSubagentMessageSink } from "../../subagent/message-steering.js";
import {
  childRunResult,
  errorFromTurnErrorEvent,
  isChildRunResultEvent,
  waitForChildRunEnd,
  type ChildRunEnd,
} from "../../subagent/child-run-end.js";
import { runningBackgroundRuntimeTasks } from "../../runtime-task/registry.js";
import { latestAnnouncedEnvironment } from "./context-refresh.js";
import {
  extractRequiredMcpServerNames,
  matchesRequiredMcpServer,
  resolveReferencedMcpServerNames,
} from "../../subagent/mcp-config.js";
import { mirrorSubagentToolEvent } from "../../subagent/tool-event-mirror.js";
import { isBuiltInExploreAgentProfile } from "../../subagent/profile.js";
import {
  buildSubagentChildDisallowRules,
  filterSubagentChildToolNames,
} from "../../subagent/tool-policy.js";
import { isSubagentDispatchToolName } from "../../tool/compat.js";
import { resolveEmbeddedSearchBranchCapability } from "../../embedded-search/capability.js";
import { getSessionShellEnvironment } from "./session-shell-environment.js";
import { readPersistedSubagentTask } from "./subagent-lifecycle-persistence.js";
import { deriveChildClientPorts } from "../helpers/child-client-ports.js";
import {
  buildSubagentLaunchSpecEntry,
  persistSubagentLaunchSpec,
} from "../../subagent/launch-spec.js";
import { createCoordinatorResponsePort } from "../../subagent/coordinator-response.js";
import { isStaleBranchRuntimeTaskEvent } from "./runtime-command-generation.js";
import { loadPersistentAgentMemory } from "../../subagent/persistent-memory.js";
import {
  createOfficialCuaPolicy,
  SUBAGENT_COMPUTER_USE_UNAVAILABLE_CODE,
  SUBAGENT_COMPUTER_USE_UNAVAILABLE_MESSAGE,
  type OfficialCuaPolicy,
} from "../../subagent/computer-use-policy.js";
import { computeOfficialCuaServerNames } from "./mcp.js";
import { persistRuntimeModelSelection, sameModelSelection } from "./turn-model.js";
import { getOffPeakExecution, markTemporaryRuntimeSelection } from "../off-peak/runtime.js";
import { getOffPeakModelBinding } from "../off-peak/model-binding.js";
import { noteSubagentActivity } from "../../subagent/background-stall.js";

export function createDefaultSubagentPort(
  this: AgentRuntimeInternal,
  deps: AgentRuntimeDeps,
): SubagentPort | undefined {
  if (this.config.subagents?.enabled === false) {
    return undefined;
  }

  // 已完成的 child 仍可能拥有后台 Bash、title/MCP 等工作；父 session 关闭时仍需找到它。
  const ownedRuntimes = new Set<AgentRuntime>();
  const options: ExploreSubagentPortOptions = {
    closeOwnedRuntimes: async () => {
      const results = await Promise.allSettled(
        [...ownedRuntimes].map(async (runtime) => {
          await runtime.close();
          ownedRuntimes.delete(runtime);
        }),
      );
      const errors = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (errors.length) throw new AggregateError(errors, "Subagent runtimes cleanup failed");
      ownedRuntimes.clear();
    },
    logger: this.logger,
    hookRunner: this.hookRunner,
    // P3：子代理生命周期 hook 的 additionalContext 由父 runtime 注入消息历史。
    injectHookAdditionalContext: (eventName, additionalContexts) => {
      this.injectHookAdditionalContextIntoMessageHistory(eventName, additionalContexts);
    },
    inactivityTimeoutMs: this.config.subagents?.inactivityTimeoutMs,
    autoBackgroundMs: this.config.subagents?.autoBackgroundMs,
    maxConcurrentSubagents: this.config.subagents?.maxConcurrent,
    outputRootDir: this.config.subagents?.outputRootDir,
    // 迟绑定：设置页热重载只改 runtime config，端口每次派发现算（spec D3）。
    // 覆盖内置模型覆盖、插件模型覆盖与用户 agent 启用状态——三者由同一份磁盘状态解析。
    getProfiles: () => this.config.subagents?.profiles ?? [],
    getBuiltInModelSelectionOverrides: () =>
      this.config.subagents?.builtInModelSelectionOverrides ?? {},
    // 上游冷恢复的判定依据：子会话最后更新时间与 transcript 输出文件。
    readChildSessionUpdatedAt: async (childSessionId) =>
      (await this.sessionStore?.getSession(childSessionId))?.time.updated,
    findTranscriptAgentOutputFile: (agentId) => this.transcriptAgentOutputFiles.get(agentId),
    getAgentDefinitions: this.getAgentDefinitions,
    builtInModelSelectionOverrides: this.config.subagents?.builtInModelSelectionOverrides,
    builtInModelInheritParent: this.config.subagents?.builtInModelInheritParent,
    runtimeTaskRegistry: this.runtimeTaskRegistry,
    // spec D9：registry 未命中不等于 agent 不存在——按 lifecycle entry 重建终态快照，
    // 让 `agent_*` 在进程重启 / 会话重新接管后仍可寻址，走同一条续跑路径。
    // 输出根一并带上，`TaskOutput` 才读得到上一命的产物（entry 不存路径，公式确定）。
    findPersistedSubagentTask: (agentId) =>
      readPersistedSubagentTask(this.sessionStore, this.sessionId, agentId, {
        logger: this.logger,
        outputRootDir: this.config.subagents?.outputRootDir,
      }),
    emitParentEvent: async (event, traceContext) => {
      if (isStaleBranchRuntimeTaskEvent(this, event)) return;
      await this.appendEvent(event, traceContext);
    },
    enqueueParentTaskNotification: (notification) => {
      this.enqueueBackgroundTaskNotification({
        originMeta: notification.originMeta,
        taskId: notification.taskId,
        announcedTaskStatus: notification.announcedTaskStatus,
        text: notification.text,
        traceContext: notification.traceContext,
      });
      return undefined;
    },
    getAllowedTools: () => {
      return buildExploreAllowedTools({
        embeddedSearchEnabled: resolveSubagentEmbeddedSearchEnabled(),
      });
    },
    runExploreAgent: async (request, options) => {
      const offPeak = getOffPeakExecution(this);
      const childBinding = offPeak?.createChildBinding();
      if (offPeak && !offPeak.lifecycle.terminal) {
        const selection = offPeak.lifecycle.ownedByUser
          ? this.getSessionModelSelection()
          : offPeak.selection;
        if (selection)
          options = {
            ...options,
            modelOverride: {
              selection,
              requestDependencies: childBinding?.requestDependencies,
              background: "allow",
            },
          };
      }
      // child runtime 的关闭：在下面的 finally 里开始，不等它完成就返回执行结果。
      let cleanup: Promise<void> | undefined;
      try {
        request.reportActivity?.();
        const builtInExplore = isBuiltInExploreAgentProfile(request.profile);
        const agentsMdInstructions =
          request.profile.injectAgentsMd !== false
            ? this.contextSourceSnapshot?.userInstructions
            : undefined;
        // 会话级覆盖（spec `session-subagent-model-overrides.md`）：命中时替换环境级 profile，
        // 从而落在「调用级之后、环境 profile 之前」；null 表示本会话显式继承父模型。
        const sessionOverride = this.getSubagentModelSelectionOverride(request.profile.name);
        const effectiveProfileSelection =
          sessionOverride === undefined ? request.profile.modelSelection : sessionOverride;
        const { selection: profileChildSelection, hasConcreteModel } = resolveSubagentSelection({
          // 合并 M-1：fork 的 effectiveProfileSelection（含会话级 sessionOverride，null=显式继承）
          // 与上游的 parentSelection/applyDefaultModelRule 并集，参数各加、不互相覆盖。
          profileSelection: effectiveProfileSelection ?? undefined,
          // 默认规则看父会话「实际在用」的模型，与下面继承路径取的 options.model 同源。
          parentSelection: options?.model
            ? modelSelectionFromActiveModel(options.model)
            : this.getSessionModelSelection(),
          overrideSelection: options?.modelOverride?.selection,
          // 调用级 `Agent.model`：只在本次 spawn 有效，已在 resolveInput 解析成规范形。
          callSelection: options?.callModelSelection,
          // 调用级「显式继承」（`Agent.model = null`）：跳过 profile，落到父会话模型。
          ...(options?.callModelInherit ? { callInherit: true as const } : {}),
          // 只有内置 profile 且没选「跟随主模型」才套用默认规则；自定义/插件 profile 不受影响。
          // 合并 D5：会话级显式继承（sessionOverride===null）也不得套 Flash。
          applyDefaultModelRule:
            sessionOverride === undefined &&
            request.profile.source === "built-in" &&
            request.profile.inheritParentModel !== true,
          resolveSelection: deps.resolveEffectiveModelSelection,
        });
        const modelOverride = options?.modelOverride;
        const inheritedModel = !modelOverride && !hasConcreteModel ? options?.model : undefined;
        // Core Server override / 调用级选型 优先于持久化 profile 与父模型继承，但仍只是标准 Selection。
        const childSelection = inheritedModel
          ? modelSelectionFromActiveModel(inheritedModel)
          : profileChildSelection;
        const embeddedSearchEnabled = resolveSubagentEmbeddedSearchEnabled();
        const baseChildEnvInfo = this.contextSourceSnapshot?.envInfo ??
          this.config.envInfo ?? {
            cwd: request.workingDirectory,
            platform: "unknown",
            shell: "unknown",
            osVersion: "unknown",
            nodeVersion: "unknown",
          };
        const shellEnvironment = getSessionShellEnvironment(this);
        const bashShellSelection = shellEnvironment?.selection;
        const childEnvInfo = {
          ...baseChildEnvInfo,
          ...(shellEnvironment ? { shell: shellEnvironment.promptShell } : {}),
        };
        const baseAgentPrompt =
          builtInExplore && request.systemPrompt?.trim() === ""
            ? buildExploreAgentPrompt({ embeddedSearchEnabled })
            : request.systemPrompt?.trim();
        const persistentMemory = await loadPersistentAgentMemory({
          fileSystemPort: deps.fileSystemPort,
          logger: this.logger,
          memory: this.config.memory,
          profile: request.profile,
          traceContext: request.traceContext,
          workspaceRoot: request.workspaceRoot,
        });
        // 空 agent prompt 不是一个语义段；先硬拼 `\n\n` 会把缺失段的边界
        // 泄漏到 persistent Memory 开头。这里只组合非空正文，block 左边界由 builder 统一添加。
        const agentPrompt = [baseAgentPrompt, persistentMemory?.prompt]
          .filter((part): part is string => typeof part === "string" && part.length > 0)
          .join("\n\n");
        const announcedEnvironment = latestAnnouncedEnvironment(
          this.messageHistory.borrowReadOnlyRuntimeEntries(),
        );
        const childRuntimeEnvInfo = {
          ...childEnvInfo,
          // 父会话切目录后，起始快照的仓库属性已过期；只继承同一 cwd 的最近已接受环境。
          // 附加目录属于父运行配置，child 不继承，不能随快照混入 envInfo。
          ...(announcedEnvironment?.cwd === request.workingDirectory
            ? {
                platform: announcedEnvironment.platform,
                shell: announcedEnvironment.shell,
                osVersion: announcedEnvironment.osVersion,
                isGitRepository: announcedEnvironment.isGitRepository,
              }
            : {}),
          cwd: request.workingDirectory,
        };
        const mcpConfiguration = this.mcpSession?.read().configuration;
        const officialCuaServerNames = computeOfficialCuaServerNames(
          mcpConfiguration?.servers ?? {},
          new Set(mcpConfiguration?.trustedOfficialCuaServerNames ?? []),
        );
        const preflightCuaPolicy = createOfficialCuaPolicy(
          officialCuaServerNames,
          [],
          this.config.pluginReferenceCatalog,
        );
        await validateSubagentComputerUseConfiguration(request, preflightCuaPolicy, this.skillPort);
        const childMcpAccess = await resolveSubagentMcpAccess.call(
          this,
          request,
          officialCuaServerNames,
        );
        const childToolAllowlist = resolveSubagentToolAllowlist.call(
          this,
          request,
          childMcpAccess.snapshot?.tools.map((descriptor) => toMcpToolName(descriptor)) ?? [],
        );
        validateSubagentMcpRequirements(request, childToolAllowlist, childMcpAccess);
        const childMode = resolveSubagentPermissionMode(
          this.getPlanEnabled() ? "plan" : this.config.mode,
          request.permissionMode,
          request.profile.permissionModeRestrictOnly === true,
        );
        // 旧 plan 枚举不包含基础权限；拆分后继承父会话的基础模式。新建与恢复子会话共用这一份状态。
        const childExecutionState = resolveExecutionState({
          mode: childMode === "plan" ? this.config.mode : childMode,
          planEnabled: childMode === "plan",
        });
        const childCuaPolicy = createOfficialCuaPolicy(
          officialCuaServerNames,
          childMcpAccess.parentSnapshot?.tools ?? childMcpAccess.snapshot?.tools ?? [],
          this.config.pluginReferenceCatalog,
        );
        await validateSubagentComputerUseConfiguration(request, childCuaPolicy, this.skillPort);
        const childSkillPort = resolveSubagentSkillPort(
          this.skillPort,
          request.profile.skills,
          childCuaPolicy,
        );
        const baseChildModelFactory = modelOverride
          ? createSubagentOverrideModelFactory(modelOverride, this.modelFactory)
          : inheritedModel
            ? createInheritedSubagentModelFactory(childSelection, inheritedModel, this.modelFactory)
            : this.modelFactory;
        if (!baseChildModelFactory) {
          throw createCoreError(
            CoreErrorType.ConfigurationError,
            `Subagent model factory cannot resolve ${childSelection.providerId}/${childSelection.modelId}`,
            { recoverable: true },
          );
        }
        const childModel = baseChildModelFactory({ selection: childSelection });
        const childModelFactory: NonNullable<AgentRuntimeDeps["modelFactory"]> = (target) =>
          target.selection.providerId === childSelection.providerId &&
          target.selection.modelId === childSelection.modelId &&
          target.selection.options?.reasoningLevel === childSelection.options?.reasoningLevel
            ? childModel
            : baseChildModelFactory(target);
        const parentToolCallId = traceStringAttribute(request.traceContext, "parentToolCallId");
        // 对外交互端口（permission broker + provider runtime headers）：与 dwf actor、legacy
        // workflow child 共用同一条派生，路由身份统一落到本 runtime 的会话。
        const childClientPorts = deriveChildClientPorts(
          {
            permissionBroker: this.permissionBroker,
            ...(this.providerRuntimeHeadersPort === undefined
              ? {}
              : { providerRuntimeHeadersPort: this.providerRuntimeHeadersPort }),
          },
          {
            agentId: request.agentId,
            agentType: request.agentType,
            childSessionId: request.sessionId,
            description: request.description,
            parentSessionId: this.sessionId,
            parentToolCallId,
            ...(request.traceContext.turnId === undefined
              ? {}
              : { parentTurnId: request.traceContext.turnId }),
          },
        );
        // Browser Use：子代理与当前对话共用 tab（tabOwner: "parent"），用户能在面板里看到它开的 tab，
        // 它也能看到对话里已有的 tab；workspace / clientMode 经 forChildSession 登记回父会话解析。
        // 子代理结束只撤销登记，不关 tab。端口没有 forChildSession（CLI headless）时退回子会话自己的 scope。
        const childBrowserControlPort =
          this.browserControlPort?.forChildSession?.({
            childSessionId: request.sessionId,
            parentSessionId: this.sessionId,
            tabOwner: "parent",
          }) ?? this.browserControlPort;
        const mirroredToolNameByChildToolCallId = new Map<string, string>();
        // 创建时读一次 runner 的实时状态：前台启动的子代理之后转后台，仍按前台处理（后台 Bash 文案、运行结束）。
        // 前提：前台转后台的入口（立即发送的认领、自动转后台计时器）都在 child session 就绪后才打开，
        // 晚于这里，所以前台启动时读到的一定是 false。以后若允许启动阶段转后台
        // （例如 runner 的 backgroundTask() 接入 UI），要改为由 runner 传入启动时的静态值。
        const startedInForeground = request.background !== true;
        // 后台启动的子代理一次运行可能有多轮，结果与失败从 child 事件取（07-subagent.md「子代理自己的后台工作」）。
        const runEvents: SessionEvent[] = [];
        let turnError: Error | undefined;
        let sessionReadyNotified = false;
        const notifySessionReady = async () => {
          if (sessionReadyNotified) return;
          await request.onSessionReady?.();
          sessionReadyNotified = true;
        };
        const childSessionHost = deps.subagentChildHost;
        if (!childSessionHost) {
          // Agent 工具与移交端口由同一个 `subagents.enabled` 门控，走到这里却没有端口，
          // 说明装配漏了。宁可派发失败，也不能退化成「跑一个没有 record 的子会话」——
          // 那正是本轮要根治的形态。
          throw createCoreError(
            CoreErrorType.ConfigurationError,
            "Subagent dispatch requires the child session construction host.",
            { recoverable: false },
          );
        }
        this.logger?.debug("Starting subagent child session", {
          parentSessionId: this.sessionId,
          childSessionId: request.sessionId,
          agentType: request.agentType,
        });
        // 子会话由**会话构造入口**以受限模式创建并登记进 context.sessions：这里只交出
        // 「父语境快照 + 只能由父 runtime 造出来的端口」，构造、登记、恢复都发生在那一侧唯一一次。
        // 端口与配置的逐项归属见 spec `subagent-session-as-first-class.md` 的 S1b。
        const childRuntime = await childSessionHost.createChildSession({
          parentSessionId: this.sessionId,
          childSessionId: request.sessionId,
          agentType: request.agentType,
          description: request.description,
          background: request.background,
          resume: request.resumeFromStore === true,
          runtimeConfig: {
            // 旧 plan 枚举不包含基础权限；拆分后继承完整执行状态（mode + planEnabled），
            // 避免被构造器回退成 build。新建与恢复共用这一份状态。
            ...childExecutionState,
            // 模型选择的影响不只在最终 request.model：MCS、内建搜索与 token/media 预算会在
            // child runtime 内按 default model 预先塑形。同步 child 因此必须把整套执行
            // 配置都指向父 turn 快照；runner 禁止它转后台，provider registry 则由父 turn
            // finally 清理，快照不会成为可恢复的 session 配置。
            modelSelection: cloneModelSelection(childSelection),
            modelContextBudgetStrategy: this.config.modelContextBudgetStrategy,
            // 修复原因：token 预算提醒是 runtime 级开关（loop/meta-user-context.md），由
            // `config.totalTokensReminder` 驱动 system 末尾的固定预算行与 turn-loop 的提醒。
            // 子会话不继承时，父子预算口径分叉：子代理既看不到预算行、也不会被提醒压缩。
            totalTokensReminder: this.config.totalTokensReminder,
            workingDirectory: request.workingDirectory,
            // Bash cd 只改变执行 cwd；若丢失绑定身份，child 会落到另一个 workspace，重启后无法打开。
            workspacePath: this.config.workspacePath ?? request.workspaceRoot,
            workspaceIdentity:
              this.config.workspaceIdentity ??
              (this.config.memory?.workspaceIdentity?.trim() as WorkspaceId | undefined),
            workspaceKey: this.config.workspaceKey,
            // 执行模型只由 child Active Model 投影进 Context；envInfo 不保存第二份模型事实。
            envInfo: childRuntimeEnvInfo,
            // Explore 子运行时之前没有继承主会话的流式配置，Protocol 桌面端虽已默认
            // 开启 modelStreaming，子请求仍会退回 generateText。部分 OpenAI-compatible 端点在
            // 非流式请求里也返回 SSE `data:` 帧，generateText 会按普通 JSON 解析并报
            // Invalid JSON response；继承父配置可让子 agent 与主链路走同一 streamText 语义。
            modelStreaming: this.config.modelStreaming,
            bashTimeoutPolicy: this.config.bashTimeoutPolicy,
            midConversationSystem: this.config.midConversationSystem,
            toolSearch: this.config.toolSearch,
            bashShellSelection,
            // child 只复用父 runtime 已解析的 instructions snapshot；Project Context 仍不继承。
            currentDate: this.contextSourceSnapshot?.currentDate ?? this.config.currentDate,
            subagentContext: {
              agentPrompt: agentPrompt ?? "",
              ...(agentsMdInstructions ? { userInstructions: agentsMdInstructions } : {}),
            },
            agentName: `zcode-${request.agentType}`,
            maxTurns: request.maxTurns ?? this.config.subagents?.maxTurns ?? 4,
            parentSessionId: this.sessionId,
            taskType: "subagent_child",
            // 动态工作流灰度门必须结构性继承：
            // 父会话关着而子代理开着，等于 Agent 工具变成绕过灰度的后门。默认路径（child 继承
            // 父 registry 可见的工具名）本来就够，但**自定义 agent profile 显式写
            // `allowedTools: ["CreateWorkflow"]` 时会跳过那次交集**，只剩这一道能挡住。
            dynamicWorkflowEnabled: this.config.dynamicWorkflowEnabled,
            // launch.md「On demand: activation」Children 段：子代理继承父会话**此刻**的工具面——
            // 父未激活则子也按需（子会话里没有 `/workflow` 入口，实际等于没有工作流工具）；
            // 父已激活则子出生即注册。
            dynamicWorkflowToolsOnDemand:
              this.config.dynamicWorkflowToolsOnDemand === true &&
              !this.dynamicWorkflowToolsActivated,
            // 修复原因：默认 subagent 已从 Explore 调整为 general-purpose。
            // toolset 不能再依赖 DEFAULT_SUBAGENT_TYPE，否则默认通用 agent 会被误降级为只读搜索工具面。
            toolset: builtInExplore ? "explore" : "main",
            toolAllowlist: childToolAllowlist,
            toolDisallowlist: this.config.toolDisallowlist,
            embeddedSearchBackend: this.config.embeddedSearchBackend,
            nativeSearchEnhancementsEnabled: this.config.nativeSearchEnhancementsEnabled,
            subagents: {
              backgroundBashMaxMs: this.config.subagents?.backgroundBashMaxMs,
              enabled: false,
              startedInForeground,
            },
            mcp: childMcpAccess.config,
          },
          deps: {
            agentTelemetry: this.agentTelemetry.port,
            agentTelemetryCausation: this.agentTelemetry.captureCausation(),
            // 前台 child 的生命周期被父 Agent Tool await，使用真实父子 Span；后台 child
            // 可能晚于父 Tool/Turn 结束，只能作为独立 Trace 用 Link 保留因果关系。
            agentTelemetryCausationMode: request.background ? "linked_root" : "child",
            // 子 runtime 的事件已经按 childSessionId 落库，但旧链路只把
            // 少量工具事件镜像给 parent sink，导致 UI 订阅 child topic 后只能拿到打开时
            // 的 hydration，后续流式内容不会更新。raw child event 只通知父 runtime 的
            // 外部 sinks，不再次 append，因此不会重复持久化；bootstrap 再按 event.sessionId
            // 把它路由到 child publisher（现在是一条正式 record）。
            eventSink: {
              onSessionEvent: async (event) => {
                request.reportActivity?.();
                request.onEvent?.(event);
                if (!startedInForeground && event.sessionId === request.sessionId) {
                  if (isChildRunResultEvent(event)) runEvents.push(event);
                  // 首轮失败时 executeTurn 直接抛出，不会进入下面的等待；等待期间记下的都是之后某一轮的失败。
                  if (event.type === SessionEventType.TurnError)
                    turnError ??= errorFromTurnErrorEvent(event);
                }
                noteSubagentActivity(
                  this.runtimeTaskRegistry,
                  request.agentId,
                  event,
                  Date.now(),
                  request.executionId,
                );
                await this.notifyEventSinks(event, {
                  ...request.traceContext,
                  sessionId: request.sessionId,
                });
                const mirroredEvent = mirrorSubagentToolEvent(event, {
                  agentId: request.agentId,
                  agentType: request.agentType,
                  background: request.background,
                  childSessionId: request.sessionId,
                  description: request.description,
                  parentSessionId: this.sessionId,
                  parentToolCallId,
                  parentTurnId: request.traceContext.turnId,
                  toolNameByChildToolCallId: mirroredToolNameByChildToolCallId,
                });
                if (!mirroredEvent) return;

                // parent mirror 保留原语义：父会话只看到 subagent 摘要/工具活动，raw child
                // 正文不会污染父 timeline。
                await this.notifyEventSinks(mirroredEvent, {
                  ...request.traceContext,
                  sessionId: this.sessionId,
                });
              },
            },
            // 修复原因：Explore 曾新建默认配置的权限服务，父会话的 allowedTools、disallowedTools
            // 和会话内授权都不生效。所有子会话（含 Explore）都继承父会话的权限服务。
            // 只读性交给 shell AST 判定与 profile 的 permissionMode 收紧，不再靠独立权限配置兜。
            permissionService: this.permissionService,
            // 对外阻塞交互（permission / AskUserQuestion / provider runtime headers）一律路由回
            // 父 session——桌面 UI 只认识父 task 的 sessionId。派生收敛在 deriveChildClientPorts
            // 一处，且只能由父 runtime 做（parentSessionId 由父自己填），dwf actor 与 legacy
            // workflow child 走同一条。
            permissionBroker: childClientPorts.permissionBroker,
            providerRuntimeHeadersPort: childClientPorts.providerRuntimeHeadersPort,
            // Browser Use：把按 `forChildSession` 登记到父 tab owner 的端口交给子会话；
            // CLI headless 没有该端口时值为 undefined，子会话退回自身 scope（登记已撤销）。
            browserControlPort: childBrowserControlPort,
            coordinatorResponsePort: createCoordinatorResponsePort({
              agentId: request.agentId,
              agentType: request.agentType,
              childSessionId: request.sessionId,
              parentToolCallId,
              enqueue: (input) => this.enqueueSubagentMessage(input),
            }),
            // 父 skillPort 的 profile 过滤包装：重建会绕过白名单与 CUA 策略。
            skillPort: childSkillPort,
            // 借用父启动快照的 MCP 访问：重建会开第二份 MCP 连接。
            mcpPort: childMcpAccess.deps.mcpPort,
            modelFactory: childModelFactory,
            // 防环链继承（spec D7）：spawn 时快照父会话当前链，否则「父会话收信 → 派子代理回信」
            // 会在子会话里从 hop=1 重新开链，绕过计数。只在创建时给一次。
            initialSessionMessageChain: this.sessionMessageChainReader.current(),
            // 子 runtime 继承父的模型请求准入端口：subagent 的请求 provider 同样看得见，
            // 它们该与父一样喂治理器信号（父是 observer 则子也是 observer）。
            // 装配方给了 subagent 工厂就用它（受闸门约束，同一父会话的 subagent 共用一条队列）；
            // 没给则沿用父的端口。子代理曾直接继承父 observer（不排队、不看 Retry-After），
            // 一轮并行多个 Agent 调用会放大成 1302 风暴。
            modelRequestAdmission:
              deps.subagentModelRequestAdmission?.(this.sessionId) ?? this.modelRequestAdmission,
            memoryRoot: persistentMemory?.rootDir,
            resolveEffectiveModelSelection: deps.resolveEffectiveModelSelection,
            toolScheduler: deps.toolScheduler ?? defaultScheduler,
            traceContext: request.traceContext,
          },
        });

        // 已结束的 child 在关闭完成前仍可能有正在停止的后台 Bash 等工作；父 session 关闭时仍需找到它。
        ownedRuntimes.add(childRuntime);
        try {
          const resumesExistingChild = request.resumeFromStore === true;
          if (childBinding)
            markTemporaryRuntimeSelection(
              childRuntime as unknown as AgentRuntimeInternal,
              offPeak?.ordinarySelection,
            );
          let previousSelection: ModelSelection | undefined;
          if (resumesExistingChild) {
            const persistedMessages = await this.sessionStore?.messages({
              sessionID: request.sessionId,
            });
            // terminal resume 只恢复已有历史；模型初始化前失败不能变成一次空 session 创建。
            if (!persistedMessages?.length) {
              throw createCoreError(
                CoreErrorType.SessionNotFound,
                `No transcript found for agent ${request.agentId}`,
                { recoverable: true },
              );
            }
            const entries = await this.sessionStore?.sessionEntries?.({
              sessionID: request.sessionId,
              type: SESSION_ENTRY_MODEL_SELECTION,
            });
            previousSelection = parseModelSelectionValue(entries?.at(-1)?.data);
            await childRuntime.resumeFromStore({
              // 修复原因：恢复曾沿用子会话落盘时的模式，父会话改模式或升级后（Explore 曾固定 yolo）
              // 恢复的子会话仍按旧模式运行；这里用本次按父会话当前状态算出的模式覆盖。
              executionStateOverride: childExecutionState,
              persistedMessages,
              traceContext: request.traceContext,
            });
            // 恢复只导入历史；本轮 profile 选出的模型仍是执行权威，并更新冷恢复所用的选择记录。
            await persistRuntimeModelSelection(
              childRuntime as unknown as AgentRuntimeInternal,
              childSelection,
            );
          } else {
            // 父会话过去先发布 SubagentSpawned，child 的首轮 executeTurn 才落库。
            // 并发派生时目录查询会在两者之间读到少一个 child。这里把持久化提升为发布前闸门。
            await childRuntime.ensureSessionPersistedForExternalActivity(request.prompt, {
              traceContext: request.traceContext,
            });
            // 必须在 session 行落库之后写：entry 对 session(id) 有外键约束。只在首次 spawn
            // 写一次，resume 不覆写（规格不可变，见 spec D2）。
            await persistSubagentLaunchSpec({
              sessionStore: deps.sessionStore,
              logger: this.logger,
              entry: buildSubagentLaunchSpecEntry({
                childSessionId: request.sessionId,
                data: {
                  agentType: request.agentType,
                  agentName: `zcode-${request.agentType}`,
                  // 身份 + 派发描述只服务冷恢复的交互 origin（`subagent-permission-parity.md` D3）：
                  // agentId 不能就地编造（它是 SendMessage 的寻址键）。
                  agentId: request.agentId,
                  description: request.description,
                  profileName: request.profile.name,
                  profileSource: request.profile.source,
                  toolset: builtInExplore ? "explore" : "main",
                  toolAllowlist: childToolAllowlist,
                  ...(this.config.toolDisallowlist
                    ? { toolDisallowlist: this.config.toolDisallowlist }
                    : {}),
                  maxTurns: request.maxTurns ?? this.config.subagents?.maxTurns ?? 4,
                  background: request.background,
                },
              }),
              traceContext: request.traceContext,
            });
          }
          await notifySessionReady();
          if (
            !resumesExistingChild ||
            (previousSelection && !sameModelSelection(previousSelection, childSelection))
          ) {
            // 同模型恢复不重复插入分隔线；配置变化复用现有事件和 transcript 记录。
            childRuntime.recordPendingModelChange({
              ...(previousSelection
                ? {
                    fromModel: previousSelection,
                    fromModelLabel: `${previousSelection.providerId}/${previousSelection.modelId}`,
                  }
                : {}),
              toModel: childSelection,
              toModelLabel: `${childSelection.providerId}/${childSelection.modelId}`,
            });
            await childRuntime.emitModelSelected({
              modelSelection: childSelection,
              effectiveReasoningLevel: childModel.options.reasoningLevel,
              previousModelSelection: previousSelection ?? null,
              traceContext: request.traceContext,
            });
          }
          // 后台启动的子代理首轮之后才有。SendMessage 只经它判断 parked 并开始新的一轮，不读 registry 的 parked：
          // registry 要到写入终态时才去掉 parked，等待结束到 runner 写入终态之间仍是 true，
          // 按它开始的一轮会在已开始关闭的 child runtime 上调用模型，结果没有去处。
          let childRunEnd: ChildRunEnd | undefined;
          request.registerMessageSink?.(
            createSubagentMessageSink(childRuntime, request, {
              startTurnIfParked: (input, traceContext) =>
                childRunEnd?.startTurnIfParked(() => {
                  // executeTurn 同步放进 child 命令队列；入队失败（已取消）时队列里没有这一轮，检查不改 parked。
                  void childRuntime
                    .executeTurn(input, undefined, {
                      abortSignal: options?.signal,
                      inputSource: "subagent",
                      inputPresentation: "coordinator_input",
                      traceContext,
                    })
                    // 这一轮失败会写 TurnError，由下面的等待按失败结束；这里只防止未处理的拒绝。
                    .catch((error: unknown) =>
                      this.logger?.warn("Parked subagent message turn failed", {
                        event: "subagent.parked.message_turn_failed",
                        childSessionId: request.sessionId,
                        error: error instanceof Error ? error.message : String(error),
                      }),
                    );
                }) === true,
            }),
          );
          const firstTurn = await childRuntime.executeTurn(request.prompt, undefined, {
            ...(childBinding
              ? {
                  offPeakTaskId: offPeak!.offPeakTaskId,
                  modelExecution: {
                    selectionScope: "execution" as const,
                    memoryExtraction: "skip" as const,
                  },
                }
              : { offPeakTaskId: undefined }),
            abortSignal: options?.signal,
            // 子 Runtime 的首轮输入来自父 Agent，而不是真实用户直接输入；保留源事实，避免
            // Subagent Turn 在 Trace 和成功率报表里被误归类为 user。
            inputSource: "subagent",
            inputPresentation: "coordinator_input",
            traceContext: request.traceContext,
          });
          if (startedInForeground) return firstTurn;
          // 后台启动的子代理：一轮结束时还有后台工作就 parked，等后台工作的通知或 SendMessage 让 child runtime
          // 开始新的一轮；child runtime 没有在跑或排队的一轮、也没有后台工作时，这次运行才结束。
          childRunEnd = waitForChildRunEnd({
            runtime: {
              runningBackgroundTasks: () =>
                runningBackgroundRuntimeTasks(
                  (childRuntime as unknown as AgentRuntimeInternal).runtimeTaskRegistry,
                ),
              hasActiveOrQueuedTurnWork: () => childRuntime.hasActiveOrQueuedTurnWork(),
              onResidencyWorkChanged: (notify) => childRuntime.onResidencyWorkChanged(notify),
            },
            signal: options?.signal,
            turnError: () => turnError,
            onParked: (runningBackgroundTasks) =>
              request.onParked?.({
                result: childRunResult(firstTurn, runEvents),
                runningBackgroundTasks,
              }),
            onUnparked: () => request.onUnparked?.(),
            // 进入和去掉 parked 时的登记（registry、metadata.json、中间通知）不决定这次运行的结果：
            // 抛出异常时只记日志，后台工作结束后仍开始新的一轮，仍发终态通知。
            onCallbackError: (step, error) =>
              this.logger?.warn("Subagent parked note failed", {
                event: "subagent.parked.note_failed",
                childSessionId: request.sessionId,
                step,
                error: error instanceof Error ? error.message : String(error),
              }),
          });
          await childRunEnd.done;
          return { ...firstTurn, ...childRunResult(firstTurn, runEvents) };
        } finally {
          const cancelled = options?.signal?.aborted === true;
          childRuntime.sealBackgroundTaskNotifications({
            reason: cancelled ? "subagent_cancelled" : "subagent_terminal",
            traceContext: request.traceContext,
          });
          // 修复原因：正常结束原来调用 retire()，后台 Bash 继续运行，通知却已封存，结果到不了任何模型。
          // 现在运行一结束（前台启动的最终回复、后台启动的没有后台工作、失败、取消）都关闭 child runtime，
          // 停止仍在运行的后台工作。
          // 执行结果与资源释放分开；失败保留句柄，最终 owner close 依据当时释放结果判断。
          // 不等关闭完成就返回（07-subagent.md「子代理自己的后台工作」）：关闭里有没有上限的部分（取消后还在收尾的
          // 一轮等），卡住时结果和终态照常交出。关闭交给 runner 记在 agentId 名下（见下面的 finally），旧 runtime
          // 关闭完之前 SendMessage 不恢复，不在同一个 child session 上再开一个 runtime。
          cleanup = childRuntime.close().then(
            () => {
              ownedRuntimes.delete(childRuntime);
            },
            (error: unknown) =>
              this.logger?.warn("Subagent resource cleanup pending", {
                event: "subagent.cleanup.pending",
                childSessionId: request.sessionId,
                error: error instanceof Error ? error.message : String(error),
              }),
          );
        }
      } finally {
        // 在返回执行结果之前同步交出：runner 读到这次执行结束时，一定也读到还在进行的关闭。
        if (cleanup) request.registerCleanup?.(cleanup);
        // 闲时绑定在开始关闭时释放，不等关闭完（07-subagent.md「子代理自己的后台工作」）：绑定只管模型请求，
        // close() 一开始就中止了 child 正在跑的一轮；等关闭完再释放，关闭卡住时闲时任务一直不能完成。
        // 提前释放不会让闲时任务提前完成：runner 认领终态之前，registry 记录一直是 running 并带闲时执行的 id。
        // child runtime 创建之前就失败时没有关闭，也在这里释放。
        childBinding?.release();
      }
    },
  };
  // 冷恢复按持久化生命周期重建输入复活绑定要用这份选项（spec `subagent-input-revival.md`
  // D10）；只在自建端口时留下，宿主注入端口时缺席即不参与重建。
  this.subagentPortOptions = options;
  return createExploreSubagentPort(options);
}

function resolveSubagentEmbeddedSearchEnabled(): boolean {
  const embeddedSearchDecision = resolveEmbeddedSearchBranchCapability({
    bashAvailable: true,
  });

  return embeddedSearchDecision.useEmbeddedSearchBranch;
}

export function createInheritedSubagentModelFactory(
  inheritedSelection: ModelSelection,
  inheritedModel: Model,
  fallbackFactory: AgentRuntimeDeps["modelFactory"],
): NonNullable<AgentRuntimeDeps["modelFactory"]> {
  return (target) => {
    if (
      target.selection.providerId === inheritedSelection.providerId &&
      target.selection.modelId === inheritedSelection.modelId &&
      target.selection.options?.reasoningLevel === inheritedSelection.options?.reasoningLevel
    ) {
      // Selection 保持显式意图的稀疏形态；不能拿它和 Active Model 的完整 effective
      // options 比较，否则默认值必然导致复用失败并让 child 重新解释可变 Registry。
      return inheritedModel;
    }
    return fallbackFactory(target);
  };
}

export function modelSelectionFromActiveModel(model: Model): ModelSelection {
  const reasoningLevel = model.options.reasoningLevel;
  return {
    providerId: model.providerId,
    modelId: model.modelId,
    ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
  };
}

function createSubagentOverrideModelFactory(
  override: NonNullable<SubagentRunOptions["modelOverride"]>,
  fallbackFactory: AgentRuntimeDeps["modelFactory"],
): AgentRuntimeDeps["modelFactory"] {
  return (target) => {
    const model = fallbackFactory({
      ...target,
      selection: override.selection,
      requestDependencies: override.requestDependencies,
    });
    return getOffPeakModelBinding(override.requestDependencies)?.wrap(model) ?? model;
  };
}

function resolveSubagentPermissionMode(
  parentMode: AgentRuntimeInternal["config"]["mode"],
  permissionMode: ExploreSubagentRuntimeRequest["permissionMode"],
  restrictOnly: boolean,
): AgentRuntimeInternal["config"]["mode"] {
  // 修复原因：插件 profile 按用户级解析，声明 bypassPermissions 时父会话 build 的子会话
  // 也会变成 yolo，模型生成的命令全部免审批。插件声明只能收紧：取父会话与声明中更严格的一个。
  // 父会话未设置模式时按 build 比较，与 getMode 的默认值一致。
  const applyDeclared = (mode: CollaborationMode): CollaborationMode =>
    restrictOnly ? restrictPermissionMode(parentMode ?? "build", mode) : mode;
  switch (permissionMode) {
    case "bypassPermissions":
    case "dontAsk":
      return applyDeclared(inheritPermissionMode(parentMode, "yolo"));
    case "acceptEdits":
      return applyDeclared("edit");
    case "auto":
      return applyDeclared("auto");
    case "plan":
      return applyDeclared("plan");
    case "default":
    case undefined:
      // 修复原因：内置 Explore 曾在这里固定为 yolo，只靠 prompt 约束只读；提示注入后模型可经
      // Agent(Explore) 在 build 或 Plan 父会话下免审批执行任意 Bash。现在与其他 profile 一样继承
      // 父会话模式与 Plan 状态，Bash 是否只读交给 shell AST 判定。
      return parentMode;
    default:
      return parentMode;
  }
}

function resolveSubagentToolAllowlist(
  this: AgentRuntimeInternal,
  request: ExploreSubagentRuntimeRequest,
  visibleMcpToolNames: readonly string[],
): readonly string[] {
  const disallowedRules = buildSubagentChildDisallowRules([
    ...(this.config.toolDisallowlist ?? []),
    ...(request.disallowedTools ?? []),
  ]);
  const inheritsAvailableTools =
    request.allowedTools.length === 0 || request.allowedTools.includes("*");
  if (inheritsAvailableTools) {
    const parentAllowedMcpToolNames = filterMcpToolNamesByParentAllowlist(
      visibleMcpToolNames,
      this.config.toolAllowlist,
    );
    const availableToolNames = [
      ...this.getTools()
        // child MCP 必须与 parent 启动 snapshot 使用同一批 descriptor，
        // 不能从另一份 registry 视图重新推导。
        .filter((tool) => tool.permission?.permission !== "mcp")
        .map((tool) => tool.name),
      ...parentAllowedMcpToolNames,
    ];
    return appendCoordinatorResponseTool(
      [...new Set(availableToolNames)]
        .filter((toolName) => !isSubagentDispatchToolName(toolName))
        .filter((toolName) => filterSubagentChildToolNames([toolName], disallowedRules).length > 0),
    );
  }
  if (request.allowedTools.length > 0) {
    return appendCoordinatorResponseTool(
      filterSubagentChildToolNames(request.allowedTools, disallowedRules),
    );
  }
  return appendCoordinatorResponseTool([]);
}

function filterMcpToolNamesByParentAllowlist(
  toolNames: readonly string[],
  parentAllowlist: readonly string[] | undefined,
): readonly string[] {
  if (parentAllowlist === undefined) return toolNames;
  const allowed = new Set(parentAllowlist);
  return toolNames.filter((toolName) => allowed.has(toolName));
}

function isModelVisibleMcpToolName(toolName: string): boolean {
  return toolName.startsWith("mcp__");
}

function appendCoordinatorResponseTool(toolNames: readonly string[]): readonly string[] {
  if (toolNames.includes(RESPOND_TO_COORDINATOR_TOOL_NAME)) {
    return toolNames;
  }

  // child 控制通道不受 profile 工具列表约束；全局 toolDisallowlist 仍在 runtime 注册边界生效。
  return [...toolNames, RESPOND_TO_COORDINATOR_TOOL_NAME];
}

interface ResolvedSubagentMcpAccess {
  config: { enabled?: boolean } | undefined;
  deps: Pick<AgentRuntimeDeps, "mcpPort">;
  parentSnapshot: McpConnectionSnapshot | undefined;
  snapshot: McpConnectionSnapshot | undefined;
}

async function resolveSubagentMcpAccess(
  this: AgentRuntimeInternal,
  request: ExploreSubagentRuntimeRequest,
  officialCuaServerNames: ReadonlySet<string>,
): Promise<ResolvedSubagentMcpAccess> {
  if (!shouldBorrowParentMcp(request)) {
    return {
      config: undefined,
      parentSnapshot: undefined,
      deps: { mcpPort: undefined },
      snapshot: undefined,
    };
  }

  const scopedServerNames = request.profile.mcpServers?.length
    ? request.profile.mcpServers
    : undefined;
  if (!this.mcpPort || this.mcpSession?.read().configuration.enabled === false) {
    if (scopedServerNames) {
      throw createSubagentMcpUnavailableError(request);
    }
    return {
      config:
        this.mcpSession?.read().configuration.enabled === false ? { enabled: false } : undefined,
      parentSnapshot: undefined,
      deps: { mcpPort: undefined },
      snapshot: undefined,
    };
  }

  // 启动任务只负责等待；新 child 的范围必须来自当前目录，否则 list_changed 永久不可继承。
  // 等待集合 = mcpServers ∪ tools 引用的 server：修复前只等 mcpServers，只在 tools 里写
  // MCP 工具的子 agent 在启动窗口内会被下面的校验判为工具缺失。继承全部工具时不校验，也不等。
  const inheritsAvailableTools =
    request.allowedTools.length === 0 || request.allowedTools.includes("*");
  const referencedServerNames = inheritsAvailableTools
    ? []
    : resolveReferencedMcpServerNames(
        request.allowedTools,
        Object.keys(this.mcpPort.getToolSnapshot()),
      );
  const access = await this.createChildMcpAccess(scopedServerNames, officialCuaServerNames, {
    waitFor: [...new Set([...(scopedServerNames ?? []), ...referencedServerNames])],
  });
  const parentSnapshot = access.parentSnapshot;
  if (!parentSnapshot) {
    if (scopedServerNames) {
      throw createSubagentMcpUnavailableError(request);
    }
    return {
      config: undefined,
      parentSnapshot: undefined,
      deps: { mcpPort: undefined },
      snapshot: undefined,
    };
  }

  const unavailableScopedServerNames = (scopedServerNames ?? []).filter(
    (serverName) => parentSnapshot.statuses[serverName]?.status !== "connected",
  );
  if (unavailableScopedServerNames.length > 0) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      `Required MCP server is not connected: ${unavailableScopedServerNames.join(", ")}`,
      {
        context: {
          agentType: request.agentType,
          missingMcpServers: unavailableScopedServerNames,
        },
        recoverable: true,
      },
    );
  }

  return access;
}

function shouldBorrowParentMcp(request: ExploreSubagentRuntimeRequest): boolean {
  if ((request.profile.mcpServers?.length ?? 0) > 0) return true;
  if (request.allowedTools.length === 0 || request.allowedTools.includes("*")) return true;
  return request.allowedTools.some((toolName) => {
    const normalized = toolName.trim();
    return isConcreteMcpToolName(normalized) || isMcpServerSelector(normalized);
  });
}

function validateSubagentMcpRequirements(
  request: ExploreSubagentRuntimeRequest,
  effectiveAllowedTools: readonly string[],
  access: ResolvedSubagentMcpAccess,
): void {
  const inheritsAvailableTools =
    request.allowedTools.length === 0 || request.allowedTools.includes("*");
  if (inheritsAvailableTools) return;

  const normalizedAllowedTools = effectiveAllowedTools.map((toolName) => toolName.trim());
  const requiredToolNames = normalizedAllowedTools.filter(isConcreteMcpToolName);
  const requiredServerNames = extractRequiredMcpServerNames(
    normalizedAllowedTools.filter(isMcpServerSelector),
  );
  if (requiredToolNames.length === 0 && requiredServerNames.length === 0) return;
  if (!access.deps.mcpPort || !access.snapshot) {
    throw createSubagentMcpUnavailableError(request, requiredToolNames);
  }
  const snapshot = access.snapshot;

  const unavailableServerNames = requiredServerNames.filter(
    (serverName) => !matchesRequiredMcpServer(serverName, snapshot.statuses),
  );
  if (unavailableServerNames.length > 0) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      `Required MCP server is not connected: ${unavailableServerNames.join(", ")}`,
      {
        context: {
          agentType: request.agentType,
          missingMcpServers: unavailableServerNames,
        },
        recoverable: true,
      },
    );
  }

  const visibleToolNames = new Set(snapshot.tools.map((descriptor) => toMcpToolName(descriptor)));
  const missingToolNames = requiredToolNames.filter((toolName) => !visibleToolNames.has(toolName));
  if (missingToolNames.length === 0) return;

  throw createCoreError(
    CoreErrorType.ConfigurationError,
    `Required MCP tool is not available in the parent MCP snapshot: ${missingToolNames.join(", ")}`,
    {
      context: {
        agentType: request.agentType,
        missingMcpTools: missingToolNames,
      },
      recoverable: true,
    },
  );
}

function isConcreteMcpToolName(toolName: string): boolean {
  return isModelVisibleMcpToolName(toolName) && !isMcpServerSelector(toolName);
}

function isMcpServerSelector(toolName: string): boolean {
  return toolName === "mcp" || (toolName.startsWith("mcp__") && toolName.endsWith("__*"));
}

function createSubagentMcpUnavailableError(
  request: ExploreSubagentRuntimeRequest,
  requiredToolNames: readonly string[] = [],
) {
  return createCoreError(
    CoreErrorType.ConfigurationError,
    "Subagent MCP is unavailable because the parent MCP snapshot is unavailable",
    {
      context: {
        agentType: request.agentType,
        requiredMcpTools: requiredToolNames,
      },
      recoverable: true,
    },
  );
}

function resolveSubagentSkillPort(
  parentSkillPort: SkillPort | undefined,
  skillNames: readonly string[] | undefined,
  cuaPolicy: OfficialCuaPolicy,
): SkillPort | undefined {
  if (!parentSkillPort) {
    return parentSkillPort;
  }
  return new FilteredSkillPort(
    parentSkillPort,
    skillNames && skillNames.length > 0 ? new Set(skillNames) : undefined,
    cuaPolicy,
  );
}

class FilteredSkillPort implements SkillPort {
  constructor(
    private readonly parent: SkillPort,
    private readonly allowedSkills: ReadonlySet<string> | undefined,
    private readonly cuaPolicy: OfficialCuaPolicy,
  ) {}

  async discoverSkills(
    request: Parameters<SkillPort["discoverSkills"]>[0],
    options?: SkillOperationOptions,
  ): Promise<SkillLoadOutcome> {
    const outcome = await this.parent.discoverSkills(request, options);
    const skills = outcome.skills.filter((skill) => this.isAllowedSkill(skill));
    return {
      ...outcome,
      skills,
      totalDiscovered: skills.length,
    };
  }

  async loadSkill(
    request: Parameters<SkillPort["loadSkill"]>[0],
    options?: SkillOperationOptions,
  ): Promise<SkillContent> {
    if (
      this.cuaPolicy.isOfficialSkillRequest(request.name) ||
      (await this.hasUniqueOfficialSkillMatch(request, options))
    ) {
      throw createSubagentComputerUseUnavailableError(request.name);
    }
    const resolvedName = await this.resolveAllowedSkillRequestName(request, options);
    // 修复原因：名称不在子代理能看到的目录里时原来抛不带 <tool_use_error> 的 `Skill is not allowed for subagent`，
    // 与主会话的 `Unknown skill` 不一致。子代理看到的只有过滤后的目录，白名单之外与不存在对它是一回事；
    // 抛 SkillNotFoundError 后由 Skill handler 统一报错，Did you mean 也只从过滤后的目录里选。
    if (!resolvedName) throw new SkillNotFoundError(request.name);
    return this.parent.loadSkill({ ...request, name: resolvedName }, options);
  }

  private async hasUniqueOfficialSkillMatch(
    request: Parameters<SkillPort["loadSkill"]>[0],
    options?: SkillOperationOptions,
  ): Promise<boolean> {
    if (request.name.includes(":")) return false;
    const outcome = await this.parent.discoverSkills(
      {
        workingDirectory: request.workingDirectory,
        roots: request.roots,
        trace: request.trace,
      },
      options,
    );
    return isUniqueOfficialSkillRequest(outcome.skills, request.name, this.cuaPolicy);
  }

  private isAllowedSkill(skill: SkillContent["metadata"]): boolean {
    if (this.cuaPolicy.isOfficialSkill(skill)) return false;
    return (
      this.allowedSkills === undefined ||
      this.allowedSkills.has(skill.name) ||
      (skill.qualifiedName !== undefined && this.allowedSkills.has(skill.qualifiedName))
    );
  }

  private async resolveAllowedSkillRequestName(
    request: Parameters<SkillPort["loadSkill"]>[0],
    options?: SkillOperationOptions,
  ): Promise<string | undefined> {
    const outcome = await this.discoverSkills(
      {
        workingDirectory: request.workingDirectory,
        roots: request.roots,
        trace: request.trace,
      },
      options,
    );
    const matches = outcome.skills.filter((skill) => matchesSkillRequestName(skill, request.name));
    if (matches.length === 0) {
      return undefined;
    }
    if (matches.length > 1) {
      throw createCoreError(
        CoreErrorType.ToolExecutionFailed,
        "Skill name is ambiguous for subagent; use the fully qualified skill name",
        {
          context: {
            allowedSkills: this.allowedSkills ? [...this.allowedSkills] : [],
            matchingSkills: matches.map((skill) => skill.qualifiedName ?? skill.name),
            skill: request.name,
            toolName: "Skill",
          },
          recoverable: true,
        },
      );
    }
    // 可见 skills 列表会把 plugin skill 展示为 qualified name，并声明 bare alias 也可加载。
    // 子 agent 按 bare alias 调用时，先绑定回过滤后的 metadata，避免父端按全局同名 skill 误加载。
    return matches[0]?.qualifiedName ?? matches[0]?.name;
  }
}

async function validateSubagentComputerUseConfiguration(
  request: ExploreSubagentRuntimeRequest,
  cuaPolicy: OfficialCuaPolicy,
  parentSkillPort: SkillPort | undefined,
): Promise<void> {
  const explicitServer = request.profile.mcpServers?.find((serverName) =>
    cuaPolicy.serverNames.has(serverName.trim()),
  );
  const explicitTool = request.allowedTools.find(
    (toolName) =>
      cuaPolicy.isOfficialToolRequest(toolName) || cuaPolicy.isOfficialServerSelector(toolName),
  );
  let explicitSkill = request.profile.skills?.find((skillName) =>
    cuaPolicy.isOfficialSkillRequest(skillName),
  );
  if (!explicitSkill && parentSkillPort && request.profile.skills?.length) {
    try {
      const outcome = await parentSkillPort.discoverSkills({
        workingDirectory: request.workingDirectory,
        trace: request.traceContext,
      });
      explicitSkill = request.profile.skills.find((skillName) =>
        isUniqueOfficialSkillRequest(outcome.skills, skillName, cuaPolicy),
      );
    } catch {
      // Skill discovery remains lazy; a later Skill load will surface its own error.
    }
  }
  if (!explicitServer && !explicitTool && !explicitSkill) return;

  throw createCoreError(
    CoreErrorType.ConfigurationError,
    SUBAGENT_COMPUTER_USE_UNAVAILABLE_MESSAGE,
    {
      context: {
        agentType: request.agentType,
        code: SUBAGENT_COMPUTER_USE_UNAVAILABLE_CODE,
        ...(explicitServer ? { mcpServer: explicitServer } : {}),
        ...(explicitTool ? { mcpTool: explicitTool } : {}),
        ...(explicitSkill ? { skill: explicitSkill } : {}),
      },
      recoverable: true,
    },
  );
}

export function isUniqueOfficialSkillRequest(
  skills: readonly SkillContent["metadata"][],
  requestName: string,
  cuaPolicy: Pick<OfficialCuaPolicy, "isOfficialSkill">,
): boolean {
  if (requestName.includes(":")) return false;
  const matches = skills.filter((skill) => matchesSkillRequestName(skill, requestName));
  return matches.length === 1 && matches[0] !== undefined && cuaPolicy.isOfficialSkill(matches[0]);
}

function createSubagentComputerUseUnavailableError(skillName: string) {
  return createCoreError(
    CoreErrorType.ToolExecutionFailed,
    SUBAGENT_COMPUTER_USE_UNAVAILABLE_MESSAGE,
    {
      context: {
        code: SUBAGENT_COMPUTER_USE_UNAVAILABLE_CODE,
        skill: skillName,
        toolName: "Skill",
      },
      recoverable: true,
    },
  );
}

function matchesSkillRequestName(skill: SkillContent["metadata"], requestName: string): boolean {
  return skill.name === requestName || skill.qualifiedName === requestName;
}

function traceStringAttribute(
  traceContext: { attributes?: Record<string, string | number | boolean> },
  key: string,
): string | undefined {
  const value = traceContext.attributes?.[key];
  return typeof value === "string" ? value : undefined;
}
