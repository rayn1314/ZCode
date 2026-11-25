import { isSubagentDispatchToolName } from "../tool/compat.js";

/**
 * 中断 tool part 的模型面文案：Agent 派发工具带句柄与条件式续跑判据，其余逐字节不变。
 *
 * 句柄取不到（旧会话没有 lifecycle entry、宿主无持久化、`subagentHandles` 缺席）时返回
 * undefined，由调用方退回泛化文案——不猜、不编 id。`Task` 是 `Agent` 的兼容别名，判据复用
 * `isSubagentDispatchToolName` 以免两处各写一份工具名清单后静默漂移。
 *
 * 从 session-history-hydrator.ts 抽出：该文件已顶到 800 行上限，这段是纯映射、不依赖实现细节。
 */
export const INTERRUPTED_TOOL_RESULT = "[Tool execution was interrupted before resume]";

export function interruptedSubagentToolResult(
  callID: string,
  toolName: string,
  subagentHandles: ReadonlyMap<string, string> | undefined,
): string | undefined {
  if (!subagentHandles || subagentHandles.size === 0) return undefined;
  if (!isSubagentDispatchToolName(toolName)) return undefined;
  const agentId = subagentHandles.get(callID);
  if (agentId === undefined) return undefined;
  return (
    `${INTERRUPTED_TOOL_RESULT} This interrupted an Agent dispatch. ` +
    `Resume that subagent with SendMessage with to: '${agentId}' if it had already done work worth keeping — ` +
    `say what it already covered, what is still missing, and what not to redo. ` +
    `If it had done nothing worth keeping, dispatch a fresh agent with a narrower scope instead.`
  );
}
