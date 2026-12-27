import { SEARCH_PLUGINS_TOOL_NAME, SUGGEST_PLUGIN_INSTALL_TOOL_NAME } from "@zcode/contracts";
import { isAllowedInReadOnlyCoordinationDelegation } from "../../tool/coordination/member-boundary.js";
import {
  COORD_ADVISORY_FORBIDDEN_TOOL_NAMES,
  COORD_LEADER_EXECUTION_TOOL_NAMES,
  COORD_TOOL_NAMES,
} from "../../tool/coordination/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  AUTOMATION_MUTATION_TOOL_NAMES,
  AUTOMATION_SELF_PAUSE_TOOL_NAME,
  OFF_PEAK_MUTATION_TOOL_NAMES,
  isAutomationMutationRestrictedTurn,
  isOffPeakCreateRestrictedTurn,
  type RegularTurnLoopState,
} from "./turn-loop-state.js";

export function getTurnTools(runtime: AgentRuntimeInternal, state: RegularTurnLoopState) {
  const disallowed = buildTurnDisallowedTools(runtime, state);
  if (state.automationCreateLimitReached) return [];
  const tools = runtime.getTools(state.model);
  const coordinationState = runtime.coordinationLeaderStateCache;
  // H1：成员只读委派轮与 call-runner 用同一判定源（explicit capability + fail-closed），
  // 只保留 Coord* 与显式声明只读委派能力的工具，避免模型看到必然被拒的按钮。
  const memberReadOnlyTurn =
    state.coordinationDelegationTurn === true &&
    coordinationState?.isLeader !== true &&
    coordinationState?.memberExecution !== "isolated";
  return tools.filter((tool) => {
    if (disallowed?.has(tool.name)) return false;
    if (
      memberReadOnlyTurn &&
      !COORD_TOOL_NAMES.has(tool.name) &&
      !isAllowedInReadOnlyCoordinationDelegation(runtime.getToolRegistry().getMetadata(tool.name))
    ) {
      return false;
    }
    return true;
  });
}

function buildTurnDisallowedTools(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
): Set<string> | null {
  const tools = new Set(state.toolDisallowlist ?? []);
  // Coord* 只在已确认是组长的会话里曝光；bridge 未 resolve 或身份变更时按 fail-closed 隐藏。
  if (runtime.coordinationLeaderStateCache?.isLeader !== true) {
    for (const toolName of COORD_TOOL_NAMES) {
      tools.add(toolName);
    }
  } else {
    if (runtime.coordinationLeaderStateCache.advisoryOnly === true) {
      // advisory 组只保留只读、回执与升级人类；隐藏派发/改成员类写工具，避免模型看到不可用按钮。
      for (const toolName of COORD_ADVISORY_FORBIDDEN_TOOL_NAMES) {
        tools.add(toolName);
      }
    }
    if (
      runtime.coordinationLeaderStateCache.advisoryOnly === true ||
      runtime.coordinationLeaderStateCache.executionAvailable !== true
    ) {
      // C 阶段：隔离执行不可用（或 advisory 组）时隐藏本地执行/写工具，只保留协调按钮与只读文件工具。
      for (const toolName of COORD_LEADER_EXECUTION_TOOL_NAMES) {
        tools.add(toolName);
      }
    } else if (runtime.coordinationLeaderStateCache.leaderCommandViaHost !== true) {
      // D 阶段握手：旧 Host 不支持组长命令经隔离端口执行时只隐藏 Bash，Write/Edit/ApplyPatch 仍受副本护栏约束。
      tools.add("Bash");
    }
  }
  // 同一 runtime 上可交替收到新端与旧端输入；端口存在只表示可执行，不代表本轮可以曝光卡片。
  if (!state.pluginDiscoveryUi) {
    tools.add(SEARCH_PLUGINS_TOOL_NAME);
    tools.add(SUGGEST_PLUGIN_INSTALL_TOOL_NAME);
  }
  if (isAutomationMutationRestrictedTurn(state)) {
    // 修复原因：定时任务执行轮只应运行任务 prompt，不能反过来管理自己的定义。
    // 保留 CronList 供只读查询；所有 mutation 在 provider 请求边界统一隐藏。
    for (const toolName of AUTOMATION_MUTATION_TOOL_NAMES) {
      tools.add(toolName);
    }
  }
  if (!state.automationId?.trim()) {
    // CronPauseSelf 的唯一目标是 Host 准入注入的本轮 automationId；普通用户轮、
    // 只有 denylist / queryId 兜底信号的轮都没有可暂停的任务，必须在 provider 边界隐藏。
    // 不并入 AUTOMATION_MUTATION_TOOL_NAMES：那组是“执行轮隐藏”，这里是“非执行轮隐藏”。
    tools.add(AUTOMATION_SELF_PAUSE_TOOL_NAME);
  }
  if (isOffPeakCreateRestrictedTurn(state)) {
    // D49：闲时执行轮禁止再创建闲时任务（免费池自我放大）；OffPeakList 只读保留。
    // 注意 automation 执行轮不进此分支——cron turn 按 D49-3 放行 OffPeakCreate。
    for (const toolName of OFF_PEAK_MUTATION_TOOL_NAMES) {
      tools.add(toolName);
    }
  }
  return tools.size > 0 ? tools : null;
}
