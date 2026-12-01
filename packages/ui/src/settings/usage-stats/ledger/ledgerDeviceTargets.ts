import {
  formatRemoteDeviceName,
  resolveRemoteConnectionPresentation,
  type RemoteConnectionPresentationInput,
} from "@/lib/remoteConnectionPresentation.js";

// 账本页的「查看哪台设备」目标模型。纯类型只在 UI 内使用，不下发 RPC：
// key 只用于组件重挂载与偏好命名，远端服务仍使用它自己返回的 sourceKeys。

export const LOCAL_LEDGER_TARGET_KEY = "local";

export type LedgerTarget =
  | { kind: "local"; key: "local"; label: string }
  | {
      kind: "remote";
      key: `remote:${string}`;
      sourceServerId: string;
      label: string;
      /** 离线设备保留在列表里但不可选，避免设备看起来消失了。 */
      disabled: boolean;
    };

export interface BuildLedgerTargetsInput {
  /** 管理快照提供的设备展示输入，与远程设备列表同源。 */
  inputs: ReadonlyMap<string, RemoteConnectionPresentationInput>;
  /** 与远程设备列表一致的展示名；优先于输入里的名称。 */
  displayNames?: ReadonlyMap<string, string>;
  /** Web / 手机没有申请 source-settings attachment 的能力，远端目标整体不出现。 */
  canAttachRemote: boolean;
  /** 本机标签由调用方本地化。 */
  localLabel: string;
}

function resolveRemoteLabel(
  sourceServerId: string,
  input: RemoteConnectionPresentationInput,
  displayNames?: ReadonlyMap<string, string>,
): string {
  const registryName = displayNames?.get(sourceServerId)?.trim();
  if (registryName) return registryName;
  const inputName = input.displayName?.trim();
  if (inputName) return inputName;
  return formatRemoteDeviceName(input.target, input.displayName) ?? sourceServerId;
}

/** 名称排序 + sourceServerId 兜底，保证同一份输入每次渲染得到相同顺序。 */
function compareRemoteTargets(
  left: { label: string; sourceServerId: string },
  right: { label: string; sourceServerId: string },
): number {
  const byLabel = left.label.localeCompare(right.label, undefined, {
    numeric: true,
    sensitivity: "base",
  });
  if (byLabel !== 0) return byLabel;
  return left.sourceServerId < right.sourceServerId
    ? -1
    : left.sourceServerId > right.sourceServerId
      ? 1
      : 0;
}

export function buildLedgerTargets({
  inputs,
  displayNames,
  canAttachRemote,
  localLabel,
}: BuildLedgerTargetsInput): [LedgerTarget, ...LedgerTarget[]] {
  const local: LedgerTarget = {
    kind: "local",
    key: LOCAL_LEDGER_TARGET_KEY,
    label: localLabel,
  };
  if (!canAttachRemote) return [local];

  const remotes = [...inputs.entries()]
    .map(([sourceServerId, input]) => ({
      sourceServerId,
      label: resolveRemoteLabel(sourceServerId, input, displayNames),
      online: resolveRemoteConnectionPresentation(input).status === "online",
    }))
    .sort(compareRemoteTargets)
    .map<LedgerTarget>((remote) => ({
      kind: "remote",
      key: `remote:${remote.sourceServerId}`,
      sourceServerId: remote.sourceServerId,
      label: remote.label,
      disabled: !remote.online,
    }));

  return [local, ...remotes];
}

export function findLedgerTarget(
  targets: readonly LedgerTarget[],
  key: string,
): LedgerTarget | undefined {
  return targets.find((target) => target.key === key);
}

/**
 * 恢复上次查看的设备：目标存在且可选才恢复，否则回落本机。
 * 离线远端与不存在的设备都走同一条回退，页面不会停在不可用目标上。
 */
export function resolveSelectableTargetKey(key: string, targets: readonly LedgerTarget[]): string {
  const target = findLedgerTarget(targets, key);
  if (!target) return LOCAL_LEDGER_TARGET_KEY;
  if (target.kind === "remote" && target.disabled) return LOCAL_LEDGER_TARGET_KEY;
  return target.key;
}
