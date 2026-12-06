// @vitest-environment node
//
// ListAgents 卡的结果读取契约。
//
// 根因回归：v4 wire 上 toolCall.output 是 formatModelContent 的 `<agents>` XML 投影，
// 渲染器原来只做 JSON 探针 → 解析必然失败 → 卡片显示「没有正在运行的子智能体」，
// 而同一界面底部的「活跃 1」读的是另一条投影，于是两者互相打脸。
//
// 这里钉住三条：display 通道优先、legacy JSON 兜底、读不懂返回 null（交给 fallback 摊开
// 原文，绝不冒充空列表）。

import { describe, expect, it } from "vitest";
import { readListAgentsResult } from "../src/ToolCallBlocks/renderers/list-agents.js";
import type { ToolCallBlockRenderContext } from "../src/ToolCallBlocks/shared.js";

type ToolCall = ToolCallBlockRenderContext["toolCallNode"]["toolCall"];

function toolCall(overrides: Partial<ToolCall>): ToolCall {
  return {
    toolId: "call_list_agents",
    kind: "ListAgents",
    toolName: "ListAgents",
    status: "completed",
    ...overrides,
  } as ToolCall;
}

const LIVE_AGENT = {
  agentId: "agent_live",
  childSessionId: "sess_subagent_agent_live",
  agentType: "coder",
  description: "修复子代理生命周期竞态",
  status: "running" as const,
  isBackgrounded: true,
  startedAt: 1_791_000_000_000,
  source: "live" as const,
};

describe("readListAgentsResult", () => {
  it("reads the display channel even when output.text is the model-facing XML", () => {
    const result = readListAgentsResult(
      toolCall({
        // v4 的真实形态：output.text 是 XML，JSON 探针对它永不命中。
        output: '<agents count="1">\n<agent id="agent_live" /></agents>',
        raw: {
          rawOutput: '<agents count="1">\n<agent id="agent_live" /></agents>',
          display: { kind: "list_agents", agents: [LIVE_AGENT] },
        },
      }),
    );

    expect(result).not.toBeNull();
    expect(result?.agents).toEqual([
      {
        agentId: "agent_live",
        childSessionId: "sess_subagent_agent_live",
        agentType: "coder",
        description: "修复子代理生命周期竞态",
        status: "running",
      },
    ]);
    expect(result?.historyUnavailable).toBe(false);
    expect(result?.truncated).toBe(false);
  });

  it("keeps an empty display list as an empty list, not as unreadable", () => {
    const result = readListAgentsResult(
      toolCall({
        output: '<agents count="0">\nNo subagents from this session are ...\n</agents>',
        raw: { display: { kind: "list_agents", agents: [] } },
      }),
    );

    // 空数组 → 卡画「本会话还没有派出过子代理」；null 会画 fallback，两者必须可分辨。
    expect(result).toEqual({ agents: [], historyUnavailable: false, truncated: false });
  });

  it("surfaces historyUnavailable and truncated from the display payload", () => {
    const result = readListAgentsResult(
      toolCall({
        output: '<agents count="1" history_unavailable="true">',
        raw: {
          display: {
            kind: "list_agents",
            agents: [LIVE_AGENT],
            historyUnavailable: true,
            truncated: true,
          },
        },
      }),
    );

    expect(result?.historyUnavailable).toBe(true);
    expect(result?.truncated).toBe(true);
  });

  it("falls back to legacy JSON for sessions persisted before the display channel", () => {
    const result = readListAgentsResult(
      toolCall({
        output: JSON.stringify({
          agents: [
            {
              agentId: "agent_old",
              childSessionId: "sess_subagent_agent_old",
              agentType: "Explore",
              description: "追踪子代理失败消失链路",
              status: "completed",
            },
          ],
        }),
      }),
    );

    expect(result?.agents).toHaveLength(1);
    expect(result?.agents[0]?.agentId).toBe("agent_old");
  });

  it("returns null when nothing is readable so the card can fall back honestly", () => {
    // 只有 XML、没有 display，也没有可解析的 JSON：这一路必须回 null。
    // 把它画成空列表就是本次 bug 本身——「读不懂」冒充「没有」。
    expect(
      readListAgentsResult(
        toolCall({
          output: '<agents count="2">\n<agent id="agent_hidden" />\n</agents>',
          raw: { rawOutput: '<agents count="2">' },
        }),
      ),
    ).toBeNull();
  });
});
