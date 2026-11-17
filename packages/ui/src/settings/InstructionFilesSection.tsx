// 指令文件（AGENTS.md）设置分区：编辑对象由分区自己的设备/项目选择器决定，不跟随外层
// 活动项目——「统揽全局」的设置页不该因为换个对话就换了编辑对象（设计见
// packages/ui/spec/settings-scope-target.md）。选择器与插件/子智能体/钩子同源（settings-scope）。
import { useMemo } from "react";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { InstructionScopeCard } from "@/settings/InstructionScopeCard.js";
import { resolveInstructionsService } from "@/settings/instructionFiles.js";
import { PluginScopeMenu } from "@/settings/PluginScopeMenu.js";
import {
  SettingsScopeBlockedNotice,
  resolveSettingsScopeBlock,
  useSettingsScope,
} from "@/settings-scope/index.js";

interface InstructionFilesSectionProps {
  /** 初始选择只作默认值：当前 workspace 对应的设备 / 项目。 */
  workspacePath?: string | null;
  workspaceIdentity?: string;
  /**
   * 指令文件是 host 机器上的真实文件：只有桌面端能读写并唤起外部编辑器。
   * Web Remote / 手机只看提示，不解析服务、不发任何 RPC。
   */
  fileManagementAvailable: boolean;
}

/**
 * 设置页「指令」分区：管理用户级与仓库级 AGENTS.md。
 * 两张卡的顺序即生效顺序（仓库级优先于用户级），顺序不在 UI 内调整。
 */
export function InstructionFilesSection({
  workspacePath,
  workspaceIdentity,
  fileManagementAvailable,
}: InstructionFilesSectionProps) {
  // 分层先例同 WorkspaceFileSearchSection：不可用态直接返回提示组件，
  // 不挂 services / tabStore 解析链，保证 Web Remote / 手机零服务调用。
  if (!fileManagementAvailable) {
    return <InstructionFilesPlaceholder messageId="settings.instructions.desktopOnly" boxed />;
  }
  return (
    <ScopedInstructionFilesEditor
      workspacePath={workspacePath}
      workspaceIdentity={workspaceIdentity}
    />
  );
}

function InstructionFilesPlaceholder({
  messageId,
  boxed = false,
}: {
  messageId: string;
  boxed?: boolean;
}) {
  const { intl } = useZCodeIntl();
  if (boxed) {
    return (
      <div className="rounded-xl border border-dashed border-border bg-transparent px-4 py-8 text-center text-ui-base text-foreground-subtle">
        {intl.formatMessage({ id: messageId })}
      </div>
    );
  }
  return (
    <p className="text-ui-base leading-6 text-foreground-subtle">
      {intl.formatMessage({ id: messageId })}
    </p>
  );
}

function ScopedInstructionFilesEditor({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string;
}) {
  const { intl } = useZCodeIntl();
  const scope = useSettingsScope({ workspacePath, workspaceIdentity });
  const selectedWorkspace =
    scope.resolution.status === "ready" && scope.resolution.kind === "workspace"
      ? scope.resolution.target
      : undefined;
  const userScope = scope.user.status === "ready" ? scope.user : null;
  const blocked = resolveSettingsScopeBlock(scope, !selectedWorkspace);
  // 选中项目 → 该项目的目标；选中「用户」→ 该设备的 home 锚点（host 侧据此解析用户文件）。
  const target = selectedWorkspace ?? userScope?.target;
  const resolution = useWorkspaceServicesResolution(
    target?.workspacePath ?? null,
    selectedWorkspace?.remoteSessionId ?? null,
    target?.workspaceIdentity,
    selectedWorkspace?.remoteTarget,
    {
      unscopedServices: selectedWorkspace ? undefined : userScope?.unscopedServices,
      forceUnscoped: !selectedWorkspace,
    },
  );
  // 服务解析只做一次：两张卡共享同一份 host 侧服务与连接态，避免同一目标出现两种读到结果。
  const instructionsService = useMemo(
    () => resolveInstructionsService(resolution.services),
    [resolution.services],
  );
  const rpcReady = !blocked && resolution.rpcReady;
  // 远端设备的用户级文件也在那台机器上：本地编辑器入口必须关掉（与项目是否选中无关）。
  const isRemoteDevice = scope.device.kind === "remote";

  return (
    <div className="space-y-6" data-testid="instructions-settings-section">
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <PluginScopeMenu
          align="start"
          groups={scope.groups}
          selectedScopeKey={scope.selectedScopeKey}
          selectedDevice={scope.device}
          triggerTestId="instructions-settings-scope-trigger"
          onScopeKeyChange={scope.setSelectedScopeKey}
        />
      </div>
      <p className="text-ui-base leading-6 text-foreground-subtle">
        {intl.formatMessage({ id: "settings.instructions.description" })}
      </p>
      {blocked ? (
        <SettingsScopeBlockedNotice state={blocked} device={scope.device} />
      ) : !target ? (
        <InstructionFilesPlaceholder messageId="settings.instructions.noWorkspace" />
      ) : (
        <>
          <InstructionScopeCard
            scope="user"
            workspacePath={target.workspacePath}
            workspaceIdentity={target.workspaceIdentity}
            instructionsService={instructionsService}
            rpcReady={rpcReady}
            isRemoteWorkspace={isRemoteDevice}
          />
          {selectedWorkspace ? (
            // 选中「用户」时没有仓库级文件：只显示用户卡，选择器就在上方，不需要额外说明。
            <InstructionScopeCard
              scope="workspace"
              workspacePath={target.workspacePath}
              workspaceIdentity={target.workspaceIdentity}
              instructionsService={instructionsService}
              rpcReady={rpcReady}
              isRemoteWorkspace={isRemoteDevice}
            />
          ) : null}
        </>
      )}
    </div>
  );
}
