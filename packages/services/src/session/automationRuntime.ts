// 云机（standalone-server）的定时任务运行时：进程内装配调度循环 + 共享派发实现。
// 桌面侧循环仍由 scheduler utility process 装配；本模块只在没有桌面宿主的常驻 Server 上使用，
// 两者不会在同一进程内同时存在（spec automation-remote-ownership.md D2/D4）。
import type { ModelSelection, ZCodeAutomation } from "@zcode/shared";
import { IModelSelectionService } from "#src/model-provider/providerFacadeServices.js";
import type { AutomationRepo, ClaimedManualAutomationRun } from "#src/session/automationRepo.js";
import {
  disposeAutomationRunSubscriptions,
  dispatchAutomationRun,
  type AutomationDispatchServices,
  type AutomationRunDispatchRequest,
} from "#src/session/automationRunDispatch.js";
import { settleManualDispatchFailureBestEffort } from "#src/session/automationRunLifecycle.js";
import {
  classifyAutomationDispatchFailure,
  resolveAutomationDispatchEntitlement,
} from "#src/session/automationModelSelection.js";
import {
  createAutomationSchedulerLoop,
  type AutomationDispatchRequest,
} from "#src/session/automationSchedulerLoop.js";

/** 运行时日志比派发器宽一档：循环的启动/跳过类事件是 info，派发只记 warn/error。 */
export type AutomationRuntimeLog = (
  level: "info" | "warn" | "error",
  message: string,
  error?: unknown,
) => void;

export type AutomationManualDispatchParams = ClaimedManualAutomationRun;

export interface ServerAutomationRuntime {
  /** 就绪 → 首轮 tick → 轮询；库不可用只记 error，不阻塞 Core ready。幂等。 */
  start(): Promise<void>;
  /** 停轮询、释放在途认领、停终态订阅；repo 归 agent service 所有，不在这里关闭。幂等。 */
  dispose(): Promise<void>;
  /**
   * 「立即运行」：调用方（agent service）已用 single-flight 认领并写好 manual run，
   * 这里只负责派发与回写——再次认领会必然拿到 null（此时 running=1）。
   */
  runNow(params: AutomationManualDispatchParams): Promise<void>;
}

/**
 * 失败分类（单源在 automationModelSelection）：模型/凭据/配置不可用是确定性失败，重试只会
 * 空耗 ticket；其余（目标会话未激活、服务未就绪、库忙）都按可恢复处理，交回循环退避重试。
 */
function classifyDispatchFailure(error: unknown): "transient" | "permanent" {
  return classifyAutomationDispatchFailure(error);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * automation 行 → 派发请求。manual 与桌面路径一致：不写 goal（objective/deadline 不传），
 * 由调用方决定是否启用会话目标。
 */
function toDispatchRequest(params: {
  automation: ZCodeAutomation;
  runId: string;
  modelSelection?: ModelSelection;
  includeGoalFields: boolean;
}): AutomationRunDispatchRequest {
  const { automation } = params;
  return {
    automationId: automation.automationId,
    runId: params.runId,
    prompt: automation.prompt,
    ...(params.includeGoalFields && automation.objective !== undefined
      ? { objective: automation.objective }
      : {}),
    ...(params.includeGoalFields && automation.deadlineMs !== undefined
      ? { deadlineMs: automation.deadlineMs }
      : {}),
    ...(automation.targetTaskId ? { targetTaskId: automation.targetTaskId } : {}),
    ...(params.modelSelection ? { modelSelection: params.modelSelection } : {}),
    ...(automation.mode ? { mode: automation.mode } : {}),
    workspacePath: automation.workspacePath,
    ...(automation.workspaceIdentity ? { workspaceIdentity: automation.workspaceIdentity } : {}),
    ...(automation.projectId !== undefined ? { projectId: automation.projectId } : {}),
    ...(automation.hostId ? { hostId: automation.hostId } : {}),
    ...(automation.additionalDirectories
      ? { additionalDirectories: automation.additionalDirectories }
      : {}),
  };
}

export function createServerAutomationRuntime(deps: {
  /** 本进程 ServiceCollection 的按需取用面；服务在模块构造后才注册，必须每次现取。 */
  services: AutomationDispatchServices;
  repo: AutomationRepo;
  log: AutomationRuntimeLog;
}): ServerAutomationRuntime {
  let disposed = false;
  const logWarn = (message: string, error: unknown) => deps.log("warn", message, error);

  const loop = createAutomationSchedulerLoop({
    automationRepo: deps.repo,
    // 云机不跑闲时任务：不传 offPeakRepo，循环整体跳过 off-peak 认领与恢复（D4）。
    executor: {
      // 云机通道的预检：本进程内直连 IModelSelectionService，不经 RPC（spec D3）。
      async preflightAutomation(request) {
        const modelSelectionService = deps.services.getOptional(IModelSelectionService);
        if (!modelSelectionService) {
          // 宿主服务未就绪与派发路径同一口径：transient 退避重试。
          return {
            ok: false as const,
            kind: "transient" as const,
            error: "目标 Host Model Selection service is not initialized.",
          };
        }
        return resolveAutomationDispatchEntitlement({
          automationId: request.automation.automationId,
          workspaceKey: request.automation.workspaceKey,
          ...(request.modelSelection ? { modelSelection: request.modelSelection } : {}),
          repo: deps.repo,
          modelSelectionService,
        });
      },
      async dispatchAutomation(request: AutomationDispatchRequest) {
        try {
          const dispatched = await dispatchAutomationRun({
            services: deps.services,
            repo: deps.repo,
            request: toDispatchRequest({
              automation: request.automation,
              runId: request.runId,
              ...(request.modelSelection ? { modelSelection: request.modelSelection } : {}),
              includeGoalFields: true,
            }),
            log: deps.log,
          });
          return { ok: true as const, sessionId: dispatched.sessionId };
        } catch (error) {
          return {
            ok: false as const,
            error: errorMessage(error),
            failureKind: classifyDispatchFailure(error),
          };
        }
      },
    },
    log: (level, message) => deps.log(level, message),
  });

  return {
    async start(): Promise<void> {
      if (disposed) return;
      try {
        await loop.start();
      } catch (error) {
        // 库不可用等启动失败不能阻塞 Core ready；循环保持未 ready，下次显式 start 可重试。
        deps.log("error", `automation scheduler start failed: ${errorMessage(error)}`, error);
      }
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      try {
        await loop.dispose();
      } catch (error) {
        deps.log("warn", `automation scheduler dispose failed: ${errorMessage(error)}`, error);
      }
      disposeAutomationRunSubscriptions();
    },

    async runNow(params: AutomationManualDispatchParams) {
      const manualModelSelection = params.run.modelSelection ?? params.automation.modelSelection;
      let dispatched: Awaited<ReturnType<typeof dispatchAutomationRun>>;
      try {
        dispatched = await dispatchAutomationRun({
          services: deps.services,
          repo: deps.repo,
          request: toDispatchRequest({
            automation: params.automation,
            runId: params.run.runId,
            ...(manualModelSelection ? { modelSelection: manualModelSelection } : {}),
            includeGoalFields: false,
          }),
          log: deps.log,
        });
      } catch (error) {
        await settleManualDispatchFailureBestEffort({
          repo: deps.repo,
          automationId: params.automation.automationId,
          runId: params.run.runId,
          workspaceKey: params.automation.workspaceKey,
          scheduledAt: params.run.scheduledAt ?? null,
          trigger: "manual",
          dispatchError: error,
          logWarn,
        });
        throw error;
      }

      try {
        await deps.repo.markManualRunDispatched({
          runId: params.run.runId,
          sessionId: dispatched.sessionId,
          dispatchedAt: Date.now(),
        });
      } catch (error) {
        // prompt 已经 accepted/queued，台账回写失败不能伪装成派发失败；真实终态由订阅收口。
        deps.log(
          "warn",
          `回写 manual automation dispatched 状态与运行次数失败 automation=${params.automation.automationId} runId=${params.run.runId}`,
          error,
        );
      }
    },
  };
}
