import { useMemo } from "react";
import { resolveWorkspaceKey, type ZCodeSessionGoalListEntry } from "@zcode/shared";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useAutomationProjectOptions } from "@/hooks/useAutomationProjectOptions.js";
import { workspaceLabelFromPath } from "./goalDisplay.js";
import { Field } from "./GoalFormField.js";

/** 目标任务项目：新建时可选（仅当前窗口已打开且可用的本地项目，含“无项目会话”）。 */
export interface GoalProjectSelection {
  workspacePath: string;
  workspaceIdentity?: string;
  label: string;
}

/** 会话选择器的触发框高度：与仓库其它表单保持一致。 */
const SELECT_TRIGGER_CLASSNAME = "h-9";

/**
 * 项目候选的选择键：身份优先、路径兜底。
 * goal 创建必须把 identity 一起带下去（远端目标不能只靠路径），所以这里不能用裸 path 作 key ——
 * 同一路径在「本机 / 远端」下是两个完全不同的目标。
 */
export function resolveGoalProjectSelectionKey(
  selection: Pick<GoalProjectSelection, "workspacePath" | "workspaceIdentity">,
): string {
  return resolveWorkspaceKey(selection);
}

/**
 * 目标任务项目选择器：仅新建时可改；编辑时锁定为目标所属项目（跨项目全局列表里
 * 条目可能不属于当前工作区），只读展示。
 */
export function GoalProjectField({
  editing,
  workspacePath,
  workspaceIdentity,
  value,
  onValueChange,
}: {
  editing: ZCodeSessionGoalListEntry | null;
  workspacePath: string;
  /** 当前工作区的远端身份；选中「当前工作区」这一项时必须原样带下去。 */
  workspaceIdentity?: string;
  /** 当前选中的项目（新建态受控值，含 identity）。 */
  value: GoalProjectSelection;
  onValueChange: (selection: GoalProjectSelection) => void;
}) {
  const { intl } = useZCodeIntl();

  // 候选 = 当前窗口已打开的可用本地项目（与自动化创建同源）；若当前工作区不在
  // 候选中（如远端 WSL tab），把当前工作区自身并入作为默认项（label 用 basename）。
  // 注意：这里刻意只用本机项目候选 —— goal 是本机/目标二选一的执行事实，远端项目
  // 由「当前工作区」这一项承载身份，不额外列出其它远端项目。
  const localProjectOptions = useAutomationProjectOptions();
  const options = useMemo<GoalProjectSelection[]>(() => {
    const base = localProjectOptions
      .filter((option) => option.workspacePath)
      .map((option) => ({
        workspacePath: option.workspacePath,
        ...(option.workspaceIdentity ? { workspaceIdentity: option.workspaceIdentity } : {}),
        label: option.label,
      }));
    const currentKey = resolveGoalProjectSelectionKey({ workspacePath, workspaceIdentity });
    const hasCurrent = base.some(
      (candidate) => resolveGoalProjectSelectionKey(candidate) === currentKey,
    );
    if (hasCurrent) return base;
    return [
      ...base,
      {
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        label: workspaceLabelFromPath(workspacePath),
      },
    ];
  }, [localProjectOptions, workspaceIdentity, workspacePath]);

  if (editing) {
    return (
      <Field
        label={intl.formatMessage({ id: "goals.form.project" })}
        hint={intl.formatMessage({ id: "goals.form.projectLockedHint" })}
      >
        <div className="text-ui-base leading-5 text-foreground-subtle">
          {workspaceLabelFromPath(editing.workspacePath)}
        </div>
      </Field>
    );
  }

  const valueKey = resolveGoalProjectSelectionKey(value);
  return (
    <Field label={intl.formatMessage({ id: "goals.form.project" })} htmlFor="goal-project">
      <Select
        value={valueKey}
        onValueChange={(nextKey) => {
          const selected = options.find(
            (candidate) => resolveGoalProjectSelectionKey(candidate) === nextKey,
          );
          // 选择器只提供候选内的值；找不到就保持原选择，不制造无身份的假目标。
          if (selected) onValueChange(selected);
        }}
      >
        <SelectTrigger
          id="goal-project"
          className={cn(SELECT_TRIGGER_CLASSNAME, "w-full max-w-md")}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => {
            const optionKey = resolveGoalProjectSelectionKey(option);
            return (
              <SelectItem key={optionKey} value={optionKey}>
                {option.label}
              </SelectItem>
            );
          })}
        </SelectContent>
      </Select>
    </Field>
  );
}
