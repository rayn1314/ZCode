// 定时任务派发的唯一参数整形实现：桌面 Host（scheduler → main → host）与云机 Core 进程内派发共用。
// 本模块只依赖 services 接口与 shared 类型，不认识 Electron 通道、Host 解析或远端连接，
// 因此云机可以直接把本进程的 ServiceCollection 传进来。契约见
// packages/services/spec/automation-remote-ownership.md D3。
import {
  formatModelPickerValue,
  parseAutomationRunId,
  resolveWorkspaceKey,
  type ModelSelection,
  type TraceId,
  type ZCodeAutomationTrigger,
  type ZCodeTaskMode,
} from "@zcode/shared";
import { IBotsService } from "#src/bots/bots.js";
import type { ServiceDescriptor } from "#src/descriptors.js";
import { IModelSelectionService } from "#src/model-provider/providerFacadeServices.js";
import type { AutomationRepo } from "#src/session/automationRepo.js";
import { watchAutomationRunBotDelivery } from "#src/session/automationBotDelivery.js";
import {
  recordAutomationRunOutcomeBestEffort,
  settleAutomationRunTerminalOutcome,
  startManualClaimHeartbeat,
} from "#src/session/automationRunLifecycle.js";
import { resolveAutomationSubmissionModelSelection } from "#src/session/automationModelSelection.js";
import { IZCodeTaskService } from "#src/session/zcodeTaskService.js";

/** 派发只需要「按需取服务」的能力；ServiceCollection 与测试 double 都满足。 */
export interface AutomationDispatchServices {
  getOptional<T>(descriptor: ServiceDescriptor<T>): T | undefined;
}

/** 只允许 warn / error：派发路径失败是可恢复事件，成功日志由调用方自己记。 */
export type AutomationLog = (level: "warn" | "error", message: string, error?: unknown) => void;

export interface AutomationRunDispatchRequest {
  automationId: string;
  runId: string;
  prompt: string;
  /** 会话持续目标描述：触发时顺带向目标会话发 session/goal set。 */
  objective?: string;
  /** 执行截止（墙钟毫秒）：作为目标会话 endAtMs 落库。 */
  deadlineMs?: number;
  targetTaskId?: string;
  modelSelection?: ModelSelection;
  mode?: ZCodeTaskMode;
  workspacePath: string;
  workspaceIdentity?: string;
  /** automation 行的项目归属；null 与 undefined 都表示没有项目（createTask 内部统一 ?? null）。 */
  projectId?: string | null;
  hostId?: string;
  additionalDirectories?: string[];
}

/**
 * 派发订阅表：taskId+traceId → 终态订阅（含 manual claim 心跳）。
 * 进程内单例，终态回调或派发抛错时移除；宿主退出时由 disposeAutomationRunSubscriptions 兜底。
 */
const runSubscriptions = new Map<string, { dispose(): void }>();

function runSubscriptionKey(taskId: string, traceId: TraceId): string {
  return `${taskId}\u0000${traceId}`;
}

function disposeRunSubscription(key: string): void {
  const disposable = runSubscriptions.get(key);
  if (!disposable) return;
  runSubscriptions.delete(key);
  disposable.dispose();
}

/** 宿主退出时停掉全部终态订阅与心跳；桌面 Host 关闭前调用，避免心跳打到已关闭的库。 */
export function disposeAutomationRunSubscriptions(): void {
  for (const key of Array.from(runSubscriptions.keys())) {
    disposeRunSubscription(key);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 会话内 automation 可能绑定到未激活 session，必须先恢复再应用保存的运行参数。
 * 模型选择带思考档位时 setAutomationSessionConfig 一并收敛 mode/thought；
 * 否则退回单个 configOption 写入，保持旧 Host 的能力边界。
 */
async function applyAutomationRunConfigToExistingTask(params: {
  zcodeTaskService: IZCodeTaskService;
  taskId: string;
  traceId: TraceId;
  modelSelection?: ModelSelection;
  mode?: ZCodeTaskMode;
}): Promise<void> {
  let thoughtAppliedWithModel = false;
  let modeAppliedWithModel = false;
  if (params.modelSelection) {
    await params.zcodeTaskService.setAutomationSessionConfig({
      taskId: params.taskId,
      traceId: params.traceId,
      modelSelection: params.modelSelection,
      thoughtLevel: params.modelSelection.options?.reasoningLevel,
      mode: params.mode?.trim() as ZCodeTaskMode | undefined,
    });
    thoughtAppliedWithModel = true;
    modeAppliedWithModel = true;
  }
  if (!modeAppliedWithModel && params.mode?.trim()) {
    await params.zcodeTaskService.setConfigOption({
      taskId: params.taskId,
      traceId: params.traceId,
      configId: "mode",
      value: params.mode.trim(),
    });
  }
  if (!thoughtAppliedWithModel && params.modelSelection?.options?.reasoningLevel) {
    await params.zcodeTaskService.setConfigOption({
      taskId: params.taskId,
      traceId: params.traceId,
      configId: "thought_level",
      value: params.modelSelection.options.reasoningLevel,
    });
  }
}

/** 先写 running，再订阅目标 task 的终态：run 台账不会因 subscribe 失败而缺首态。 */
function trackAutomationRunOutcome(params: {
  zcodeTaskService: IZCodeTaskService;
  repo: AutomationRepo;
  log: AutomationLog;
  taskId: string;
  traceId: TraceId;
  workspacePath: string;
  workspaceIdentity?: string;
  runId: string;
  automationId: string;
  workspaceKey: string;
  scheduledAt: number | null;
  trigger: ZCodeAutomationTrigger;
}): void {
  const key = runSubscriptionKey(params.taskId, params.traceId);
  disposeRunSubscription(key);
  const logWarn = (message: string, error: unknown) => params.log("warn", message, error);
  void recordAutomationRunOutcomeBestEffort({
    runId: params.runId,
    automationId: params.automationId,
    workspaceKey: params.workspaceKey,
    scheduledAt: params.scheduledAt,
    trigger: params.trigger,
    outcome: "running",
    repo: params.repo,
    logWarn,
  });
  const disposable = params.zcodeTaskService.onDynamicTaskTerminalOutcome(params.taskId)(
    (result) => {
      if (result.inputId !== params.traceId) return;
      void settleAutomationRunTerminalOutcome({
        runId: params.runId,
        automationId: params.automationId,
        workspaceKey: params.workspaceKey,
        scheduledAt: params.scheduledAt,
        trigger: params.trigger,
        outcome: result.outcome,
        error: result.error,
        repo: params.repo,
        logWarn,
      });
      // 定时任务在后台完成后统一置为未读，真正打开 task 时再由导航链路清除。
      void params.zcodeTaskService.setTaskUnread({
        taskId: params.taskId,
        workspacePath: params.workspacePath,
        ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
        unread: true,
      });
      disposeRunSubscription(key);
    },
  );
  const claimHeartbeat =
    params.trigger === "manual"
      ? startManualClaimHeartbeat({
          automationId: params.automationId,
          runId: params.runId,
          workspaceKey: params.workspaceKey,
          repo: params.repo,
          logWarn,
        })
      : null;
  runSubscriptions.set(key, {
    dispose() {
      claimHeartbeat?.dispose();
      disposable.dispose();
    },
  });
}

/**
 * 把一次 cron/manual run 直接提交给目标环境的 V4 task service。
 * 返回时只代表 prompt 已 accepted/queued；真实终态由订阅回写 run 台账。
 */
export async function dispatchAutomationRun(params: {
  services: AutomationDispatchServices;
  repo: AutomationRepo;
  request: AutomationRunDispatchRequest;
  log: AutomationLog;
}): Promise<{ taskId: string; sessionId: string }> {
  const { services, repo, request, log } = params;
  // 服务集合在 Host 构造期间逐步填充，必须在调用时取，而不是构造派发器时快照。
  const zcodeTaskService = services.getOptional(IZCodeTaskService);
  if (!zcodeTaskService) {
    throw new Error("ZCode task service is not initialized.");
  }
  const modelSelectionService = services.getOptional(IModelSelectionService);
  if (!modelSelectionService) {
    throw new Error("目标 Host Model Selection service is not initialized.");
  }
  const workspaceKey = resolveWorkspaceKey(request);
  // 长期配置是原意图；首次派发在目标 Host 解析后固定。已有 run 必须直接复用，
  // 不能因账号变化或本次 Registry 读取失败重新解释历史执行选择。
  const existingRun = await repo.getRun(request.runId);
  const resolvedSubmissionModelSelection = await resolveAutomationSubmissionModelSelection({
    selection: request.modelSelection,
    fixedSelection: existingRun?.modelSelection,
    modelSelectionService,
    // Repo 已在读取前完成离线导入；不再为迁移绕行 Agent/账号服务。
    // 未迁入或损坏的新值仍由此入口明确拒绝，不能当成跟随 Workspace。
    readSelection: () => repo.getModelSelectionForDispatch(request.automationId, workspaceKey),
  });
  const submissionModelSelection = await repo.fixRunModelSelection(
    request.runId,
    resolvedSubmissionModelSelection,
  );
  let trackedKey: string | null = null;
  const trigger: ZCodeAutomationTrigger = request.runId.includes(":manual:")
    ? "manual"
    : "schedule";
  const scheduledAt = parseAutomationRunId(request.runId)?.scheduledAt ?? null;
  try {
    const task = request.targetTaskId
      ? { taskId: request.targetTaskId }
      : await zcodeTaskService.createTask({
          projectId: request.projectId,
          workspacePath: request.workspacePath,
          workspaceIdentity: request.workspaceIdentity,
          additionalDirectories: request.additionalDirectories,
          model: formatModelPickerValue(submissionModelSelection),
          mode: request.mode,
          thoughtLevel: submissionModelSelection.options?.reasoningLevel,
          automationId: request.automationId,
        });
    // 未绑定会话时不能沿用 createTask 的 session trace 作为首条 prompt trace：
    // CLI 无法从 inputId 还原 manual/schedule admission。
    // 建会话 trace 与执行 runId 是两种身份；两条派发路径的 prompt 都必须统一使用 runId。
    const promptTraceId = request.runId as TraceId;
    if (request.targetTaskId) {
      // 绑定会话在 app 重启或切换 workspace 后通常不处于 active；直接 setConfig/sendPrompt 会
      // 立即报 Session is not active，看起来像「立即运行」没有触发，所以必须先 resume。
      await zcodeTaskService.resumeTask({
        taskId: task.taskId,
        workspacePath: request.workspacePath,
        workspaceIdentity: request.workspaceIdentity,
        additionalDirectories: request.additionalDirectories,
        model: formatModelPickerValue(submissionModelSelection),
        thoughtLevel: submissionModelSelection.options?.reasoningLevel,
        automationId: request.automationId,
      });
      await applyAutomationRunConfigToExistingTask({
        zcodeTaskService,
        taskId: task.taskId,
        traceId: promptTraceId,
        modelSelection: submissionModelSelection,
        mode: request.mode,
      });
    }
    const botsService = services.getOptional(IBotsService);
    if (botsService) {
      try {
        // Bot 回推是 best-effort 辅助通道；必须早于 sendPrompt 订阅，避免快任务先完成漏回推。
        await watchAutomationRunBotDelivery({
          automationId: request.automationId,
          runId: promptTraceId,
          workspaceKey,
          workspacePath: request.workspacePath,
          ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
          taskId: task.taskId,
          repo,
          botsService,
        });
      } catch (error) {
        log(
          "warn",
          `automation Bot delivery subscription failed automation=${request.automationId} provider=unknown`,
          error,
        );
      }
    }
    trackedKey = runSubscriptionKey(task.taskId, promptTraceId);
    trackAutomationRunOutcome({
      zcodeTaskService,
      repo,
      log,
      taskId: task.taskId,
      traceId: promptTraceId,
      workspacePath: request.workspacePath,
      workspaceIdentity: request.workspaceIdentity,
      runId: request.runId,
      automationId: request.automationId,
      workspaceKey,
      scheduledAt,
      trigger,
    });
    await zcodeTaskService.sendPrompt({
      taskId: task.taskId,
      traceId: promptTraceId,
      content: request.prompt,
      clientMode: "desktop-continuous",
      automationId: request.automationId,
    });
    // 任务纳入自动化体系：automation 带会话目标/截止时，把目标落到目标会话
    // （session_target），此后由 goal 续跑引擎接管后续轮次与到点收尾。
    // start:true 置 active 并触发续跑；失败只记录，不阻塞主派发与 run 结算。
    if (request.objective || request.deadlineMs !== undefined) {
      try {
        await zcodeTaskService.goalSession({
          taskId: task.taskId,
          workspacePath: request.workspacePath,
          ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
          inputId: promptTraceId,
          action: "set",
          objective: request.objective,
          endAtMs: request.deadlineMs ?? null,
          start: true,
        });
      } catch (error) {
        log(
          "warn",
          `automation goal bridging failed automation=${request.automationId} run=${request.runId}`,
          error,
        );
      }
    }
    return { taskId: task.taskId, sessionId: task.taskId };
  } catch (error) {
    if (trackedKey) disposeRunSubscription(trackedKey);
    void recordAutomationRunOutcomeBestEffort({
      runId: request.runId,
      automationId: request.automationId,
      workspaceKey,
      scheduledAt,
      trigger,
      outcome: "failed",
      error: errorMessage(error),
      repo,
      logWarn: (message, logError) => log("warn", message, logError),
    });
    throw error;
  }
}
