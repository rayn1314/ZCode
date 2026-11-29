/**
 * 节点身份克隆检测的纯判定逻辑（spec `packages/desktop/spec/node-identity-clone-detection.md` D1/D2）。
 * 判据三条同时满足才报 suspect：serverId 相同、两条连接双活、daemonInstanceId 不同。
 * 连接 route（URL/hostname/alias/端口/用户）永不参与判定；字段缺失（旧版 server）一律不启用检测，
 * 不误报优先于检出率。检测 owner 是 Desktop host 的握手完成点，这里只承接纯比对。
 */

export interface SourceServerCloneProbe {
  sourceServerId: string;
  /** 旧版 server 的 /api/server-info 没有该字段；缺失即跳过检测。 */
  daemonInstanceId?: string;
}

export interface SourceServerCloneSuspectFact {
  sourceServerId: string;
  /** 与 incoming 双活、daemonInstanceId 不同的对端实例身份集合（去重升序）。 */
  conflictingInstanceIds: string[];
  detectedAt: number;
}

/**
 * 新连接握手完成后与所有当前活跃 Source 比对。同一 daemon 的多条 route / 多个 profile 复用
 * 同一 daemonInstanceId → 不触发；只有同 serverId 的另一台 daemon（instanceId 不同）双活才触发。
 */
export function detectSourceServerCloneSuspect(input: {
  incoming: SourceServerCloneProbe;
  /** 当前全部活跃连接的探针；双活由「活跃表里存在」这一事实表达。 */
  activePeers: readonly SourceServerCloneProbe[];
  now: number;
}): SourceServerCloneSuspectFact | null {
  const { incoming, activePeers, now } = input;
  const incomingInstanceId = incoming.daemonInstanceId?.trim();
  if (!incomingInstanceId) return null;
  const conflicting = new Set<string>();
  for (const peer of activePeers) {
    const peerInstanceId = peer.daemonInstanceId?.trim();
    if (!peerInstanceId) continue;
    if (peer.sourceServerId !== incoming.sourceServerId) continue;
    if (peerInstanceId === incomingInstanceId) continue;
    conflicting.add(peerInstanceId);
  }
  if (conflicting.size === 0) return null;
  return {
    sourceServerId: incoming.sourceServerId,
    conflictingInstanceIds: [...conflicting].sort(),
    detectedAt: now,
  };
}

/**
 * 豁免判定：用户点「这是同一台机器」后记录当次冲突涉及的 instanceId；同样的身份组合再次握手
 * 不再提示（同机双活本身是异常态，豁免不持久化）。出现新的 instanceId（如克隆机重启）时
 * dismissed 集合不再覆盖全部冲突方，检测重新生效。
 */
export function isSourceServerCloneSuspectDismissed(
  suspect: Pick<SourceServerCloneSuspectFact, "conflictingInstanceIds">,
  incoming: SourceServerCloneProbe,
  dismissedInstanceIds: ReadonlySet<string>,
): boolean {
  const involved = [...suspect.conflictingInstanceIds, incoming.daemonInstanceId ?? ""].filter(
    (value) => value.length > 0,
  );
  return involved.every((instanceId) => dismissedInstanceIds.has(instanceId));
}
