import { realpathSync } from "node:fs";
import {
  coordinationProtocol,
  type CoordBridgeDelegationCheckInput,
  type CoordBridgeDelegationCheckOutput,
  type CoordBridgeInboxDrainOutput,
  type CoordBridgeInboxRestoreOutput,
  type CoordBridgeResolveOutput,
  type CoordBridgeRunLeaderCommandInput,
  type CoordBridgeRunLeaderCommandOutput,
  type CoordinationBridgeClient,
  type CoordinationClientPort,
  type CoordinationControlMethods,
  type CoordinationRootSessionRef,
  type CoordinationTrustedContext,
  type LeaderMemory,
  type LeaderStateCache,
} from "@zcode/shared";
import type { ZCodeProtocolAgentServerContext } from "../zcode-protocol/server-types.js";

export interface AppCoordinationBridgeOptions {
  requestClient: ZCodeProtocolAgentServerContext["requestClient"];
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  sourceServerId?: string;
  /** 仅用于诊断；根会话过滤由装配方决定，本桥不做 spawn env 门控。 */
  taskType?: string;
  runtimeScope?: "root" | "subagent";
}

const CONTROL_TIMEOUT_MS = 30_000;
const BRIDGE_RESOLVE_TIMEOUT_MS = 3_000;
const BRIDGE_DRAIN_TIMEOUT_MS = 3_000;
const BRIDGE_RESTORE_TIMEOUT_MS = 1_500;
const BRIDGE_DELEGATION_CHECK_TIMEOUT_MS = 3_000;
const RESOLVE_CACHE_TTL_MS = 2_000;

/** 根会话过滤：与 sessionControlForRuntime 同款条件；子代理永不注入协调桥。 */
export function coordinationForRuntime(input: {
  taskType?: string;
  runtimeScope?: "root" | "subagent";
}): boolean {
  if (input.runtimeScope === "subagent") return false;
  return (
    input.taskType === undefined ||
    input.taskType === "interactive" ||
    input.taskType === "fork" ||
    input.taskType === "workflow_parent"
  );
}

export function createAppCoordinationBridge(
  options: AppCoordinationBridgeOptions,
): CoordinationClientPort {
  const rootSession: CoordinationRootSessionRef = {
    kind: "app",
    workspacePath: options.workspacePath,
    sessionId: options.sessionId,
    ...(options.workspaceIdentity ? { workspaceIdentity: options.workspaceIdentity } : {}),
    ...(options.sourceServerId ? { sourceServerId: options.sourceServerId } : {}),
  };
  const context = (): CoordinationTrustedContext => ({
    callerId: options.sessionId,
    rootSession,
    allowedScopes: [{ ...rootSession, scope: "workspace" }],
  });

  const stateCache: LeaderStateCache = {
    isLeader: false,
    allowedRoots: [],
    allowedRealRoots: [],
    advisoryOnly: false,
    // B 阶段：Host 支持委派复核时才由 resolve 置真；缺省 false 表示旧 Host 不启用队列/准入复核。
    delegationGuard: false,
    paused: false,
    // C 阶段：执行能力与门禁就绪度默认不可用，只由成功的 bridgeResolve 整体改写。
    executionAvailable: false,
    checkConfigReady: false,
    workOrderAvailable: false,
    // C 阶段 fail-closed：成员执行边界初始即只读，只有成功解析明确返回 isolated 才放开；
    // 首次 resolve 失败、旧 Host 缺字段或非成员都保持在只读，协调委派轮不会因未定义而放行。
    memberExecution: "read_only",
    // D 阶段握手：旧 Host 缺字段按 false，拒绝/隐藏组长 Bash。
    leaderCommandViaHost: false,
    updatedAt: 0,
  };
  const leaderMemory: LeaderMemory = { kind: "unknown", allowedRealRoots: [] };
  let cache: { value: CoordBridgeResolveOutput; expiresAt: number } | null = null;
  let inFlight: Promise<CoordBridgeResolveOutput> | null = null;
  let seqCounter = 0;
  let lastAppliedSeq = 0;

  function safeRealpath(value: string): string | undefined {
    try {
      return realpathSync(value);
    } catch {
      return undefined;
    }
  }

  /**
   * C 阶段 fail-closed：解析快照过期或本轮 resolve 失败时立即按非 isolated 处理，
   * 下一次成功解析（applySuccess）再恢复；避免成员曾解析到 isolated 后沿用旧值放行写入。
   */
  function failClosedMemberExecution(): void {
    stateCache.memberExecution = "read_only";
    // H5：resolve 失联/过期时执行能力同步回落不可用，下一次成功解析再恢复；只读根仍按缓存保留。
    stateCache.executionAvailable = false;
    stateCache.leaderCommandViaHost = false;
    stateCache.leaderWorkspacePath = undefined;
    stateCache.leaderWorkspaceRealPath = undefined;
    stateCache.checkConfigReady = false;
    stateCache.workOrderAvailable = false;
    leaderMemory.leaderWorkspaceRealPath = undefined;
  }

  function applySuccess(next: CoordBridgeResolveOutput): void {
    const isLeader = next.enabled && next.isLeader;
    const allowedRealRoots = isLeader
      ? [
          ...new Set(
            (next.allowedRoots ?? [])
              .map((root) => safeRealpath(root))
              .filter((root): root is string => Boolean(root)),
          ),
        ]
      : [];
    // C 阶段：执行能力只信「已启用且为组长」响应的 execution；换班/关组/旧 Host 缺字段一律复位。
    const execution = isLeader ? next.execution : undefined;
    const leaderWorkspacePath = execution?.leaderWorkspacePath;
    // realpath 失败（副本暂不可用）时不写入 realpath，护栏与工具可见性按不可用处理。
    const leaderWorkspaceRealPath = leaderWorkspacePath
      ? safeRealpath(leaderWorkspacePath)
      : undefined;
    cache = { value: next, expiresAt: Date.now() + RESOLVE_CACHE_TTL_MS };
    Object.assign(stateCache, {
      isLeader,
      allowedRoots: next.allowedRoots ?? [],
      allowedRealRoots,
      // 修复原因：advisory 模式必须跟随每次成功的身份解析整体改写，换班/撤权/关组后
      // 不能残留旧模式，否则工具可见性与护栏会继续按过期能力放行或拒绝。
      advisoryOnly: isLeader && next.advisoryOnly === true,
      // B 阶段 Host 能力与组暂停态同样随每次成功解析整体改写；旧 Host 缺字段按 false 处理。
      delegationGuard: next.delegationGuard === true,
      paused: next.paused === true,
      // C 阶段新增字段整体改写，避免残留上一身份/上一次解析的执行能力。
      executionAvailable: execution?.available === true,
      isolationKind: execution?.isolationKind,
      leaderWorkspacePath,
      leaderWorkspaceRealPath,
      checkConfigReady: execution?.checkConfigReady === true,
      workOrderAvailable: execution?.workOrderAvailable === true,
      leaderCommandViaHost: execution?.leaderCommandViaHost === true,
      memberExecution: next.memberExecution === "isolated" ? "isolated" : "read_only",
      updatedAt: Date.now(),
    });
    leaderMemory.kind = isLeader ? "leader" : "nonLeader";
    leaderMemory.allowedRealRoots = isLeader ? allowedRealRoots : [];
    leaderMemory.leaderWorkspaceRealPath = isLeader ? leaderWorkspaceRealPath : undefined;
  }

  async function requestBridgeResolveOnce(): Promise<CoordBridgeResolveOutput> {
    const endpoint = coordinationProtocol.bridgeResolve;
    const params = endpoint.params.parse({
      callerSessionId: options.sessionId,
      callId: crypto.randomUUID(),
      input: {},
    });
    const result = endpoint.result.parse(
      await options.requestClient<unknown>(endpoint.method, params, endpoint.result, {
        timeoutMs: BRIDGE_RESOLVE_TIMEOUT_MS,
      }),
    );
    if (!result.ok) throw new Error(result.error.message);
    return result.result;
  }

  async function resolve(forceRefresh = false): Promise<CoordBridgeResolveOutput> {
    if (!forceRefresh) {
      if (cache && Date.now() < cache.expiresAt) return cache.value;
      if (cache) {
        // 快照已过期：旧 memberExecution 不再可信，先回落到只读，等本次解析成功再写回。
        failClosedMemberExecution();
      }
      if (inFlight) return inFlight;
    }
    const seq = ++seqCounter;
    const work: Promise<CoordBridgeResolveOutput> = Promise.resolve()
      .then(() => requestBridgeResolveOnce())
      .then((next) => {
        if (seq > lastAppliedSeq) {
          lastAppliedSeq = seq;
          applySuccess(next);
        }
        return next;
      })
      .catch((error: unknown) => {
        // 本轮 resolve 失败：仅在没有更新的成功解析时 fail-closed 并丢弃旧快照，
        // 下一次必须重新解析成功才能恢复 isolated（迟到的旧请求失败不会覆盖新快照）。
        if (seq > lastAppliedSeq) {
          failClosedMemberExecution();
          cache = null;
        }
        throw error;
      });
    if (forceRefresh) return work;
    const tracked: Promise<CoordBridgeResolveOutput> = work.then(
      (value) => {
        if (inFlight === tracked) inFlight = null;
        return value;
      },
      (error) => {
        if (inFlight === tracked) inFlight = null;
        throw error;
      },
    );
    inFlight = tracked;
    return tracked;
  }

  async function request<T>(input: {
    action: "bridgeInboxDrain" | "bridgeInboxRestore" | "bridgeDelegationCheck";
    paramsInput: unknown;
    timeoutMs: number;
  }): Promise<T> {
    const endpoint = coordinationProtocol[input.action];
    const params = endpoint.params.parse({
      callerSessionId: options.sessionId,
      callId: `bridge:${crypto.randomUUID()}`,
      input: input.paramsInput,
    });
    const result = endpoint.result.parse(
      await options.requestClient<unknown>(endpoint.method, params, endpoint.result, {
        timeoutMs: input.timeoutMs,
      }),
    );
    if (!result.ok) throw new Error(result.error.message);
    return result.result as T;
  }

  async function drainInbox(limit = 20): Promise<CoordBridgeInboxDrainOutput> {
    return request<CoordBridgeInboxDrainOutput>({
      action: "bridgeInboxDrain",
      paramsInput: { limit },
      timeoutMs: BRIDGE_DRAIN_TIMEOUT_MS,
    });
  }

  async function restoreInbox(
    groupId: string,
    inboxIds: string[],
  ): Promise<CoordBridgeInboxRestoreOutput> {
    return request<CoordBridgeInboxRestoreOutput>({
      action: "bridgeInboxRestore",
      paramsInput: { groupId, inboxIds },
      timeoutMs: BRIDGE_RESTORE_TIMEOUT_MS,
    });
  }

  /** B 阶段：准入/队列提升前向 Host 核对委派是否仍有效（唯一权威在 Host）。 */
  async function checkDelegation(
    input: CoordBridgeDelegationCheckInput,
  ): Promise<CoordBridgeDelegationCheckOutput> {
    return request<CoordBridgeDelegationCheckOutput>({
      action: "bridgeDelegationCheck",
      paramsInput: input,
      timeoutMs: BRIDGE_DELEGATION_CHECK_TIMEOUT_MS,
    });
  }

  async function callTool<A extends keyof CoordinationControlMethods>(
    action: A,
    trusted: CoordinationTrustedContext,
    input: Parameters<CoordinationControlMethods[A]>[1],
  ): Promise<Awaited<ReturnType<CoordinationControlMethods[A]>>> {
    if (
      trusted.caller === "client" ||
      trusted.rootSession.sessionId !== options.sessionId ||
      trusted.rootSession.workspacePath !== options.workspacePath ||
      trusted.rootSession.workspaceIdentity !== options.workspaceIdentity ||
      trusted.rootSession.sourceServerId !== options.sourceServerId ||
      !trusted.toolCallId
    ) {
      throw new Error("Coordination requires the bound root session and tool call.");
    }
    trusted.signal?.throwIfAborted();
    const endpoint = coordinationProtocol[action];
    const params = endpoint.params.parse({
      callerSessionId: options.sessionId,
      callId: trusted.toolCallId,
      ...(trusted.turnId ? { turnId: trusted.turnId } : {}),
      input,
    });
    const result = endpoint.result.parse(
      await options.requestClient<unknown>(endpoint.method, params, endpoint.result, {
        signal: trusted.signal,
        timeoutMs: CONTROL_TIMEOUT_MS,
      }),
    );
    if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
    return result.result as Awaited<ReturnType<CoordinationControlMethods[A]>>;
  }

  const control: CoordinationControlMethods = {
    getOverview: (trusted, input) => callTool("getOverview", trusted, input),
    readInbox: (trusted, input) => callTool("readInbox", trusted, input),
    readMember: (trusted, input) => callTool("readMember", trusted, input),
    ackRequest: (trusted, input) => callTool("ackRequest", trusted, input),
    sendMember: (trusted, input) => callTool("sendMember", trusted, input),
    retryMember: (trusted, input) => callTool("retryMember", trusted, input),
    updateMember: (trusted, input) => callTool("updateMember", trusted, input),
    escalateHuman: (trusted, input) => callTool("escalateHuman", trusted, input),
    createMember: (trusted, input) => callTool("createMember", trusted, input),
    delegate: (trusted, input) => callTool("delegate", trusted, input),
    stopMember: (trusted, input) => callTool("stopMember", trusted, input),
    requestWorkOrder: (trusted, input) => callTool("requestWorkOrder", trusted, input),
    getWorkOrder: (trusted, input) => callTool("getWorkOrder", trusted, input),
    getIntegration: (trusted, input) => callTool("getIntegration", trusted, input),
    resolveIntegrationConflict: (trusted, input) =>
      callTool("resolveIntegrationConflict", trusted, input),
  };

  /** D 阶段：组长命令经 Host 隔离端口执行；超时按命令超时加 30s 余量，透传中止信号。 */
  async function runLeaderCommand(
    input: CoordBridgeRunLeaderCommandInput,
    runOptions?: { signal?: AbortSignal },
  ): Promise<CoordBridgeRunLeaderCommandOutput> {
    const endpoint = coordinationProtocol.bridgeRunLeaderCommand;
    const params = endpoint.params.parse({
      callerSessionId: options.sessionId,
      callId: `bridge:${crypto.randomUUID()}`,
      input,
    });
    const result = endpoint.result.parse(
      await options.requestClient<unknown>(endpoint.method, params, endpoint.result, {
        signal: runOptions?.signal,
        timeoutMs: input.timeoutMs + 30_000,
      }),
    );
    if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
    return result.result;
  }

  const bridge: CoordinationBridgeClient = {
    resolve,
    drainInbox,
    restoreInbox,
    checkDelegation,
    runLeaderCommand,
    leaderMemory,
  };

  return { control, context, bridge, stateCache };
}
