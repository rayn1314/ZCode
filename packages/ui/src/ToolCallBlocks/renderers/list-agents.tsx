import { BotIcon } from "lucide-react";
import { useMemo } from "react";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { FallbackToolCallBlock } from "@/ToolCallBlocks/renderers/fallback.js";
import { ToolSnapshotFieldNotice } from "@/ToolCallBlocks/ToolSnapshotFieldNotice.js";
import { readToolResultDisplay } from "@/ToolCallBlocks/toolResultDisplay.js";
import { ToolLayout } from "@/ToolCallBlocks/ToolLayout.js";
import type { ToolCallBlockRenderContext } from "@/ToolCallBlocks/shared.js";

const LIST_AGENTS_TOOL_ICON = <BotIcon className="size-4 shrink-0 text-foreground-subtle" />;

interface ListAgentsRow {
  agentId: string;
  childSessionId: string;
  agentType: string;
  description: string;
  status: string;
}

interface ListAgentsResult {
  agents: ListAgentsRow[];
  /** 历史投影读取失败：此时 agents 只含 live 行，卡上必须说「历史读不到」。 */
  historyUnavailable: boolean;
  truncated: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonCandidate(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

type FormatMessage = (descriptor: { id: string }) => string;

/** 子代理状态优先复用子代理目录已有的状态词表；未知状态原样显示。 */
function statusLabel(status: string, formatMessage: FormatMessage): string {
  const key =
    status === "running"
      ? "subagentDirectory.status.running"
      : status === "completed"
        ? "subagentDirectory.status.success"
        : status === "failed"
          ? "subagentDirectory.status.failed"
          : status === "cancelled" || status === "killed" || status === "stopped"
            ? "subagentDirectory.status.cancelled"
            : status === "lost" || status === "interrupted"
              ? "subagentDirectory.status.lost"
              : undefined;
  return key ? formatMessage({ id: key }) : status;
}

/** legacy JSON 探针：兜老会话与非 v4 宿主；v4 wire 上 output.text 是 XML，永远走不到这里。 */
function readLegacyAgents(
  toolCall: ToolCallBlockRenderContext["toolCallNode"]["toolCall"],
): ListAgentsResult | null {
  const raw = isPlainRecord(toolCall.raw) ? toolCall.raw : null;
  for (const candidate of [toolCall.output, raw?.rawOutput, raw?.output, raw?.result]) {
    const normalized = parseJsonCandidate(candidate);
    if (!isPlainRecord(normalized) || !Array.isArray(normalized.agents)) continue;
    return {
      agents: normalized.agents.flatMap((entry) => {
        if (!isPlainRecord(entry)) return [];
        const agentId = readTrimmedString(entry.agentId);
        const childSessionId = readTrimmedString(entry.childSessionId);
        const description = readTrimmedString(entry.description);
        if (!agentId || !childSessionId || !description) return [];
        return [
          {
            agentId,
            childSessionId,
            description,
            agentType: readTrimmedString(entry.agentType) ?? "",
            status: readTrimmedString(entry.status) ?? "",
          },
        ];
      }),
      historyUnavailable: normalized.historyUnavailable === true,
      truncated: normalized.truncated === true,
    };
  }
  return null;
}

/**
 * 结果读取顺序：**display 通道优先**——v4 wire 上 output.text 是 formatModelContent 的
 * `<agents>` XML 投影，JSON 探针对它永不命中。此前这段解析失败被画成了「没有正在运行的
 * 子智能体」，而同一界面底部「活跃 1」读的是另一条投影，于是卡片与状态栏互相打脸。
 *
 * 一个都读不出来就回 null：**「这个会话没有子代理」与「读不懂这次结果」必须可分辨**，
 * 后者交给 fallback 卡摊开原始文本，绝不冒充空列表。
 */
export function readListAgentsResult(
  toolCall: ToolCallBlockRenderContext["toolCallNode"]["toolCall"],
): ListAgentsResult | null {
  const display = readToolResultDisplay(toolCall.raw);
  if (display?.kind === "list_agents") {
    return {
      agents: display.agents.map((agent) => ({
        agentId: agent.agentId,
        childSessionId: agent.childSessionId,
        agentType: agent.agentType,
        description: agent.description,
        status: agent.status,
      })),
      historyUnavailable: display.historyUnavailable === true,
      truncated: display.truncated === true,
    };
  }
  return readLegacyAgents(toolCall);
}

/**
 * ListAgents 专用卡：通用兜底卡会把子代理 JSON 里的 agentId / childSessionId 原样摊开。
 * 每行只说人话——任务描述 + 类型徽标 + 状态，两个 ID 收进该行 hover 供排障。
 */
export function ListAgentsToolCallBlock(context: ToolCallBlockRenderContext) {
  const { intl } = useZCodeIntl();
  const { toolCall } = context.toolCallNode;
  const result = useMemo(() => readListAgentsResult(toolCall), [toolCall]);

  const countLabel = intl.formatMessage({ id: "subagentDirectory.title" });
  // 工具默认列出全部（running + 已结束），空列表的含义是「这个会话没派过子代理」，
  // 不是「没有正在运行的」——后者只在模型显式按 running 过滤时才成立。
  const emptyLabel = intl.formatMessage({ id: "subagentDirectory.empty" });
  const agentTypeLabel = intl.formatMessage({ id: "sidePane.subagent" });

  // 读不懂 ≠ 没有：交回 fallback 摊开原文，别用空态替工具撒谎。
  if (result === null)
    return <FallbackToolCallBlock {...context} iconOverride={LIST_AGENTS_TOOL_ICON} />;

  const agents = result.agents;
  const primaryText = (
    <span className="min-w-0 truncate text-foreground-subtlest">
      {agents.length === 0 ? emptyLabel : `${countLabel} · ${agents.length}`}
    </span>
  );

  const renderContent = () => (
    <div className="space-y-1" data-list-agents="true">
      {agents.map((agent, index) => (
        <div
          key={`${agent.agentId}-${agent.childSessionId}-${index}`}
          className="flex min-w-0 items-baseline gap-2"
          title={`${agent.agentId} / ${agent.childSessionId}`}
        >
          <span className="min-w-0 flex-1 truncate text-foreground">{agent.description}</span>
          {agent.agentType ? (
            <span className="shrink-0 rounded-md bg-surface px-1.5 py-0.5 text-ui-xs text-foreground-subtle">
              {agentTypeLabel} · {agent.agentType}
            </span>
          ) : null}
          <span className="shrink-0 text-ui-xs text-foreground-subtlest">
            {statusLabel(agent.status, intl.formatMessage)}
          </span>
        </div>
      ))}
      {result.historyUnavailable ? (
        <p
          className="text-ui-xs text-foreground-subtlest"
          data-list-agents-history-unavailable="true"
        >
          {intl.formatMessage({ id: "subagentDirectory.historyUnavailable" })}
        </p>
      ) : null}
    </div>
  );

  return (
    <>
      <ToolLayout
        toolId={toolCall.toolId}
        icon={LIST_AGENTS_TOOL_ICON}
        showIcon={context.showIcon !== false}
        canToggle={agents.length > 0 && (context.canToggle ?? true)}
        forceOpen={agents.length > 0 && (context.forceOpen ?? false)}
        kindLabel={countLabel}
        sourceLabel={context.sourceLabel}
        primaryText={primaryText}
        statusLabel={context.statusLabel}
        statusTooltip={context.errorText}
        showFailureStatus={toolCall.status === "failed"}
        isRunning={context.isRunning}
        title={toolCall.title}
        renderContent={agents.length > 0 ? renderContent : undefined}
      />
      <ToolSnapshotFieldNotice
        refs={toolCall.snapshotRefs ?? []}
        onLoadFullToolCallFields={
          context.onLoadFullToolCallFields
            ? () => context.onLoadFullToolCallFields?.(toolCall.toolId)
            : undefined
        }
      />
    </>
  );
}
