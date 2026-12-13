import type { AppSettings } from "@zcode/shared";

/**
 * Host 启动静默重连批次的唯一门禁编排（合同 §8.2）：
 * - `remoteStartupAutoReconnectBySourceServerId` 中显式为 false 的设备被排除；缺失或 true 沿用既有行为；
 * - 旧全局开关 `remoteStartupAutoReconnectEnabled` 已废弃，仅为兼容读取旧设置保留，不参与判定；
 * - 该开关只作用于本入口，手动连接与断线 retrying/offline 恢复不读取此设置。
 * 从 host/index.ts 提取为纯编排函数以便单测门禁行为；运行时行为与提取前一致。
 */
export async function runStartupReconnectBatch<TCandidate, TResult>(deps: {
  getSettings: () => Promise<Pick<AppSettings, "remoteStartupAutoReconnectBySourceServerId">>;
  listCandidates: () => Promise<TCandidate[]>;
  deviceIdForCandidate: (candidate: TCandidate) => string;
  reconnect: (candidates: TCandidate[]) => Promise<TResult[]>;
}): Promise<TResult[]> {
  const settings = await deps.getSettings();
  const disabledIds = new Set(
    Object.entries(settings.remoteStartupAutoReconnectBySourceServerId ?? {})
      .filter(([, enabled]) => enabled === false)
      .map(([deviceId]) => deviceId),
  );
  const candidates = await deps.listCandidates();
  return await deps.reconnect(
    candidates.filter((candidate) => !disabledIds.has(deps.deviceIdForCandidate(candidate))),
  );
}
