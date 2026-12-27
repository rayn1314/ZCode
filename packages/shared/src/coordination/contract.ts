import type { z } from "zod";
import {
  coordGetOverviewInputSchema,
  coordGetOverviewResultSchema,
  coordReadInboxInputSchema,
  coordReadInboxResultSchema,
  coordReadMemberInputSchema,
  coordReadMemberResultSchema,
  coordAckRequestInputSchema,
  coordAckRequestResultSchema,
  coordSendMemberInputSchema,
  coordSendResultSchema,
  coordRetryMemberInputSchema,
  coordUpdateMemberInputSchema,
  coordUpdateMemberResultSchema,
  coordEscalateHumanInputSchema,
  coordEscalateHumanResultSchema,
  coordBridgeResolveInputSchema,
  coordBridgeResolveResultSchema,
  coordBridgeInboxDrainInputSchema,
  coordBridgeInboxDrainResultSchema,
  coordBridgeInboxRestoreInputSchema,
  coordBridgeInboxRestoreResultSchema,
  coordCreateMemberInputSchema,
  coordCreateMemberResultSchema,
  coordDelegateInputSchema,
  coordDelegateResultSchema,
  coordStopMemberInputSchema,
  coordStopMemberResultSchema,
  coordRequestWorkOrderInputSchema,
  coordRequestWorkOrderResultSchema,
  coordGetWorkOrderInputSchema,
  coordGetWorkOrderResultSchema,
  coordGetIntegrationInputSchema,
  coordGetIntegrationResultSchema,
  coordResolveIntegrationConflictInputSchema,
  coordResolveIntegrationConflictResultSchema,
  coordBridgeDelegationCheckInputSchema,
  coordBridgeDelegationCheckResultSchema,
  coordBridgeRunLeaderCommandInputSchema,
  coordBridgeRunLeaderCommandResultSchema,
  method,
} from "./schemas.js";
import type {
  CoordBridgeResolveOutput,
  CoordBridgeInboxDrainOutput,
  CoordBridgeInboxRestoreOutput,
  CoordBridgeDelegationCheckInput,
  CoordBridgeDelegationCheckOutput,
  CoordBridgeRunLeaderCommandInput,
  CoordBridgeRunLeaderCommandOutput,
} from "./schemas.js";
import type { CoordinationControlMethods, CoordinationTrustedContext } from "./control-methods.js";

export * from "./schemas.js";
export type {
  CoordinationControlMethods,
  CoordinationRootSessionRef,
  CoordinationTrustedContext,
} from "./control-methods.js";

/** 封闭的 20 个 entry：D 阶段 = 15 个模型工具 action + 5 个内部桥 action。 */
export const coordinationProtocol = {
  getOverview: method("getOverview", coordGetOverviewInputSchema, coordGetOverviewResultSchema),
  readInbox: method("readInbox", coordReadInboxInputSchema, coordReadInboxResultSchema),
  readMember: method("readMember", coordReadMemberInputSchema, coordReadMemberResultSchema),
  ackRequest: method("ackRequest", coordAckRequestInputSchema, coordAckRequestResultSchema),
  sendMember: method("sendMember", coordSendMemberInputSchema, coordSendResultSchema),
  retryMember: method("retryMember", coordRetryMemberInputSchema, coordSendResultSchema),
  updateMember: method("updateMember", coordUpdateMemberInputSchema, coordUpdateMemberResultSchema),
  escalateHuman: method(
    "escalateHuman",
    coordEscalateHumanInputSchema,
    coordEscalateHumanResultSchema,
  ),
  createMember: method("createMember", coordCreateMemberInputSchema, coordCreateMemberResultSchema),
  delegate: method("delegate", coordDelegateInputSchema, coordDelegateResultSchema),
  stopMember: method("stopMember", coordStopMemberInputSchema, coordStopMemberResultSchema),
  requestWorkOrder: method(
    "requestWorkOrder",
    coordRequestWorkOrderInputSchema,
    coordRequestWorkOrderResultSchema,
  ),
  getWorkOrder: method("getWorkOrder", coordGetWorkOrderInputSchema, coordGetWorkOrderResultSchema),
  getIntegration: method(
    "getIntegration",
    coordGetIntegrationInputSchema,
    coordGetIntegrationResultSchema,
  ),
  resolveIntegrationConflict: method(
    "resolveIntegrationConflict",
    coordResolveIntegrationConflictInputSchema,
    coordResolveIntegrationConflictResultSchema,
  ),
  bridgeResolve: method(
    "bridgeResolve",
    coordBridgeResolveInputSchema,
    coordBridgeResolveResultSchema,
  ),
  bridgeInboxDrain: method(
    "bridgeInboxDrain",
    coordBridgeInboxDrainInputSchema,
    coordBridgeInboxDrainResultSchema,
  ),
  bridgeInboxRestore: method(
    "bridgeInboxRestore",
    coordBridgeInboxRestoreInputSchema,
    coordBridgeInboxRestoreResultSchema,
  ),
  bridgeDelegationCheck: method(
    "bridgeDelegationCheck",
    coordBridgeDelegationCheckInputSchema,
    coordBridgeDelegationCheckResultSchema,
  ),
  bridgeRunLeaderCommand: method(
    "bridgeRunLeaderCommand",
    coordBridgeRunLeaderCommandInputSchema,
    coordBridgeRunLeaderCommandResultSchema,
  ),
} as const;

export type CoordinationAction = keyof typeof coordinationProtocol;
export type CoordinationToolAction = Exclude<
  CoordinationAction,
  | "bridgeResolve"
  | "bridgeInboxDrain"
  | "bridgeInboxRestore"
  | "bridgeDelegationCheck"
  | "bridgeRunLeaderCommand"
>;
export type CoordinationBridgeAction = Extract<
  CoordinationAction,
  | "bridgeResolve"
  | "bridgeInboxDrain"
  | "bridgeInboxRestore"
  | "bridgeDelegationCheck"
  | "bridgeRunLeaderCommand"
>;

export type CoordinationRpcParams<A extends CoordinationAction> = z.infer<
  (typeof coordinationProtocol)[A]["params"]
>;
export type CoordinationRpcResult<A extends CoordinationAction> = z.infer<
  (typeof coordinationProtocol)[A]["result"]
>;

export type LeaderMemoryKind = "unknown" | "leader" | "nonLeader";

/** 护栏身份记忆三态：引用永不变，只由成功的 bridgeResolve 原地改字段。 */
export interface LeaderMemory {
  kind: LeaderMemoryKind;
  allowedRealRoots: string[];
  /** C 阶段：受管副本 realpath，供护栏在执行边界判定时同源使用。 */
  leaderWorkspaceRealPath?: string;
}

/** 模型工具可见性缓存：只做展示过滤，安全边界在 Host DB 事务。 */
export interface LeaderStateCache {
  isLeader: boolean;
  allowedRoots: string[];
  allowedRealRoots: string[];
  /** advisory 组（A 阶段仅提供建议）：隐藏/拒绝派发类工具，仅保留只读、回执与升级人类。 */
  advisoryOnly?: boolean;
  /** B 阶段：Host 支持委派复核时 CLI 才对统筹来源输入执行准入/队列提升前检查。 */
  delegationGuard?: boolean;
  paused?: boolean;
  /** C 阶段：Host 探测到隔离执行可用（旧 Host 缺省按 false 处理）。 */
  executionAvailable?: boolean;
  isolationKind?: string;
  /** C 阶段：组长受管副本的 Host 下发路径（未经 realpath）。 */
  leaderWorkspacePath?: string;
  /** C 阶段：受管副本 realpath 归一结果，用于护栏边界与 Bash cwd 覆盖。 */
  leaderWorkspaceRealPath?: string;
  /** C 阶段：门禁配置已就绪（配置有效且已批准）。 */
  checkConfigReady?: boolean;
  /** C 阶段：Host 支持工单请求（随执行可用）。 */
  workOrderAvailable?: boolean;
  /** C 阶段：成员委派轮写入边界（隔离不可用为 read_only；非成员不下发）。 */
  memberExecution?: "read_only" | "isolated";
  /** D 阶段握手：Host 支持组长命令经隔离端口执行；旧 Host 缺省按 false（拒绝/隐藏组长 Bash）。 */
  leaderCommandViaHost?: boolean;
  /** D 阶段握手：Host 支持集成计划/试合/落地；旧 Host 缺省按 false。 */
  integrationAvailable?: boolean;
  updatedAt: number;
}

export interface CoordinationBridgeClient {
  resolve(forceRefresh?: boolean): Promise<CoordBridgeResolveOutput>;
  drainInbox(limit?: number): Promise<CoordBridgeInboxDrainOutput>;
  restoreInbox(groupId: string, inboxIds: string[]): Promise<CoordBridgeInboxRestoreOutput>;
  checkDelegation(
    input: CoordBridgeDelegationCheckInput,
  ): Promise<CoordBridgeDelegationCheckOutput>;
  runLeaderCommand(
    input: CoordBridgeRunLeaderCommandInput,
    options?: { signal?: AbortSignal },
  ): Promise<CoordBridgeRunLeaderCommandOutput>;
  readonly leaderMemory: LeaderMemory;
}

export interface CoordinationClientPort {
  control: CoordinationControlMethods;
  context(): CoordinationTrustedContext;
  bridge: CoordinationBridgeClient;
  stateCache: LeaderStateCache;
}
