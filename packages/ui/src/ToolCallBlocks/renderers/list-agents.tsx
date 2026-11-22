import { BotIcon } from "lucide-react";
import { useCallback, useMemo } from "react";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { ToolSnapshotFieldNotice } from "@/ToolCallBlocks/ToolSnapshotFieldNotice.js";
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

function readAgents(
  toolCall: ToolCallBlockRenderContext["toolCallNode"]["toolCall"],
): ListAgentsRow[] | null {
  const raw = isPlainRecord(toolCall.raw) ? toolCall.raw : null;
  for (const candidate of [toolCall.output, raw?.rawOutput, raw?.output, raw?.result]) {
    const normalized = parseJsonCandidate(candidate);
    if (!isPlainRecord(normalized) || !Array.isArray(normalized.agents)) continue;
    return normalized.agents.flatMap((entry) => {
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
    });
  }
  return null;
}

/**
 * ListAgents 专用卡：通用兜底卡会把子代理 JSON 里的 agentId / childSessionId 原样摊开。
 * 每行只说人话——任务描述 + 类型徽标 + 状态，两个 ID 收进该行 hover 供排障。
 */
export function ListAgentsToolCallBlock(context: ToolCallBlockRenderContext) {
  const { intl } = useZCodeIntl();
  const { toolCall } = context.toolCallNode;
  const agents = useMemo(() => readAgents(toolCall), [toolCall]);

  const countLabel = intl.formatMessage({ id: "subagentDirectory.title" });
  const emptyLabel = intl.formatMessage({ id: "subagentDirectory.runningEmpty" });
  const agentTypeLabel = intl.formatMessage({ id: "sidePane.subagent" });

  const primaryText = useMemo(
    () => (
      <span className="min-w-0 truncate text-foreground-subtlest">
        {agents === null || agents.length === 0 ? emptyLabel : `${countLabel} · ${agents.length}`}
      </span>
    ),
    [agents, countLabel, emptyLabel],
  );

  const renderContent = useCallback(() => {
    if (!agents || agents.length === 0) return null;
    return (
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
      </div>
    );
  }, [agents, agentTypeLabel, intl.formatMessage]);

  return (
    <>
      <ToolLayout
        toolId={toolCall.toolId}
        icon={LIST_AGENTS_TOOL_ICON}
        showIcon={context.showIcon !== false}
        canToggle={Boolean(agents?.length) && (context.canToggle ?? true)}
        forceOpen={Boolean(agents?.length) && (context.forceOpen ?? false)}
        kindLabel={countLabel}
        sourceLabel={context.sourceLabel}
        primaryText={primaryText}
        statusLabel={context.statusLabel}
        statusTooltip={context.errorText}
        showFailureStatus={toolCall.status === "failed"}
        isRunning={context.isRunning}
        title={toolCall.title}
        renderContent={agents?.length ? renderContent : undefined}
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
