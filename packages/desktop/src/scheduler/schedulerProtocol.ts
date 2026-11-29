// scheduler(utilityProcess) ↔ main 的控制消息协议。两端都在 Electron 侧，走 parentPort.postMessage。
// 与 host↔main 的 CronRun/CronRunResult(见 @zcode/shared channels + validation)不同：
// 这层是 main 与「常驻 cron scheduler 进程」之间的私有通道；main 收到派发请求后再翻译成 CronRun 转发给 host。
import type { ModelSelection, NodeSelfResourceSample } from "@zcode/shared";

/** scheduler → main */
export type SchedulerToMainMessage =
  | {
      type: "cron-dispatch-request";
      automationId: string;
      runId: string;
      prompt: string;
      targetTaskId?: string;
      /** 会话持续目标描述：触发时顺带向目标会话发 session/goal set。 */
      objective?: string;
      /** 执行截止（墙钟毫秒）：作为目标会话 endAtMs 落库。 */
      deadlineMs?: number;
      modelSelection?: ModelSelection;
      mode?: string;
      workspacePath: string;
      workspaceIdentity?: string;
      projectId?: string | null;
      hostId?: string;
      additionalDirectories?: string[];
    }
  | {
      // 派发前预检（spec automation-start-plan-window-dispatch.md D3）：scheduler 进程没有
      // IModelSelectionService，经 main 转发给目标 window host，用 host 侧 repo + 服务解析
      // 模型权益；defer 时循环在建 run 行之前顺延，Start Plan 待生效不再按失败退避。
      type: "automation-preflight-request";
      preflightId: string;
      automationId: string;
      workspacePath: string;
      workspaceIdentity?: string;
      hostId?: string;
      modelSelection?: ModelSelection;
    }
  | {
      // 闲时任务派发：与 cron 消息对独立。首跑不带 conversationId/sessionId，
      // host createTask 新建 session；续跑/中断恢复带上两者 resume 同一会话。
      type: "offpeak-dispatch-request";
      offPeakTaskId: string;
      prompt: string;
      permissionMode: string;
      modelSelection: ModelSelection;
      conversationId?: string;
      sessionId?: string;
      serverTicketId?: string;
      workspacePath: string;
      workspaceIdentity?: string;
      projectId?: string | null;
      hostId?: string;
      additionalDirectories?: string[];
    }
  | {
      type: "scheduler-log";
      level: "info" | "warn" | "error";
      message: string;
    }
  | {
      // 闲时任务 running 计数变化 → main 据此 + keepAwakeWhileRunning 设置
      // 决定是否开 powerSaveBlocker。每次 tick 后上报当前值（幂等）。
      type: "offpeak-active-count";
      count: number;
    }
  | {
      // scheduler 进程每 60 秒的自采样本。
      // main 只取其中的 heap 作 scheduler 角色事件的 heap 维度，CPU 与 RSS 仍以 getAppMetrics 为准。
      type: "scheduler-resource-sample";
      sample: NodeSelfResourceSample;
    };

/** main → scheduler */
export type MainToSchedulerMessage =
  | {
      type: "cron-dispatch-result";
      runId: string;
      ok: boolean;
      taskId?: string;
      sessionId?: string;
      error?: string;
      failureKind?: "transient" | "permanent";
    }
  | {
      // 预检结果（ok / defer / transient / permanent 三态），按 preflightId 配对；
      // 没有配对项的迟到回报直接丢弃（幂等）。
      type: "automation-preflight-result";
      preflightId: string;
      ok: true;
      selection: ModelSelection;
    }
  | {
      type: "automation-preflight-result";
      preflightId: string;
      ok: false;
      kind: "defer";
      /** Unix 秒，与 AccountProviderState.effectiveAt 同单位。 */
      effectiveAt: number;
      reason: string;
    }
  | {
      type: "automation-preflight-result";
      preflightId: string;
      ok: false;
      kind: "transient" | "permanent";
      error: string;
    }
  | {
      // 闲时任务派发结果；迟到结果仅凭 offPeakTaskId 结算（无 inFlight 上下文也可，幂等）。
      type: "offpeak-dispatch-result";
      offPeakTaskId: string;
      ok: boolean;
      lifecycleManaged?: true;
      conversationId?: string;
      sessionId?: string;
      error?: string;
      failureKind?: "transient" | "permanent";
    }
  | {
      // main 在退出前通知 scheduler 优雅收尾（释放认领、关库）。
      type: "scheduler-dispose";
    }
  | {
      // manual run 已提交，立即触发一次 tick；automationId 仅用于日志关联。
      type: "scheduler-wake";
      automationId: string;
    };
