import { coordinationProtocol } from "./contract.js";

/** 最小契约示例：可信绑定字段由 CLI bootstrap 注入，模型参数只出现在 input。 */
export const coordinationGetOverviewParamsExample = coordinationProtocol.getOverview.params.parse({
  callerSessionId: "root-session",
  callId: "tool-call",
  input: {},
});
