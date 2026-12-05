import { memo, useCallback, useEffect, useState } from "react";
import { agentRuntimeExitDedupeKey, type ZCodeAgentRuntimeExitedEvent } from "@zcode/services";
import { isRemoteWorkspaceIdentity, resolveWorkspaceKey } from "@zcode/shared";
import { useServices } from "@/hooks/useServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * 当前 workspace 的后台 runtime（app-server）最近一次意外退出。
 *
 * 只是展示：进程崩溃时 CLI 来不及写下终态，回合、子代理的收口由重连后的 CLI 投影给出
 * （apps/zcode-cli/docs/design/v2/tool/07-subagent.md「上一代 runtime 遗留的 Agent」），这里不改写会话
 * 状态，只告诉用户发生了什么。
 *
 * 事件来源是本窗格所属 Host 的 `onAgentRuntimeExited`：本地 workspace 订阅本机 Host，
 * 远端 workspace / 手机远控订阅远端 Host，同一条 RPC 事件在两种 clientMode 下都会下发
 * （服务端连接作用域统一投影，见 packages/services/spec/agent-runtime-exit-remote-notification.md）。
 * 因此远端事件只会落在它自己所属的窗格里，不会显示成本机窗口的运行时状态。
 */
const notifiedExitKeys = new Set<string>();
const MAX_NOTIFIED_EXIT_KEYS = 64;

/** 测试用：模块级去重窗口是进程内状态，用例之间需要清场。 */
export function resetAgentRuntimeExitNoticesForTests(): void {
  notifiedExitKeys.clear();
}

function rememberNotifiedExit(key: string): void {
  notifiedExitKeys.add(key);
  if (notifiedExitKeys.size > MAX_NOTIFIED_EXIT_KEYS) {
    const oldest = notifiedExitKeys.values().next().value;
    if (oldest !== undefined) notifiedExitKeys.delete(oldest);
  }
}

export interface AgentRuntimeExitTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
}

/**
 * 退出来自与窗格同一个 Host service，因此只要落在同一个 workspace 就应提示。
 * 带 identity 的目标只认 identity（同路径可能同时存在于多台远端 Host）；没有 identity 的
 * 目标（例如 Server 直连 Web）退回路径比较，事件本身已经过 Source Server 的 identity 映射，
 * 路径就是该 Host 上的真实路径。
 */
function isExitForTarget(
  event: ZCodeAgentRuntimeExitedEvent,
  target: AgentRuntimeExitTarget,
): boolean {
  const targetIdentity = target.workspaceIdentity?.trim();
  if (event.workspaceKey === (targetIdentity || target.workspacePath)) return true;
  if (targetIdentity) return event.workspaceIdentity?.trim() === targetIdentity;
  return event.workspacePath === target.workspacePath;
}

export function useAgentRuntimeExitNotice(target: AgentRuntimeExitTarget): {
  exit: ZCodeAgentRuntimeExitedEvent | null;
  dismiss: () => void;
  /** 事件来自远端 Host（远端桌面或手机远控），文案要说明会话停在半截。 */
  remote: boolean;
} {
  const { zcodeAgentService } = useServices();
  const [exit, setExit] = useState<ZCodeAgentRuntimeExitedEvent | null>(null);
  // 与 services 发布事件时同一个口径：identity 优先，否则路径。
  const workspaceKey = resolveWorkspaceKey(target);
  const remote =
    Boolean(target.remoteSessionId?.trim()) ||
    isRemoteWorkspaceIdentity(target.workspaceIdentity ?? "");
  const targetPath = target.workspacePath;
  const targetIdentity = target.workspaceIdentity;
  const targetRemoteSessionId = target.remoteSessionId;
  useEffect(() => {
    setExit(null);
    const effectTarget: AgentRuntimeExitTarget = {
      workspacePath: targetPath,
      workspaceIdentity: targetIdentity,
      remoteSessionId: targetRemoteSessionId,
    };
    const subscription = zcodeAgentService.onAgentRuntimeExited?.((event) => {
      if (!isExitForTarget(event, effectTarget)) return;
      // 同一次退出（同一代 runtime 实例）只提示一次；用户关闭后即使事件被连接层
      // buffer 重放也不再弹出。重启后的新身份会得到新的键，能够再次提示。
      const exitKey = agentRuntimeExitDedupeKey(event);
      if (notifiedExitKeys.has(exitKey)) return;
      rememberNotifiedExit(exitKey);
      setExit(event);
    });
    return () => subscription?.dispose();
  }, [zcodeAgentService, workspaceKey, targetPath, targetIdentity, targetRemoteSessionId]);
  const dismiss = useCallback(() => setExit(null), []);
  return { exit, dismiss, remote };
}

export interface AgentRuntimeExitBannerProps {
  exit: ZCodeAgentRuntimeExitedEvent;
  /** 远端 Host 的运行时退出：会话不会原地续上，文案要求重新发起。 */
  remote: boolean;
  onDismiss: () => void;
}

/**
 * 与 PendingCommandRecoveryBanner 同一种非阻断提示，只说明原因。重连失败时窗格换成订阅错误面板，
 * 横幅随它一起显示，「重新连接」用错误面板上的按钮，这里不再放第二个。
 */
export const AgentRuntimeExitBanner = memo(function AgentRuntimeExitBanner({
  exit,
  remote,
  onDismiss,
}: AgentRuntimeExitBannerProps) {
  const { intl } = useZCodeIntl();
  const messageId = remote
    ? exit.cause === "native_out_of_memory"
      ? "chat.runtimeExit.remoteOutOfMemory"
      : "chat.runtimeExit.remoteGeneric"
    : exit.cause === "native_out_of_memory"
      ? "chat.runtimeExit.outOfMemory"
      : "chat.runtimeExit.generic";
  return (
    <div
      role="status"
      data-testid="agent-runtime-exit-banner"
      data-exit-cause={exit.cause ?? "unknown"}
      data-exit-source={remote ? "remote" : "local"}
      className="mb-3 flex w-full shrink-0 flex-wrap items-center gap-2 rounded-xl border border-border bg-surface px-3 py-2 text-ui-base text-foreground backdrop-blur-md"
    >
      <p className="min-w-0 flex-1">{intl.formatMessage({ id: messageId })}</p>
      <button
        type="button"
        className="shrink-0 rounded-md px-2 py-1 text-foreground-subtle hover:bg-hover"
        onClick={onDismiss}
      >
        {intl.formatMessage({ id: "chat.runtimeExit.dismiss" })}
      </button>
    </div>
  );
});
