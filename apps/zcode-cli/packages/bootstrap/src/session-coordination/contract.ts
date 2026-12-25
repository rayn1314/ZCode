import type { CoordinationClientPort } from "@zcode/shared";
import type { AppCoordinationBridgeOptions } from "./index.js";

export type { AppCoordinationBridgeOptions };

/** 决定是否给该根会话注入协调桥；子代理永不注入。 */
export type CoordinationRuntimeSelection = (input: {
  taskType?: string;
  runtimeScope?: "root" | "subagent";
}) => boolean;

/** 由可信协议启动边界构造 CoordinationClientPort。 */
export type AppCoordinationBridgeFactory = (
  options: AppCoordinationBridgeOptions,
) => CoordinationClientPort;
