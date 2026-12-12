import type { ModelSelection } from "@zcode/shared/model-selection";
import { submissionModeSchema, type SubmissionMode } from "@zcode/shared/zcode-protocol-v4";
import type { ModelSelectionView } from "@zcode/services";
import {
  acceptComposerRecentReceipt,
  isSelectionInView,
  prepareComposerRecentReceipt,
  readComposerRecent,
} from "@/lib/composerRecent.js";
import { encodeCustomModelValue } from "@/lib/zcodeCustomModelValue.js";
import type { ComposerScope } from "@/v4/composer/composerDraftStore.js";
import { completeAutomationModelSelection } from "./automationAgentConfigOptions.js";

interface RecentStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface AutomationRecentChoice {
  mode?: SubmissionMode;
  modelValue?: string;
  reasoningLevel?: string;
}

/**
 * 把新建对话的最近选择读成定时任务表单可直接消费的默认值。
 * 目标项目 scope 没有记录时回退未归属项目 scope（对话里常没有 draftProjectId）；
 * 只读不写，不破坏 scope 隔离。
 */
export function readAutomationRecentChoice(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  scope: ComposerScope;
  view: ModelSelectionView | null;
  storage?: RecentStorage | null;
}): AutomationRecentChoice {
  const storage = params.storage === undefined ? undefined : params.storage;
  const read = (scope: ComposerScope) =>
    readComposerRecent(params.workspacePath, params.workspaceIdentity, storage, scope);
  const recent = read(params.scope) ?? read({ ...params.scope, projectId: null });
  if (!recent) return {};

  const choice: AutomationRecentChoice = {};
  if (recent.mode) {
    // 定时任务无人值守，plan 模式需要交互审批；与新建任务草稿同一回落规则。
    choice.mode = recent.mode === "plan" ? "build" : recent.mode;
  }
  if (params.view && recent.modelSelection) {
    const selection = resolveRecentModelSelection(params.view, recent.modelSelection);
    if (selection) {
      choice.modelValue = encodeCustomModelValue(selection.providerId, selection.modelId);
      choice.reasoningLevel = selection.options?.reasoningLevel ?? "";
    }
  }
  return choice;
}

function resolveRecentModelSelection(
  view: ModelSelectionView,
  recent: ModelSelection,
): ModelSelection | undefined {
  if (isSelectionInView(view, recent)) return recent;
  // 自动化专用补全覆盖预约期 Start Plan；共享 completeNewModelSelection 会把预约模型判为失效。
  return completeAutomationModelSelection(view, recent);
}

/** 新建定时任务成功后写回同一份 composerRecent；编辑态不得调用。 */
export function rememberAutomationRecentChoice(params: {
  scope: ComposerScope;
  mode: string | undefined;
  modelSelection: ModelSelection | undefined | null;
  storage?: RecentStorage | null;
}): void {
  const mode = submissionModeSchema.safeParse(params.mode);
  if (!mode.success || !params.modelSelection) return;
  const receipt = prepareComposerRecentReceipt(params.scope, {
    mode: mode.data,
    modelSelection: params.modelSelection,
  });
  acceptComposerRecentReceipt(receipt, params.storage === undefined ? undefined : params.storage);
}
