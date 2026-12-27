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
  coordBridgeDelegationCheckInputSchema,
  coordBridgeDelegationCheckResultSchema,
  method,
} from "./schemas.js";
import type {
  CoordGetOverviewInput,
  CoordGetOverviewOutput,
  CoordReadInboxInput,
  CoordReadInboxOutput,
  CoordReadMemberInput,
  CoordReadMemberOutput,
  CoordAckRequestInput,
  CoordAckRequestOutput,
  CoordSendMemberInput,
  CoordSendMemberOutput,
  CoordRetryMemberInput,
  CoordUpdateMemberInput,
  CoordUpdateMemberOutput,
  CoordEscalateHumanInput,
  CoordEscalateHumanOutput,
  CoordCreateMemberInput,
  CoordCreateMemberOutput,
  CoordDelegateInput,
  CoordDelegateOutput,
  CoordStopMemberInput,
  CoordStopMemberOutput,
  CoordBridgeResolveOutput,
  CoordBridgeInboxDrainOutput,
  CoordBridgeInboxRestoreOutput,
  CoordBridgeDelegationCheckInput,
  CoordBridgeDelegationCheckOutput,
} from "./schemas.js";

export * from "./schemas.js";

/** 封闭的 15 个 entry：B 阶段 = 11 个模型工具 action + 4 个内部桥 action。 */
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
} as const;

export type CoordinationAction = keyof typeof coordinationProtocol;
export type CoordinationToolAction = Exclude<
  CoordinationAction,
  "bridgeResolve" | "bridgeInboxDrain" | "bridgeInboxRestore" | "bridgeDelegationCheck"
>;
export type CoordinationBridgeAction = Extract<
  CoordinationAction,
  "bridgeResolve" | "bridgeInboxDrain" | "bridgeInboxRestore" | "bridgeDelegationCheck"
>;

export type CoordinationRpcParams<A extends CoordinationAction> = z.infer<
  (typeof coordinationProtocol)[A]["params"]
>;
export type CoordinationRpcResult<A extends CoordinationAction> = z.infer<
  (typeof coordinationProtocol)[A]["result"]
>;

// ── CLI ↔ bootstrap 受信桥类型（与 session-control 同构，不共享其包类型以保持 shared 零上层依赖） ──
export interface CoordinationRootSessionRef {
  kind: "app";
  workspacePath: string;
  sessionId: string;
  workspaceIdentity?: string;
  sourceServerId?: string;
}

export interface CoordinationTrustedContext {
  callerId: string;
  caller?: "client";
  rootSession: CoordinationRootSessionRef;
  allowedScopes: Array<CoordinationRootSessionRef & { scope: "workspace" }>;
  toolCallId?: string;
  turnId?: string;
  traceId?: string;
  signal?: AbortSignal;
}

export interface CoordinationControlMethods {
  getOverview(
    trusted: CoordinationTrustedContext,
    input: CoordGetOverviewInput,
  ): Promise<CoordGetOverviewOutput>;
  readInbox(
    trusted: CoordinationTrustedContext,
    input: CoordReadInboxInput,
  ): Promise<CoordReadInboxOutput>;
  readMember(
    trusted: CoordinationTrustedContext,
    input: CoordReadMemberInput,
  ): Promise<CoordReadMemberOutput>;
  ackRequest(
    trusted: CoordinationTrustedContext,
    input: CoordAckRequestInput,
  ): Promise<CoordAckRequestOutput>;
  sendMember(
    trusted: CoordinationTrustedContext,
    input: CoordSendMemberInput,
  ): Promise<CoordSendMemberOutput>;
  retryMember(
    trusted: CoordinationTrustedContext,
    input: CoordRetryMemberInput,
  ): Promise<CoordSendMemberOutput>;
  updateMember(
    trusted: CoordinationTrustedContext,
    input: CoordUpdateMemberInput,
  ): Promise<CoordUpdateMemberOutput>;
  escalateHuman(
    trusted: CoordinationTrustedContext,
    input: CoordEscalateHumanInput,
  ): Promise<CoordEscalateHumanOutput>;
  createMember(
    trusted: CoordinationTrustedContext,
    input: CoordCreateMemberInput,
  ): Promise<CoordCreateMemberOutput>;
  delegate(
    trusted: CoordinationTrustedContext,
    input: CoordDelegateInput,
  ): Promise<CoordDelegateOutput>;
  stopMember(
    trusted: CoordinationTrustedContext,
    input: CoordStopMemberInput,
  ): Promise<CoordStopMemberOutput>;
}

export type LeaderMemoryKind = "unknown" | "leader" | "nonLeader";

/** 护栏身份记忆三态：引用永不变，只由成功的 bridgeResolve 原地改字段。 */
export interface LeaderMemory {
  kind: LeaderMemoryKind;
  allowedRealRoots: string[];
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
  updatedAt: number;
}

export interface CoordinationBridgeClient {
  resolve(forceRefresh?: boolean): Promise<CoordBridgeResolveOutput>;
  drainInbox(limit?: number): Promise<CoordBridgeInboxDrainOutput>;
  restoreInbox(groupId: string, inboxIds: string[]): Promise<CoordBridgeInboxRestoreOutput>;
  checkDelegation(
    input: CoordBridgeDelegationCheckInput,
  ): Promise<CoordBridgeDelegationCheckOutput>;
  readonly leaderMemory: LeaderMemory;
}

export interface CoordinationClientPort {
  control: CoordinationControlMethods;
  context(): CoordinationTrustedContext;
  bridge: CoordinationBridgeClient;
  stateCache: LeaderStateCache;
}
