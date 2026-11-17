// 离线全局组的「连接」。全局档落在各 host 自己的数据根里，环境没连上就读写不到；
// 这里只做一件事：把用户的一次点击交给目录服务已有的设备连接原语（`connectHost`
// = 重连仍保留的成员并复用既有连接器），不另接一套重连时序。
//
// 连接成功后在线态由目录广播（`state:projects`）推回来，组自己恢复；本 hook 不维护
// 「已连接」状态，避免第二份事实源。
import { useCallback, useState } from "react";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { formatRemoteConnectionError } from "@/lib/remoteConnectionPresentation.js";
import { getRemoteConnectionFailureCode } from "@/lib/remoteWorkspaceServiceError.js";
import { logger } from "@/logger.js";
import { useOptionalProjectDirectory } from "@/project-sidebar/ProjectDirectoryProvider.js";

export interface SavedWorkflowEnvReconnect {
  /** 正在连接的环境 hostId；null = 空闲。按 host 记，切到别处不会串状态。 */
  connectingHostId: string | null;
  /** 目录服务缺失（例如嵌入式 pane 没有目录 owner）时为 false，调用方不渲染按钮。 */
  available: boolean;
  connect(hostId: string): Promise<void>;
}

export function useSavedWorkflowEnvReconnect(): SavedWorkflowEnvReconnect {
  const { intl } = useZCodeIntl();
  const remoteService = useOptionalProjectDirectory()?.remoteService;
  const [connectingHostId, setConnectingHostId] = useState<string | null>(null);

  const connect = useCallback(
    async (hostId: string) => {
      if (!remoteService) return;
      setConnectingHostId(hostId);
      try {
        await remoteService.connectHost(hostId);
      } catch (error) {
        logger.warn("[SavedWorkflows] 连接环境失败", {
          hostId,
          error: error instanceof Error ? error.message : String(error),
        });
        toast(
          formatRemoteConnectionError({
            fallback: String(error),
            reasonCode: getRemoteConnectionFailureCode(error),
            formatMessage: intl.formatMessage,
          }),
        );
      } finally {
        setConnectingHostId(null);
      }
    },
    [intl, remoteService],
  );

  return { connectingHostId, available: Boolean(remoteService), connect };
}
