import type { AppSettings } from "@zcode/shared";

/**
 * Host 启动静默重连批次的唯一门禁编排（合同 §8.2）：
 * - 逐设备开关优先：显式 false 的设备被排除，显式 true 的设备参与；
 * - 未设置的设备继承旧全局开关：旧开关显式关掉时不自动重连，缺失或开启时沿用既有行为；
 * - 该开关只作用于本入口，手动连接与断线 retrying/offline 恢复不读取此设置。
 * 从 host/index.ts 提取为纯编排函数以便单测门禁行为；运行时行为与提取前一致。
 */
export async function runStartupReconnectBatch<TCandidate, TResult>(deps: {
  getSettings: () => Promise<
    Pick<
      AppSettings,
      "remoteStartupAutoReconnectEnabled" | "remoteStartupAutoReconnectBySourceServerId"
    >
  >;
  listCandidates: () => Promise<TCandidate[]>;
  deviceIdForCandidate: (candidate: TCandidate) => string;
  reconnect: (candidates: TCandidate[]) => Promise<TResult[]>;
}): Promise<TResult[]> {
  const settings = await deps.getSettings();
  const perDevice = settings.remoteStartupAutoReconnectBySourceServerId ?? {};
  const legacyDisabled = settings.remoteStartupAutoReconnectEnabled === false;
  const candidates = await deps.listCandidates();
  return await deps.reconnect(
    candidates.filter((candidate) => {
      const explicit = perDevice[deps.deviceIdForCandidate(candidate)];
      return explicit ?? !legacyDisabled;
    }),
  );
}
