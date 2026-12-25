import { coordinationForRuntime } from "./index.js";

/** 最小契约示例：interactive 根会话注入协调桥，子代理永不注入。 */
export const coordinationBridgeInjectionExample = {
  interactiveRoot: coordinationForRuntime({ taskType: "interactive" }),
  subagent: coordinationForRuntime({ runtimeScope: "subagent" }),
};
