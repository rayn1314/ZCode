/**
 * useGlobalExecutionSettingsFanout —— 全局执行偏好「一份权威」下发器
 *
 * 本机 setting.json 的 13 个全局执行键是唯一权威（spec/settings-scope-model.md D1/D3/D4）。
 * 本 hook 只读本机、只写每台在线设备的 setting.json 副本；副本由设备自己的 Host 订阅
 * onDidUpdate 后热更新它名下的 agent，因此远端不需要主动拉、也不依赖桌面常驻。
 */
import { useEffect, useMemo, useRef } from "react";
import {
  GLOBAL_EXECUTION_SETTING_KEYS,
  resolveGlobalExecutionSettingsPatch,
  type AppSettings,
} from "@zcode/shared";
import type { IServiceAccessor } from "@zcode/services";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useRemoteDevicePresentationInputs } from "@/hooks/useSourceServerStatuses.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { resolveRemoteConnectionPresentation } from "@/lib/remoteConnectionPresentation.js";
import { logger } from "@/logger.js";
import {
  ensureSourceSettingsServices,
  getSourceSettingsServices,
  subscribeSourceSettingsServices,
} from "@/store/sourceSettingsServiceStore.js";

/**
 * 比对本机权威补丁与远端现状，只产出真正不同的键；13 键全同返回 null（D4 幂等，零写入）。
 *
 * remote 可能缺少部分键（新增字段 / 旧副本），此时 undefined 与权威缺省值不同，写一次完成对齐；
 * 之后远端带上显式值，再下发即为 null。
 */
export function diffGlobalExecutionSettings(
  local: AppSettings,
  remote: AppSettings,
): Partial<AppSettings> | null {
  const desired = resolveGlobalExecutionSettingsPatch(local);
  let patch: Partial<AppSettings> | null = null;
  for (const key of GLOBAL_EXECUTION_SETTING_KEYS) {
    if (Object.is(desired[key], remote[key])) continue;
    patch ??= {};
    // union key 直接下标写入会被 TS 当成交叉类型而报错，这里用 Object.assign 逐键赋值。
    Object.assign(patch, { [key]: desired[key] });
  }
  return patch;
}

interface InflightEntry {
  services: IServiceAccessor;
  promise: Promise<void>;
}

/**
 * 订阅本机设置与设备在线快照，对每台在线设备按 D3/D4 下发全局执行偏好。
 *
 * 触发时机：①本机设置变化；②设备 attachment 就绪（上线 / 重连换代）；③快照从离线变在线。
 * 在线判断与 settings-scope 一致，只认管理快照，避免用残留旧 attachment 误写离线设备。
 *
 * 设备集合是动态的，不能在 hook 里按设备数调用 useSourceSettingsServices；这里在 effect 中
 * 读当前连接，并把「申请 attachment」串到下发前，从而在不违反 hooks 规则的前提下覆盖就绪态。
 */
export function useGlobalExecutionSettingsFanout(): void {
  const baseServices = useBaseWorkspaceServices();
  const { settings: localSettings } = useSettings({ services: baseServices });
  // Web / 手机没有申请 attachment 的能力：整个 fanout 不启用，零请求。
  const request = useOptionalPlatform()?.requestSourceSettingsAttachment;
  const inputs = useRemoteDevicePresentationInputs();

  const onlineSourceServerIds = useMemo(() => {
    const ids: string[] = [];
    for (const [sourceServerId, input] of inputs) {
      if (resolveRemoteConnectionPresentation(input).status === "online") {
        ids.push(sourceServerId);
      }
    }
    return ids;
  }, [inputs]);

  // 用最新本机值而非闭包捕获值：get 期间若本机又变了，仍以此刻权威为准。
  const latestLocalSettings = useRef(localSettings);
  latestLocalSettings.current = localSettings;
  // 单飞 + 换代：同一台设备同时只跑一个下发；attachment 换代时旧 entry 失去所有权。
  const inflightBySourceServerId = useRef<Map<string, InflightEntry>>(new Map());

  useEffect(() => {
    let alive = true;
    if (!request || !localSettings)
      return () => {
        alive = false;
      };

    const start = (sourceServerId: string, services: IServiceAccessor) => {
      if (!alive) return;
      const inflight = inflightBySourceServerId.current.get(sourceServerId);
      // 同一代连接已有下发在跑，复用它，避免并发写同一个 setting.json。
      if (inflight && inflight.services === services) return;

      const task = (async () => {
        try {
          const remoteSettings = await services.settingService.get();
          if (!alive) return;
          // 换代校验：get 期间 attachment 已被新连接替换，旧结果无权写新连接。
          if (getSourceSettingsServices(sourceServerId) !== services) return;
          const current = latestLocalSettings.current;
          if (!current) return;
          const patch = diffGlobalExecutionSettings(current, remoteSettings);
          if (!patch) return;
          await services.settingService.update(patch);
        } catch (error) {
          // 失败不阻塞本机设置保存，也不重试风暴；下次本机变更或重连自然补推（D8）。
          logger.warn("[settings] 全局执行偏好下发失败", {
            sourceServerId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })().finally(() => {
        const entry = inflightBySourceServerId.current.get(sourceServerId);
        if (entry?.promise === task) inflightBySourceServerId.current.delete(sourceServerId);
      });
      inflightBySourceServerId.current.set(sourceServerId, { services, promise: task });
    };

    for (const sourceServerId of onlineSourceServerIds) {
      const registered = getSourceSettingsServices(sourceServerId);
      if (registered) {
        start(sourceServerId, registered);
        continue;
      }
      // 尚未注册：申请 attachment，等 service port 跨进程送达并完成注册后对齐。
      // 注册事件必须订阅而不是 microtask 轮询——port 经 postMessage 到达是 macrotask，
      // 申请回包返回时注册必然还没发生，轮询会漏掉首次连接（D3②）。
      void ensureSourceSettingsServices(sourceServerId, request).catch((error: unknown) => {
        logger.warn("[settings] 申请设备配置连接失败", {
          sourceServerId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }

    const unsubscribe = subscribeSourceSettingsServices(() => {
      if (!alive) return;
      for (const sourceServerId of onlineSourceServerIds) {
        const services = getSourceSettingsServices(sourceServerId);
        if (services) start(sourceServerId, services);
      }
    });

    return () => {
      alive = false;
      unsubscribe();
    };
  }, [localSettings, onlineSourceServerIds, request]);
}
