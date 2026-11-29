// 常驻 cron scheduler 进程：由 desktop main 通过 electronUtilityProcess.fork 拉起。
// 调度循环本体（认领 / misfire / 派发 / 结算 / 退避 / 轮询常量）已下沉到 @zcode/services，
// 本进程只保留三件进程相关的事：
//   - executor：把循环要求的派发翻成 Electron 私有消息发给 main（main 再翻译成 CronRun 转给
//     workspace host 执行 createTask+sendPrompt），等 main 回报后把结果交回循环结算；
//   - 进程壳：parentPort 消息路由、日志落点、资源遥测；
//   - 退出语义：停循环（释放在途认领）、关库、退出。
// 本进程只读写 tasks-index，不碰 UI / agent runtime。
import {
  AutomationRepo,
  OffPeakTaskRepo,
  createAutomationSchedulerLoop,
  type AutomationDispatchRequest,
  type AutomationDispatchResult,
  type AutomationSchedulerExecutor,
  type AutomationSchedulerLoop,
  type OffPeakDispatchRequest,
  type OffPeakDispatchResult,
} from "@zcode/services/node";
import type { MainToSchedulerMessage, SchedulerToMainMessage } from "./schedulerProtocol.js";
import type { ZCodeAutomation, ZCodeOffPeakTask } from "@zcode/shared";
import {
  startSchedulerResourceTelemetry,
  type SchedulerResourceTelemetry,
} from "./schedulerResourceTelemetry.js";
import { createAutomationPreflightChannel } from "./automationPreflightChannel.js";

const { parentPort } = process;

const repo = new AutomationRepo();
const offPeakRepo = new OffPeakTaskRepo();

/** 资源遥测：本进程唯一的自采定时器。 */
let resourceTelemetry: SchedulerResourceTelemetry | null = null;
let disposing = false;

/** 在途派发的回报入口：executor 的 Promise 就是配对表，没有配对项的回报直接丢弃。 */
const pendingAutomationDispatches = new Map<string, (result: AutomationDispatchResult) => void>();
const pendingOffPeakDispatches = new Map<string, (result: OffPeakDispatchResult) => void>();

/** 预检配对通道：preflightId 配对 + 30s 超时按 transient（spec D3），见 automationPreflightChannel.ts。 */
const preflightChannel = createAutomationPreflightChannel({
  postMessage: (message) => parentPort?.postMessage(message),
});

function log(level: "info" | "warn" | "error", message: string): void {
  const msg: SchedulerToMainMessage = { type: "scheduler-log", level, message };
  parentPort?.postMessage(msg);
  // 兜底：parentPort 不可用（非 utilityProcess 调试运行）时仍留痕。
  if (!parentPort) {
    // eslint-disable-next-line no-console -- scheduler 调试兜底
    console[level === "error" ? "error" : "log"](`[scheduler] ${message}`);
  }
}

/** cron / manual 派发消息：字段与顺序沿用原 scheduler 实现，main 侧解析不变。 */
function buildCronDispatchRequest(request: AutomationDispatchRequest): SchedulerToMainMessage {
  const automation: ZCodeAutomation = request.automation;
  return {
    type: "cron-dispatch-request",
    automationId: automation.automationId,
    runId: request.runId,
    prompt: automation.prompt,
    ...(automation.objective ? { objective: automation.objective } : {}),
    ...(automation.deadlineMs ? { deadlineMs: automation.deadlineMs } : {}),
    ...(automation.targetTaskId ? { targetTaskId: automation.targetTaskId } : {}),
    ...(request.modelSelection ? { modelSelection: request.modelSelection } : {}),
    ...(automation.mode ? { mode: automation.mode } : {}),
    workspacePath: automation.workspacePath,
    projectId: automation.projectId,
    hostId: automation.hostId,
    additionalDirectories: automation.additionalDirectories,
    ...(automation.workspaceIdentity ? { workspaceIdentity: automation.workspaceIdentity } : {}),
  };
}

/** 闲时任务派发消息：字段与顺序沿用原 scheduler 实现，main 侧解析不变。 */
function buildOffPeakDispatchRequest(request: OffPeakDispatchRequest): SchedulerToMainMessage {
  const task: ZCodeOffPeakTask = request.task;
  return {
    type: "offpeak-dispatch-request",
    offPeakTaskId: task.offPeakTaskId,
    prompt: task.prompt,
    permissionMode: task.permissionMode,
    modelSelection: request.modelSelection,
    ...(task.conversationId ? { conversationId: task.conversationId } : {}),
    ...(task.sessionId ? { sessionId: task.sessionId } : {}),
    ...(task.serverTicketId ? { serverTicketId: task.serverTicketId } : {}),
    workspacePath: task.workspacePath,
    projectId: task.projectId,
    hostId: task.hostId,
    additionalDirectories: task.additionalDirectories,
    ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
  };
}

/** 预检消息经独立通道发出：只带解析权益所需的最小字段，host 侧按持久层重新读取选择。 */

// 桌面薄壳确实实现 off-peak 派发；显式收窄类型，让循环的「有 offPeakRepo 必有派发器」约束成立。
type DesktopSchedulerExecutor = AutomationSchedulerExecutor & {
  dispatchOffPeakTask(request: OffPeakDispatchRequest): Promise<OffPeakDispatchResult>;
};

const executor: DesktopSchedulerExecutor = {
  dispatchAutomation(request) {
    return new Promise<AutomationDispatchResult>((resolve) => {
      pendingAutomationDispatches.set(request.runId, resolve);
      parentPort?.postMessage(buildCronDispatchRequest(request));
    });
  },
  dispatchOffPeakTask(request) {
    return new Promise<OffPeakDispatchResult>((resolve) => {
      pendingOffPeakDispatches.set(request.task.offPeakTaskId, resolve);
      parentPort?.postMessage(buildOffPeakDispatchRequest(request));
    });
  },
  preflightAutomation(request) {
    return preflightChannel.request(request);
  },
};

const loop: AutomationSchedulerLoop = createAutomationSchedulerLoop({
  automationRepo: repo,
  offPeakRepo,
  executor,
  log,
  // keep-awake：上报执行中计数，main 据此 + 设置决定 powerSaveBlocker。
  onOffPeakActiveCountChanged: (count) => {
    parentPort?.postMessage({
      type: "offpeak-active-count",
      count,
    } satisfies SchedulerToMainMessage);
  },
});

function resolveAutomationDispatch(
  msg: Extract<MainToSchedulerMessage, { type: "cron-dispatch-result" }>,
): void {
  const settle = pendingAutomationDispatches.get(msg.runId);
  // 没有配对项（本进程没发过这个 runId 的派发）说明是迟到回报，丢弃。
  if (!settle) return;
  pendingAutomationDispatches.delete(msg.runId);
  settle(
    msg.ok
      ? { ok: true, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) }
      : {
          ok: false,
          ...(msg.error ? { error: msg.error } : {}),
          ...(msg.failureKind ? { failureKind: msg.failureKind } : {}),
        },
  );
}

function resolveOffPeakDispatch(
  msg: Extract<MainToSchedulerMessage, { type: "offpeak-dispatch-result" }>,
): void {
  const settle = pendingOffPeakDispatches.get(msg.offPeakTaskId);
  if (!settle) return;
  pendingOffPeakDispatches.delete(msg.offPeakTaskId);
  settle(
    msg.ok
      ? {
          ok: true,
          ...(msg.lifecycleManaged ? { lifecycleManaged: msg.lifecycleManaged } : {}),
          ...(msg.conversationId ? { conversationId: msg.conversationId } : {}),
          ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
        }
      : {
          ok: false,
          ...(msg.error ? { error: msg.error } : {}),
          ...(msg.failureKind ? { failureKind: msg.failureKind } : {}),
        },
  );
}

/** 预检结果配对委托给通道：停掉超时定时器并回给 executor；无配对项的迟到回报直接丢弃。 */
function resolveAutomationPreflight(
  msg: Extract<MainToSchedulerMessage, { type: "automation-preflight-result" }>,
): void {
  preflightChannel.resolve(msg);
}

async function dispose(): Promise<void> {
  if (disposing) return;
  disposing = true;
  // 先让循环停轮询并释放本进程在途认领，再停遥测、关库、退出。
  await loop.dispose();
  pendingAutomationDispatches.clear();
  pendingOffPeakDispatches.clear();
  preflightChannel.clear();
  resourceTelemetry?.stop();
  resourceTelemetry = null;
  try {
    repo.close();
  } catch {
    // 忽略。
  }
  try {
    offPeakRepo.close();
  } catch {
    // 忽略。
  }
  process.exit(0);
}

parentPort?.on("message", (event: Electron.MessageEvent) => {
  const msg = event.data as MainToSchedulerMessage;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "scheduler-dispose") {
    void dispose();
    return;
  }
  if (msg.type === "cron-dispatch-result") {
    resolveAutomationDispatch(msg);
    return;
  }
  if (msg.type === "automation-preflight-result") {
    resolveAutomationPreflight(msg);
    return;
  }
  if (msg.type === "offpeak-dispatch-result") {
    resolveOffPeakDispatch(msg);
    return;
  }
  if (msg.type === "scheduler-wake") {
    log("info", `manual run wake requested automation=${msg.automationId}`);
    loop.requestTick();
  }
});

async function main(): Promise<void> {
  await loop.start();
  // 资源遥测：60 秒自采一次 CPU / 内存发给 main（heap 只有本进程读得到）。
  resourceTelemetry = startSchedulerResourceTelemetry({
    postMessage: (message) => parentPort?.postMessage(message),
  });
}

void main().catch((error) => {
  log(
    "error",
    `scheduler bootstrap failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
