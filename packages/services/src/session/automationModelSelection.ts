import type { ModelSelection } from "@zcode/shared";
import type { AutomationRepo } from "#src/session/automationRepo.js";
import type { IModelSelectionService } from "#src/model-provider/providerFacadeServices.js";
import { AutomationModelEffectiveLaterError } from "#src/session/automationErrors.js";

/** 在 Automation Select 转为一次 Submission 的边界固定模型身份。 */
export async function resolveAutomationSubmissionModelSelection(params: {
  selection?: ModelSelection;
  fixedSelection?: ModelSelection;
  readSelection?: () => Promise<ModelSelection | undefined>;
  modelSelectionService: Pick<IModelSelectionService, "getView">;
}): Promise<ModelSelection> {
  // 已固定 run 是执行事实；重试不能重新对应账号，更不能被当前读取失败改变。
  if (params.fixedSelection) return params.fixedSelection;
  // Scheduler 的快照可能早于 Host 单向导入；首次执行用持久层校验后的新版意图。
  const selection = params.readSelection ? await params.readSelection() : params.selection;
  if (selection) {
    const view = await params.modelSelectionService.getView({ selection });
    if (view.selectionIssue === "start-plan-effective-later") {
      // 手动立即运行等真正派发路径命中尚未生效的 Start Plan：抛携带生效时间的可展示错误，
      // 调用方（manual 台账 / UI）按现有失败路径结算，不改 retry_at / next_run_at（spec D5）。
      throw new AutomationModelEffectiveLaterError(view.effectiveAt);
    }
    if (view.selectionIssue || !view.effectiveSelection?.options?.reasoningLevel) {
      throw new Error("Automation 模型选择不可用，请重新选择模型与思考档位");
    }
    return view.effectiveSelection;
  }

  const preferredSelection = (await params.modelSelectionService.getView()).preferredSelection;
  if (!preferredSelection?.options?.reasoningLevel) {
    throw new Error("Automation 无法从目标 Host 解析首选模型");
  }
  return preferredSelection;
}

/**
 * 预检结果三态（spec automation-start-plan-window-dispatch.md D3）：
 * - defer：Start Plan 尚未生效且生效时刻可信，等待型任务应顺延到 effectiveAt（Unix 秒）再派发；
 * - permanent：确定性失败（模型/provider 不存在、读取损坏等），重试不会自愈；
 * - transient：传输/超时/宿主暂不可用，按既有退避重试。
 */
export type AutomationDispatchEntitlement =
  | { ok: true; selection: ModelSelection }
  | { ok: false; kind: "defer"; effectiveAt: number; reason: string }
  | { ok: false; kind: "permanent" | "transient"; error: string };

/**
 * 与派发失败同一口径的确定性失败标记（即 resolveAutomationSubmissionModelSelection 会抛出的
 * 两类配置错误）；预检分类与其余派发路径共用，未命中标记的异常按传输/超时类 transient。
 */
const PERMANENT_DISPATCH_ERROR_MARKERS = [
  "Automation 模型选择不可用",
  "Automation 无法从目标 Host 解析首选模型",
];

export function classifyAutomationDispatchFailure(error: unknown): "transient" | "permanent" {
  const message = error instanceof Error ? error.message : String(error);
  return PERMANENT_DISPATCH_ERROR_MARKERS.some((marker) => message.includes(marker))
    ? "permanent"
    : "transient";
}

function isUsableEffectiveAt(effectiveAt: number | undefined): effectiveAt is number {
  return effectiveAt !== undefined && Number.isFinite(effectiveAt) && effectiveAt > 0;
}

const SELECTION_UNAVAILABLE_ERROR = "Automation 模型选择不可用，请重新选择模型与思考档位";

/**
 * 进程无关的派发预检（spec D3）：在建 run 行之前回答「这份模型选择现在能不能派发」，
 * 把 Start Plan 的「待生效」从失败退避中拆出来。解析口径与真正派发一致：
 * - 选择来源以持久层为准（`repo.getModelSelectionForDispatch`，SQL 显式 null = 跟随 Workspace
 *   返回 undefined，再由本进程取 preferred），不能只看 automation 行上的快照；
 * - 命中 `start-plan-effective-later` 返回 defer，其余选择问题按 permanent；
 * - `getView` 抛错按传输/超时类 transient；持久层读取失败（行不存在 / 选择损坏）按 permanent。
 * 预检只读不写：不修改 automation 状态，defer / 失败由调度循环调仓储完成。
 */
export async function resolveAutomationDispatchEntitlement(params: {
  automationId: string;
  workspaceKey: string;
  /** 调用方（调度循环）携带的选择快照，经 RPC 透传；决策一律以持久层读取为准。 */
  modelSelection?: ModelSelection;
  repo: Pick<AutomationRepo, "getModelSelectionForDispatch">;
  modelSelectionService: Pick<IModelSelectionService, "getView">;
}): Promise<AutomationDispatchEntitlement> {
  let selection: ModelSelection | undefined;
  try {
    selection = await params.repo.getModelSelectionForDispatch(
      params.automationId,
      params.workspaceKey,
    );
  } catch (error) {
    // 损坏/越界读取不能借快照降级成跟随 Workspace：与派发路径同口径按 permanent。
    return { ok: false, kind: "permanent", error: errorMessage(error) };
  }
  if (!selection) {
    // 跟随 Workspace：与派发一致由目标 Host 取 preferred。
    try {
      const view = await params.modelSelectionService.getView();
      if (!view.preferredSelection?.options?.reasoningLevel) {
        return { ok: false, kind: "permanent", error: "Automation 无法从目标 Host 解析首选模型" };
      }
      return { ok: true, selection: view.preferredSelection };
    } catch (error) {
      return {
        ok: false,
        kind: classifyAutomationDispatchFailure(error),
        error: errorMessage(error),
      };
    }
  }
  try {
    const view = await params.modelSelectionService.getView({ selection });
    if (view.selectionIssue === "start-plan-effective-later") {
      // effectiveAt 缺失/非法时不能把「读不到时间」伪装成「等到某时就好」（spec D1 同一约束）。
      if (isUsableEffectiveAt(view.effectiveAt)) {
        return {
          ok: false,
          kind: "defer",
          effectiveAt: view.effectiveAt,
          reason: "start-plan-effective-later",
        };
      }
      return { ok: false, kind: "permanent", error: SELECTION_UNAVAILABLE_ERROR };
    }
    if (view.selectionIssue || !view.effectiveSelection?.options?.reasoningLevel) {
      return { ok: false, kind: "permanent", error: SELECTION_UNAVAILABLE_ERROR };
    }
    return { ok: true, selection: view.effectiveSelection };
  } catch (error) {
    return {
      ok: false,
      kind: classifyAutomationDispatchFailure(error),
      error: errorMessage(error),
    };
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
