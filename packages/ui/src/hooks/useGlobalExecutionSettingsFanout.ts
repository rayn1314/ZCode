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
  isSameIntentContinuationPreferences,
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
    // intentContinuation 是对象：Object.is 永远判不等，会把同一份词表反复写远端。
    const same =
      key === "intentContinuation"
        ? isSameIntentContinuationPreferences(desired[key], remote[key])
        : Object.is(desired[key], remote[key]);
    if (same) continue;
    patch ??= {};
    // union key 直接下标写入会被 TS 当成交叉类型而报错，这里用 Object.assign 逐键赋值。
    Object.assign(patch, { [key]: desired[key] });
  }
  return patch;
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

  // 用最新本机值而非闭包捕获值：任务执行时读此刻权威，而不是入队时的旧快照。
  const latestLocalSettings = useRef(localSettings);
  latestLocalSettings.current = localSettings;
  // 每台设备一条串行 promise 链：本机每次变更都入队一个任务，杜绝「get 在途期间的新变更被漏发」。
  // 链尾 promise 同时承担换代守卫：任务执行时若 services 已被新连接替换则跳过，旧连接不写新连接。
  const tailBySourceServerId = useRef<Map<string, Promise<void>>>(new Map());

  useEffect(() => {
    let alive = true;
    if (!request || !localSettings)
      return () => {
        alive = false;
      };

    const start = (sourceServerId: string, services: IServiceAccessor) => {
      if (!alive) return;
      // 串行追加：即使上一个 get 还在途，本次变更也会有独立任务在读最新值后下发。
      const previous = tailBySourceServerId.current.get(sourceServerId) ?? Promise.resolve();
      const task = previous.then(async () => {
        try {
          if (!alive) return;
          // 换代校验：入队时与执行时必须是同一代连接，旧服务的任务无权写新连接。
          if (getSourceSettingsServices(sourceServerId) !== services) return;
          const remoteSettings = await services.settingService.get();
          // get 跨进程可能数百毫秒至数秒，期间可能卸载或换代，写前逐项复检。
          if (!alive || getSourceSettingsServices(sourceServerId) !== services) return;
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
      });
      tailBySourceServerId.current.set(sourceServerId, task);
      // 链尾完成后若仍是本任务，释放句柄；设备数固定，不留累积引用。
      void task.finally(() => {
        if (tailBySourceServerId.current.get(sourceServerId) === task)
          tailBySourceServerId.current.delete(sourceServerId);
      });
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
