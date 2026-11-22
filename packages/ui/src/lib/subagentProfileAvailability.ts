// 「哪些子智能体 profile 提供模型覆盖入口」这一条产品规则的单一定义。
// 设置页（环境级覆盖）与单会话「子智能体配置」弹窗（会话级覆盖）必须渲染同一批行，
// 否则用户会在两个入口看到互相矛盾的可配置范围。
import type { AgentSummary, AgentsListResult, BuiltInSubagentName } from "@zcode/shared";

/**
 * 设置页 / 会话弹窗共用的列表投影：插件 agent 同时有规范名称与裸名称别名，
 * 按已安装资源展示必须改用 `pluginAgents`（一文件一条），否则会出现重复行。
 */
export function projectSettingsSubagents(result: AgentsListResult): AgentSummary[] {
  return [...result.agents.filter((agent) => agent.source !== "plugin"), ...result.pluginAgents];
}

export function isBuiltInAgent(agent: Pick<AgentSummary, "scope" | "source">): boolean {
  return agent.scope === "built-in" || agent.source === "built-in";
}

export function getBuiltInSubagentName(
  agent: Pick<AgentSummary, "scope" | "source" | "name">,
): BuiltInSubagentName | null {
  if (!isBuiltInAgent(agent)) {
    return null;
  }
  return agent.name === "general-purpose" || agent.name === "Explore" ? agent.name : null;
}

/**
 * 内置 general-purpose / Explore 与插件 agent 都是只读 profile，配置入口统一为行内
 * model / effort 覆盖控件；插件 md 属于插件安装目录，升级会覆写，所以不能像 user agent 那样改文件。
 */
export function supportsModelOverride(
  agent: Pick<AgentSummary, "scope" | "source" | "name">,
): boolean {
  return getBuiltInSubagentName(agent) !== null || agent.source === "plugin";
}
