import type { ConversationRow } from "@zcode/shared/zcode-protocol-v4";

/**
 * 会话模型「已切换、尚未落定」的输入框弱提示状态。
 *
 * 事实源是 core runtime 的 `pendingModelChangeTimeline`：`switchModelConfig` 命令把会话
 * 选型立即切到新模型并记录 pending；直到下一轮 turn 开头
 * （`persistPendingModelChangeTimeline`，含「意图=事实」校验）才落成 modelChange 分隔条。
 * 这段时间里工具栏只显示新选型，用户看不出会话原来用的模型——本状态在渲染端镜像
 * pending：保留切换前的原模型，并提供一键撤回。
 */
export interface PendingModelSwitchHintState {
  /** 切换前的会话模型；链式切换时始终保留第一次切换前的原模型（对齐 runtime）。 */
  from: { provider: string; model: string };
  /** 撤回时恢复的原能力档位；缺节省由模型目录补默认档。 */
  fromThought?: string;
  /** 用户当前选中的目标模型。 */
  to: { provider: string; model: string };
  /** 目标模型的展示标签（含 provider 前缀/套餐标记），由调用方按当前目录格式化。 */
  toLabel: string;
  /** 记录提示时的会话尾行 rowId；之后窗口出现匹配的 modelChange 分隔条即视为落定。 */
  baselineRowId: number;
}

export function recordPendingModelSwitchHint(
  current: PendingModelSwitchHintState | null,
  input: {
    from: { provider: string; model: string } | null;
    fromThought?: string;
    to: { provider: string; model: string };
    toLabel: string;
    baselineRowId: number;
  },
): PendingModelSwitchHintState | null {
  // 已有提示时保留第一次切换前的 from：B→C 链式切换只把目标更新为 C，
  // 撤回仍然回到 A（与 runtime `recordPendingModelChange` 的 `existing?.fromModel ?? from` 同语义）。
  const from = current?.from ?? input.from;
  const fromThought = current ? current.fromThought : input.fromThought;
  // 会话从未持有模型（无从撤回）时不生成提示。
  if (!from || !from.provider || !from.model) return null;
  // 目标回到原模型 = 切换被用户自行撤销，提示消失（与 runtime pending 清除同语义）。
  if (from.provider === input.to.provider && from.model === input.to.model) return null;
  return {
    from,
    fromThought,
    to: input.to,
    toLabel: input.toLabel,
    baselineRowId: input.baselineRowId,
  };
}

/**
 * 切换落定的渲染端证据：runtime 已把 modelChange 分隔条写进新轮。
 * 只认基线之后、目标身份完全匹配的分隔条——冷历史里的旧切换记录或切到别的模型的
 * 标记都不能误清当前提示。
 */
export function isPendingModelSwitchLanded(
  hint: PendingModelSwitchHintState | null,
  window: readonly ConversationRow[] | undefined,
): boolean {
  if (!hint || !window || window.length === 0) return false;
  return window.some(
    (row) =>
      row.kind === "timelineMarker" &&
      row.marker.type === "modelChange" &&
      row.marker.toProvider === hint.to.provider &&
      row.marker.toModel === hint.to.model &&
      row.rowId > hint.baselineRowId,
  );
}
