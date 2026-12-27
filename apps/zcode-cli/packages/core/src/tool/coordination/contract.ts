import type {
  CoordinationClientPort,
  CoordinationControlMethods,
  CoordinationTrustedContext,
} from "@zcode/shared";
import type { HookRegistration } from "../../hooks/types.js";
import type { ToolExecutionContext } from "../types.js";

export type { LeaderToolPolicyDecision } from "./leader-policy.js";

/** 15 个 Coord* 模型工具名；与 CoordinationControlMethods 的 15 个方法一一对应。 */
export type CoordinationToolName =
  | "CoordAckRequest"
  | "CoordCreateMember"
  | "CoordDelegate"
  | "CoordEscalateHuman"
  | "CoordGetIntegration"
  | "CoordGetOverview"
  | "CoordGetWorkOrder"
  | "CoordReadInbox"
  | "CoordReadMember"
  | "CoordRequestWorkOrder"
  | "CoordResolveIntegrationConflict"
  | "CoordRetryMember"
  | "CoordSendMember"
  | "CoordStopMember"
  | "CoordUpdateMember";

/** 工具 handler 从可信执行上下文解析出的协调桥；子代理或无桥上下文直接拒绝。 */
export interface ResolvedCoordinationContext {
  control: CoordinationControlMethods;
  trusted: CoordinationTrustedContext;
}
export type CoordinationContextResolver = (
  context: ToolExecutionContext,
) => ResolvedCoordinationContext;

/** 组长知会卡格式化输入；单卡正文与总注入上下文均有长度上限。 */
export interface CoordinationInboxCardLike {
  title: string;
  severity: string;
  body: string;
  occurrenceCount: number;
  sessionId?: string;
}
export type FormatCoordinationInbox = (
  cards: readonly CoordinationInboxCardLike[],
  remainingUnread: number,
) => string;

/** 启动装配注入 CoordinationClientPort，返回组长知会/护栏钩子注册项。 */
export type CoordinationHookFactory = (coordination: CoordinationClientPort) => HookRegistration[];
