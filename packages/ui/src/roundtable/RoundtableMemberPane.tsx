import { useMemo } from "react";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { SessionPane } from "@/v4/SessionPane.js";
import { V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";

function MemberPaneTopStrip({
  mode,
  sessionName,
  onBack,
  onDirectReply,
}: {
  mode: "preview" | "directReply";
  sessionName: string;
  onBack: () => void;
  onDirectReply?: () => void;
}) {
  const { intl } = useZCodeIntl();
  return (
    <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-border bg-background px-2">
      <Button type="button" size="sm" variant="ghost" onClick={onBack}>
        <ArrowLeft className="size-3.5" aria-hidden="true" />
        {intl.formatMessage({
          id:
            mode === "preview"
              ? "roundtable.preview.backToDetails"
              : "roundtable.reply.backToLeader",
        })}
      </Button>
      <span
        className="min-w-0 flex-1 truncate text-ui-sm font-medium text-foreground"
        title={sessionName}
      >
        {mode === "preview"
          ? intl.formatMessage({ id: "roundtable.preview.title" }, { name: sessionName })
          : intl.formatMessage({ id: "roundtable.reply.title" }, { name: sessionName })}
      </span>
      {mode === "preview" ? (
        <>
          <span className="shrink-0 rounded bg-surface px-1.5 py-0.5 text-ui-xs text-foreground-subtle">
            {intl.formatMessage({ id: "roundtable.preview.readOnly" })}
          </span>
          {onDirectReply ? (
            <Button type="button" size="sm" variant="outline" onClick={onDirectReply}>
              {intl.formatMessage({ id: "roundtable.preview.directReply" })}
            </Button>
          ) : null}
        </>
      ) : (
        <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-ui-xs text-primary">
          {intl.formatMessage({ id: "roundtable.reply.badge" })}
        </span>
      )}
    </div>
  );
}

/**
 * 成员会话的只读预览 / 直接回复宿主。
 * 预览用 SessionPane 的 observe 能力矩阵（无 composer、无拖放、无重试、无文件撤销、无交互弹窗）；
 * 直接回复复用原会话的真实 interactive 链路与草稿/滚动记忆，不另建队列。
 */
export function RoundtableMemberPane({
  mode,
  sessionId,
  sessionName,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  compact = false,
  onBack,
  onDirectReply,
}: {
  mode: "preview" | "directReply";
  sessionId: string;
  sessionName: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  compact?: boolean;
  onBack: () => void;
  onDirectReply?: () => void;
}) {
  const { intl } = useZCodeIntl();
  const scope = useMemo(
    () => ({
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      ...(remoteSessionId ? { remoteSessionId } : {}),
    }),
    [remoteSessionId, workspaceIdentity, workspacePath],
  );

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background">
      <V4PaneConversationProvider
        scope={scope}
        sessionId={sessionId}
        unavailableFallback={
          <div className="flex h-full items-center justify-center p-4 text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "roundtable.preview.connecting" })}
          </div>
        }
      >
        <SessionPane
          paneId={`roundtable-member-${mode}-${sessionId}`}
          sessionId={sessionId}
          shape={mode === "preview" ? "observe" : "interactive"}
          paneTopStrip={
            <MemberPaneTopStrip
              mode={mode}
              sessionName={sessionName}
              onBack={onBack}
              onDirectReply={onDirectReply}
            />
          }
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          remoteSessionId={remoteSessionId}
          focused={mode === "directReply"}
          telemetryVisible
          compactForRemoteControl={compact}
          composerNotice={
            mode === "directReply"
              ? intl.formatMessage({ id: "roundtable.reply.composerHint" }, { name: sessionName })
              : undefined
          }
        />
      </V4PaneConversationProvider>
    </div>
  );
}
