import type {
  ConnectionProfile,
  SourceServerCloneSuspect,
  SourceServerConnectionStateSnapshot,
} from "@zcode/shared";

/**
 * 克隆提示的文案键与状态派生（spec node-identity-clone-detection D3）。
 * 横幅/徽标/toast 全部由这里派生，Panel 不自行判断 suspect。
 */
export const SOURCE_SERVER_CLONE_MESSAGE_IDS = {
  /** 设备行 meta 区的「疑似克隆」徽标。 */
  badge: "settings.source.cloneSuspectBadge",
  /** toast 与横幅标题：两台机器报告了相同安装身份。 */
  bannerTitle: "settings.source.cloneSuspectTitle",
  /** 横幅说明：继续使用会互相覆盖任务视图。 */
  bannerDescription: "settings.source.cloneSuspectDescription",
  /** 一键动作：为新机器重新生成身份。 */
  reidentity: "settings.source.cloneSuspectReidentity",
  /** 次动作：这是同一台机器（仅关本次提示）。 */
  sameMachine: "settings.source.cloneSuspectSameMachine",
  /** 重置完成 toast。 */
  reidentityCompletedToast: "sourceServer.cloneReidentityCompletedToast",
  /** 重置失败 toast。 */
  reidentityFailedToast: "sourceServer.cloneReidentityFailedToast",
  /** 检测命中的醒目 toast。 */
  detectedToast: "sourceServer.cloneSuspectDetectedToast",
} as const;

export interface SourceServerClonePresentation {
  suspect: SourceServerCloneSuspect;
  /**
   * 一键重置作用于哪条连接：在线连接承载当前会话，重置它的 daemon 后由它的重连握手确认新
   * 身份并清除 suspect；无在线连接时取最近更新的涉事连接。
   */
  reidentityProfileId: string;
}

/**
 * 从管理快照派生某台设备的克隆提示状态。suspect 是设备级事实（Host 会写到涉事 serverId 的
 * 全部连接快照上），这里取第一条作为呈现来源；retired 连接不参与派生与重置目标选择。
 */
export function resolveSourceServerClonePresentation(input: {
  profiles: readonly ConnectionProfile[];
  states: readonly SourceServerConnectionStateSnapshot[];
}): SourceServerClonePresentation | null {
  const stateByProfileId = new Map(input.states.map((state) => [state.profileId, state] as const));
  const involved = input.profiles
    .filter((profile) => profile.lifecycleState !== "retired")
    .map((profile) => ({ profile, state: stateByProfileId.get(profile.profileId) }))
    .filter(
      (
        entry,
      ): entry is { profile: ConnectionProfile; state: SourceServerConnectionStateSnapshot } =>
        Boolean(entry.state?.cloneSuspect),
    );
  const first = involved[0];
  if (!first) return null;
  const online = involved.find((entry) => entry.state.state === "online");
  const orderedByRecency = [...involved].sort(
    (left, right) => right.state.updatedAt - left.state.updatedAt,
  );
  const target = online ?? orderedByRecency[0]!;
  return {
    suspect: first.state.cloneSuspect!,
    reidentityProfileId: target.profile.profileId,
  };
}
