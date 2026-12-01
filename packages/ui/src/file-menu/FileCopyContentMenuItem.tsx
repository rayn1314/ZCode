import { useRef, useState } from "react";
import { CopyIcon } from "lucide-react";
import { ContextMenuItem } from "@/components/ui/context-menu.js";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import type { WorkspaceOpenInEditorScope } from "@/hooks/useWorkspaceOpenInEditorTarget.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { readFileCopyText } from "@/file-menu/fileCopy.js";
import { logger } from "@/logger.js";

interface Props extends WorkspaceOpenInEditorScope {
  path: string;
  variant?: "context" | "dropdown";
  disabled?: boolean;
}

/** 把文件正文复制进剪贴板；与「另存为」共享读取口径，不依赖本机文件访问能力。 */
export function FileCopyContentMenuItem(props: Props) {
  const services = useOptionalServices();
  const { intl } = useZCodeIntl();
  const Item = props.variant === "context" ? ContextMenuItem : DropdownMenuItem;
  if (!services || !props.path) {
    return (
      <Item disabled title={intl.formatMessage({ id: "fileActions.copyContentUnavailable" })}>
        <CopyIcon className="size-4" />
        {intl.formatMessage({ id: "fileActions.copyContent" })}
      </Item>
    );
  }
  return <WorkspaceFileCopyContentMenuItem {...props} />;
}

function WorkspaceFileCopyContentMenuItem(props: Props) {
  const { intl } = useZCodeIntl();
  const { fileService } = useWorkspaceServices(
    props.workspacePath,
    props.workspaceRemoteSessionId,
    props.workspaceIdentity,
  );
  const pending = useRef(false);
  const [copying, setCopying] = useState(false);
  const Item = props.variant === "context" ? ContextMenuItem : DropdownMenuItem;
  const copy = async () => {
    if (pending.current) return;
    pending.current = true;
    setCopying(true);
    try {
      const text = await readFileCopyText(fileService, props.path);
      if (!navigator.clipboard?.writeText) {
        throw new Error("clipboard_unavailable");
      }
      await navigator.clipboard.writeText(text);
      toast(intl.formatMessage({ id: "fileActions.copyContentDone" }));
    } catch (error) {
      logger.warn("[FileCopyContent] 复制文件内容失败", {
        path: props.path,
        error: String(error),
      });
      const code = error instanceof Error ? error.message : "";
      toast(
        intl.formatMessage({
          id:
            code === "file_too_large"
              ? "fileActions.copyContentTooLarge"
              : "fileActions.copyContentFailed",
        }),
      );
    } finally {
      pending.current = false;
      setCopying(false);
    }
  };
  return (
    <Item disabled={props.disabled || copying} onSelect={() => void copy()}>
      <CopyIcon className="size-4" />
      {intl.formatMessage({ id: "fileActions.copyContent" })}
    </Item>
  );
}
