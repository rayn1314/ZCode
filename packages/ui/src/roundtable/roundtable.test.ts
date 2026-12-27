import { describe, expect, it, vi } from "vitest";

import type {
  CoordinationCapabilities,
  CoordinationDelegationPublic,
  CoordinationGroupPublic,
  CoordinationMemberPublic,
  CoordinationOperationPublic,
  CoordinationRoundtableSnapshot,
  CoordinationWorktreeChanges,
} from "./contract.js";
import {
  formatRoundtableOperationError,
  resolveRoundtableErrorDetail,
  resolveRoundtableOperationErrorId,
} from "./errorIds.js";
import { RoundtableOperationError, runRoundtableOperation } from "./operations.js";
import {
  analyzeWorktreeChanges,
  buildPendingItems,
  buildRoundtableProgress,
  deriveRoundtableTitle,
  filterAddableSessionOptions,
  formatRoundtableErrorCode,
  resolveRoundtableCapabilityView,
  resolveRoundtableDelegationKindId,
  resolveRoundtableDelegationStatusId,
  resolveRoundtableHeaderControls,
  resolveRoundtableHeaderStatusView,
  resolveRoundtableMemberActions,
  resolveRoundtableMemberBadgeIds,
  resolveRoundtableMemberStatusId,
} from "./pure.js";
import zhCN from "../i18n/locales/zh-CN.js";

function group(overrides: Partial<CoordinationGroupPublic> = {}): CoordinationGroupPublic {
  return {
    groupId: "g1",
    title: "圆桌",
    workspaceKey: "ws-1",
    workspacePath: "E:/ws",
    enabled: true,
    status: "active",
    mode: "advisory",
    paused: false,
    authVersion: 1,
    leaderState: "ready",
    leaderSessionId: "leader-1",
    policy: {},
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

function snapshot(
  overrides: Partial<CoordinationRoundtableSnapshot> = {},
): CoordinationRoundtableSnapshot {
  return {
    group: group(),
    members: [],
    leader: { sessionId: "leader-1", state: "ready", missing: false },
    humanRequests: [],
    pendingInteractions: [],
    delegations: [],
    advisoryOnly: true,
    execution: {
      available: false,
      degradationReasons: ["isolation_unavailable"],
      leaderWorkspaceAvailable: false,
      checkConfig: {
        configured: false,
        valid: true,
        approved: false,
        pendingApproval: false,
      },
    },
    workOrders: [],
    ...overrides,
  };
}

const capabilities: CoordinationCapabilities = {
  protocolVersion: 1,
  coordinationEnabled: true,
  runtimeAvailable: true,
  advisoryOnly: true,
};

const delegatedCapabilities: CoordinationCapabilities = {
  protocolVersion: 1,
  coordinationEnabled: true,
  runtimeAvailable: true,
  advisoryOnly: false,
  delegationAvailable: true,
};

function member(overrides: Partial<CoordinationMemberPublic> = {}): CoordinationMemberPublic {
  return {
    groupId: "g1",
    sessionId: "m1",
    ownedPaths: [],
    notifyOnComplete: false,
    enabled: true,
    origin: "human",
    state: "active",
    controlMode: "auto",
    ...overrides,
  };
}

function delegation(
  overrides: Partial<CoordinationDelegationPublic> = {},
): CoordinationDelegationPublic {
  return {
    delegationId: "d1",
    sessionId: "m1",
    kind: "assign",
    status: "pending",
    attempt: 1,
    dependsOn: [],
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

function operation(overrides: Partial<CoordinationOperationPublic>): CoordinationOperationPublic {
  return {
    operationId: "op-1",
    kind: "createGroup",
    status: "completed",
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

describe("roundtable 能力门禁", () => {
  it("ready 且未断线才允许建桌/写操作", () => {
    const ready = resolveRoundtableCapabilityView({
      state: "ready",
      capabilities,
      disconnected: false,
    });
    expect(ready.canCreate).toBe(true);
    expect(ready.canMutate).toBe(true);
    expect(ready.reasonId).toBeNull();
    expect(ready.advisoryOnly).toBe(true);
  });

  it("断线或能力关闭时禁用并给出原因", () => {
    const disconnected = resolveRoundtableCapabilityView({
      state: "ready",
      capabilities,
      disconnected: true,
    });
    expect(disconnected.canCreate).toBe(false);
    expect(disconnected.reasonId).toBe("roundtable.state.disconnected");

    const disabled = resolveRoundtableCapabilityView({
      state: "disabled",
      capabilities: null,
      disconnected: false,
    });
    expect(disabled.canCreate).toBe(false);
    expect(disabled.canMutate).toBe(false);
    expect(disabled.reasonId).toBe("roundtable.capability.disabled");
  });
});

describe("roundtable 待处理项", () => {
  it("按身份去重，紧急优先，同级等待最久优先", () => {
    const items = buildPendingItems(
      snapshot({
        humanRequests: [
          {
            requestId: "r-warn",
            groupId: "g1",
            target: "human",
            kind: "decision",
            severity: "warn",
            title: "稍后的决定",
            payload: null,
            status: "open",
            deliveryStatus: "sent",
            reminderCount: 0,
            createdAt: 3_000,
            updatedAt: 3_000,
          },
          {
            requestId: "r-critical",
            groupId: "g1",
            target: "human",
            kind: "approval",
            severity: "critical",
            title: "紧急确认",
            payload: { interactionId: "i-dedup" },
            status: "open",
            deliveryStatus: "sent",
            reminderCount: 0,
            createdAt: 2_000,
            updatedAt: 2_500,
          },
          // 重复 requestId 只保留一条
          {
            requestId: "r-critical",
            groupId: "g1",
            target: "human",
            kind: "approval",
            severity: "critical",
            title: "重复项",
            payload: null,
            status: "open",
            deliveryStatus: "sent",
            reminderCount: 0,
            createdAt: 1_000,
            updatedAt: 1_000,
          },
          // 非 human / 已关闭的请求不进入待办
          {
            requestId: "r-leader",
            groupId: "g1",
            target: "leader",
            kind: "decision",
            severity: "critical",
            title: "给统筹的",
            payload: null,
            status: "open",
            deliveryStatus: "sent",
            reminderCount: 0,
            createdAt: 1_000,
            updatedAt: 1_000,
          },
        ],
        pendingInteractions: [
          // 与 human request payload.interactionId 相同，去重
          {
            sessionId: "m1",
            permissionCount: 1,
            userInputCount: 0,
            interactionId: "i-dedup",
            lastActivityAt: 2_000,
          },
          // 另一项 warn，等待更久，应排在 r-warn 前
          {
            sessionId: "m2",
            permissionCount: 1,
            userInputCount: 0,
            interactionId: "i-old",
            toolName: "bash",
            lastActivityAt: 1_500,
          },
          // 无待处理计数，忽略
          {
            sessionId: "m3",
            permissionCount: 0,
            userInputCount: 0,
            interactionId: "i-empty",
          },
        ],
      }),
    );

    expect(items.map((item) => item.id)).toEqual([
      "request:r-critical",
      "interaction:i-old",
      "request:r-warn",
    ]);
    expect(items[0]?.interactionId).toBe("i-dedup");
  });
});

describe("roundtable 文件变更", () => {
  it("按工作树分组并标记跨工作树同路径冲突", () => {
    const worktrees: CoordinationWorktreeChanges[] = [
      {
        worktreePath: "E:/ws",
        shared: true,
        sessionIds: ["m1", "m2"],
        available: true,
        files: [
          { path: "src/a.ts", status: "M", added: 1, removed: 1 },
          { path: "src/only-a.ts", status: "A", added: 3 },
        ],
      },
      {
        worktreePath: "E:/ws-wt",
        shared: false,
        sessionIds: ["m3"],
        available: false,
        unavailableReason: "not_git",
        files: [{ path: "src/a.ts", status: "M", added: 2, removed: 0 }],
      },
    ];

    const views = analyzeWorktreeChanges(worktrees);
    expect(views[0]).toMatchObject({
      worktreePath: "E:/ws",
      shared: true,
      sessionIds: ["m1", "m2"],
      available: true,
      conflictPaths: ["src/a.ts"],
    });
    expect(views[1]).toMatchObject({
      worktreePath: "E:/ws-wt",
      available: false,
      unavailableReason: "not_git",
      conflictPaths: ["src/a.ts"],
    });
  });
});

describe("roundtable 幂等操作", () => {
  it("超时后先查 getOperation，已完成则返回原结果", async () => {
    const getOperation = vi.fn(async () => operation({ result: { groupId: "g1" } }));
    const result = await runRoundtableOperation<{ groupId: string }>({
      operationId: "op-timeout-done",
      execute: () => new Promise(() => {}),
      getOperation,
      timeoutMs: 5,
    });
    expect(result).toEqual({ groupId: "g1" });
    expect(getOperation).toHaveBeenCalledWith("op-timeout-done");
  });

  it("超时后仍 pending 时抛出可重试错误，重试复用同一 operationId", async () => {
    const pending = vi.fn(async () => operation({ operationId: "op-retry", status: "pending" }));
    await expect(
      runRoundtableOperation({
        operationId: "op-retry",
        execute: () => new Promise(() => {}),
        getOperation: pending,
        timeoutMs: 5,
      }),
    ).rejects.toMatchObject({
      name: "RoundtableOperationError",
      operationId: "op-retry",
      unresolved: true,
      code: "timeout",
    } satisfies Partial<RoundtableOperationError>);

    const execute = vi.fn(async (operationId: string) => ({ operationId }));
    await expect(
      runRoundtableOperation({
        operationId: "op-retry",
        execute,
        getOperation: pending,
      }),
    ).resolves.toEqual({ operationId: "op-retry" });
    expect(execute).toHaveBeenCalledWith("op-retry");
  });

  it("明确业务错误直接抛出且不查询 getOperation", async () => {
    const getOperation = vi.fn(async () => operation({}));
    await expect(
      runRoundtableOperation({
        operationId: "op-conflict",
        execute: async () => {
          throw Object.assign(new Error("conflict"), { code: "conflict" });
        },
        getOperation,
      }),
    ).rejects.toMatchObject({ code: "conflict", unresolved: false });
    expect(getOperation).not.toHaveBeenCalled();
  });

  it("结果不明确的异常也先查询原操作结果", async () => {
    const getOperation = vi.fn(async () => operation({ result: "done" }));
    const result = await runRoundtableOperation<string>({
      operationId: "op-unknown",
      execute: async () => {
        throw new Error("socket closed");
      },
      getOperation,
    });
    expect(result).toBe("done");
  });
});

describe("roundtable 文案映射", () => {
  it("成员状态按 i18n key 映射，不暴露内部英文枚举", () => {
    expect(resolveRoundtableMemberStatusId({ lastOutcome: "completed" })).toBe(
      "roundtable.member.status.completed",
    );
    expect(resolveRoundtableMemberStatusId({ lastOutcome: "interrupted" })).toBe(
      "roundtable.member.status.interrupted",
    );
    expect(resolveRoundtableMemberStatusId({ lastPhase: "running" })).toBe(
      "roundtable.member.status.running",
    );
    expect(resolveRoundtableMemberStatusId({ lastPhase: "prewarming" })).toBe(
      "roundtable.member.status.prewarming",
    );
    expect(resolveRoundtableMemberStatusId({ lastPhase: "error" })).toBe(
      "roundtable.member.status.error",
    );
    expect(resolveRoundtableMemberStatusId({ lastOutcome: "waiting" })).toBe(
      "roundtable.member.status.waiting",
    );
    expect(resolveRoundtableMemberStatusId({ lastPhase: "some_internal_phase" })).toBe(
      "roundtable.member.idle",
    );
    expect(resolveRoundtableMemberStatusId({})).toBe("roundtable.member.idle");
  });

  it("错误补充说明翻译已知 code，未知内部 code 不直接暴露", () => {
    const intl = {
      formatMessage: ({ id }: { id: string }) => `t:${id}`,
    };
    expect(resolveRoundtableErrorDetail(intl, "project.remote-project-required")).toBe(
      "t:chat.error.remoteProjectRequired",
    );
    expect(resolveRoundtableErrorDetail(intl, "internal_error")).toBeNull();
    expect(resolveRoundtableErrorDetail(intl, "   ")).toBeNull();
    expect(resolveRoundtableErrorDetail(intl, "连接已断开")).toBe("连接已断开");
  });
});

describe("roundtable B 阶段头部控制", () => {
  const delegatedGroup = group({ mode: "delegated", paused: false });

  it("委派能力可用时显示暂停/恢复主按钮；advisory、结束、断线与旧 Host 隐藏", () => {
    const canToggle = (overrides: Partial<Parameters<typeof resolveRoundtableHeaderControls>[0]>) =>
      resolveRoundtableHeaderControls({
        capabilities: delegatedCapabilities,
        group: delegatedGroup,
        snapshot: snapshot({ group: delegatedGroup, advisoryOnly: false }),
        disconnected: false,
        ...overrides,
      }).canTogglePause;

    expect(
      resolveRoundtableCapabilityView({
        state: "ready",
        capabilities: delegatedCapabilities,
        disconnected: false,
      }).delegationAvailable,
    ).toBe(true);
    expect(
      resolveRoundtableHeaderControls({
        capabilities: delegatedCapabilities,
        group: delegatedGroup,
        snapshot: snapshot({ group: delegatedGroup, advisoryOnly: false }),
        disconnected: false,
      }),
    ).toEqual({ canTogglePause: true, paused: false });

    // advisory 快照（存量组只读提示）、已结束、断线、旧 Host 缺 delegationAvailable 都不显示
    expect(
      canToggle({ group: group({ mode: "advisory" }), snapshot: snapshot({ advisoryOnly: true }) }),
    ).toBe(false);
    const ended = group({ mode: "delegated", status: "ended" });
    expect(
      canToggle({ group: ended, snapshot: snapshot({ group: ended, advisoryOnly: false }) }),
    ).toBe(false);
    expect(canToggle({ disconnected: true })).toBe(false);
    expect(canToggle({ capabilities })).toBe(false);
  });

  it("暂停态展示「已暂停 · 仍有 N 项运行」，无运行委派只显示已暂停", () => {
    const capability = resolveRoundtableCapabilityView({
      state: "ready",
      capabilities: delegatedCapabilities,
      disconnected: false,
    });
    const pausedGroup = group({ mode: "delegated", paused: true });
    const base = {
      group: pausedGroup,
      capability,
      leaderMissing: false,
      leaderNotReady: false,
    };

    const paused = resolveRoundtableHeaderStatusView({
      ...base,
      snapshot: snapshot({ group: pausedGroup, advisoryOnly: false }),
    });
    expect(paused).toEqual({ labelId: "roundtable.status.paused", tone: "warning" });

    const pausedWithRunning = resolveRoundtableHeaderStatusView({
      ...base,
      snapshot: snapshot({
        group: pausedGroup,
        advisoryOnly: false,
        delegations: [
          delegation({ delegationId: "d1", status: "running" }),
          delegation({ delegationId: "d2", status: "stopping" }),
          delegation({ delegationId: "d3", status: "delivered" }),
        ],
      }),
    });
    expect(pausedWithRunning.labelId).toBe("roundtable.status.pausedWithRunning");
    expect(pausedWithRunning.count).toBe(2);
    expect(zhCN["roundtable.status.pausedWithRunning"]?.replace("{count}", "2")).toBe(
      "已暂停 · 仍有 2 项运行",
    );
    expect(zhCN["roundtable.status.paused"]).toBe("已暂停");
    expect(
      resolveRoundtableHeaderControls({
        capabilities: delegatedCapabilities,
        group: pausedGroup,
        snapshot: snapshot({ group: pausedGroup, advisoryOnly: false }),
        disconnected: false,
      }),
    ).toEqual({ canTogglePause: true, paused: true });
  });
});

describe("roundtable B 阶段进度", () => {
  const delegatedGroup = group({ mode: "delegated" });

  it("按非 create 委派统计，reserved 成员不计入分母，并给出下一步与最近失败原因", () => {
    const progress = buildRoundtableProgress(
      snapshot({
        group: delegatedGroup,
        advisoryOnly: false,
        members: [
          member({ sessionId: "m1", state: "active" }),
          member({ sessionId: "m-reserved", state: "reserved" }),
        ],
        delegations: [
          delegation({
            delegationId: "d-create",
            sessionId: "m-reserved",
            kind: "create",
            status: "pending",
            createdAt: 1,
          }),
          // reserved 成员即使出现非 create 委派也不计入进度
          delegation({
            delegationId: "d-reserved-assign",
            sessionId: "m-reserved",
            kind: "assign",
            status: "running",
            createdAt: 2,
          }),
          delegation({
            delegationId: "d-delivered",
            sessionId: "m1",
            status: "delivered",
            createdAt: 10,
            updatedAt: 10,
          }),
          delegation({
            delegationId: "d-failed",
            sessionId: "m1",
            kind: "followup",
            status: "failed",
            createdAt: 20,
            updatedAt: 50,
            error: "成员忙",
          }),
          delegation({
            delegationId: "d-blocked",
            sessionId: "m1",
            status: "blocked",
            createdAt: 30,
            updatedAt: 30,
          }),
          delegation({
            delegationId: "d-interrupted",
            sessionId: "m1",
            kind: "retry",
            status: "interrupted",
            createdAt: 40,
            updatedAt: 40,
          }),
          delegation({
            delegationId: "d-running",
            sessionId: "m1",
            status: "running",
            createdAt: 60,
            updatedAt: 60,
          }),
          delegation({
            delegationId: "d-pending",
            sessionId: "m1",
            kind: "followup",
            status: "pending",
            createdAt: 5,
            updatedAt: 5,
          }),
        ],
      }),
    );

    expect(progress.hasDelegations).toBe(true);
    expect(progress.total).toBe(6);
    expect(progress.delivered).toBe(1);
    expect(progress.running).toBe(1);
    expect(progress.pending).toBe(1);
    expect(progress.blocked).toBe(3);
    expect(progress.next).toMatchObject({
      delegationId: "d-pending",
      sessionId: "m1",
      kindId: "roundtable.delegation.kind.followup",
      statusId: "roundtable.delegation.status.pending",
    });
    expect(progress.lastFailure).toMatchObject({
      delegationId: "d-failed",
      sessionId: "m1",
      statusId: "roundtable.delegation.status.failed",
      errorText: "成员忙",
    });
  });

  it("没有委派时返回空进度", () => {
    expect(
      buildRoundtableProgress(
        snapshot({ group: delegatedGroup, advisoryOnly: false, delegations: [] }),
      ),
    ).toMatchObject({
      hasDelegations: false,
      delivered: 0,
      total: 0,
      next: null,
      lastFailure: null,
    });
  });
});

describe("roundtable B 阶段成员徽标与操作", () => {
  it("成员状态徽标映射：准备中、接管中、你在负责、已停用", () => {
    expect(resolveRoundtableMemberBadgeIds(member({ state: "reserved" }))).toEqual([
      "roundtable.member.badge.reserved",
    ]);
    expect(resolveRoundtableMemberBadgeIds(member({ controlMode: "taking_over" }))).toEqual([
      "roundtable.member.badge.takingOver",
    ]);
    expect(resolveRoundtableMemberBadgeIds(member({ controlMode: "human" }))).toEqual([
      "roundtable.member.badge.human",
    ]);
    expect(resolveRoundtableMemberBadgeIds(member({ disabledBy: "human" }))).toEqual([
      "roundtable.member.badge.disabled",
    ]);
    expect(
      resolveRoundtableMemberBadgeIds(member({ controlMode: "human", disabledBy: "human" })),
    ).toEqual(["roundtable.member.badge.human", "roundtable.member.badge.disabled"]);
    expect(resolveRoundtableMemberBadgeIds(member())).toEqual([]);
  });

  it("接管/交还/停止按控制态与委派状态约束，advisory 组不显示接管、交还与停止", () => {
    const auto = resolveRoundtableMemberActions({
      member: member({ controlMode: "auto" }),
      delegations: [delegation({ status: "running" })],
      canControlDelegation: true,
    });
    expect(auto).toMatchObject({
      canTakeover: true,
      canRelease: false,
      takingOver: false,
      canStop: true,
      stopPending: false,
      openSession: false,
    });

    // 只有已交付委派时不能停止
    expect(
      resolveRoundtableMemberActions({
        member: member(),
        delegations: [delegation({ status: "delivered" })],
        canControlDelegation: true,
      }).canStop,
    ).toBe(false);

    // 委派已是 stopping：显示停止中且不可重复提交
    const stopping = resolveRoundtableMemberActions({
      member: member(),
      delegations: [delegation({ status: "stopping" })],
      canControlDelegation: true,
    });
    expect(stopping.stopPending).toBe(true);
    expect(stopping.canStop).toBe(true);

    // 接管中：不可重复接管或交还
    const takingOver = resolveRoundtableMemberActions({
      member: member({ controlMode: "taking_over" }),
      delegations: [],
      canControlDelegation: true,
    });
    expect(takingOver).toMatchObject({
      takingOver: true,
      canTakeover: false,
      canRelease: false,
    });

    // 人工接管完成：可交还统筹并打开原会话
    const human = resolveRoundtableMemberActions({
      member: member({ controlMode: "human" }),
      delegations: [],
      canControlDelegation: true,
    });
    expect(human).toMatchObject({
      canRelease: true,
      openSession: true,
      canTakeover: false,
    });

    // reserved 成员准备中，不提供接管
    expect(
      resolveRoundtableMemberActions({
        member: member({ state: "reserved" }),
        delegations: [],
        canControlDelegation: true,
      }).canTakeover,
    ).toBe(false);

    // advisory 组（或能力关闭/断线）不显示接管、交还与停止
    const advisory = resolveRoundtableMemberActions({
      member: member({ controlMode: "auto" }),
      delegations: [delegation({ status: "running" })],
      canControlDelegation: false,
    });
    expect(advisory).toMatchObject({
      canTakeover: false,
      canRelease: false,
      takingOver: false,
      canStop: false,
    });
  });
});

describe("roundtable B 阶段错误与委派文案", () => {
  const intl = {
    formatMessage: ({ id }: { id: string }) => `t:${id}`,
  };

  it("quota_exceeded 映射为可读文案且不重复拼接，未知 code 不暴露", () => {
    expect(resolveRoundtableOperationErrorId("quota_exceeded")).toBe(
      "roundtable.error.quotaExceeded",
    );
    expect(resolveRoundtableErrorDetail(intl, "quota_exceeded")).toBe(
      "t:roundtable.error.quotaExceeded",
    );
    expect(formatRoundtableErrorCode({ code: "quota_exceeded" })).toBe("quota_exceeded");
    expect(zhCN["roundtable.error.quotaExceeded"]).toBe("超出成员限额，请减少成员或调整上限");

    const quotaError = Object.assign(new Error("quota_exceeded"), { code: "quota_exceeded" });
    expect(formatRoundtableOperationError(intl, quotaError)).toBe(
      "t:roundtable.error.quotaExceeded",
    );

    const conflictError = Object.assign(new Error("已暂停调度"), { code: "conflict" });
    expect(formatRoundtableOperationError(intl, conflictError)).toBe(
      "t:roundtable.error.conflict · 已暂停调度",
    );
    expect(resolveRoundtableErrorDetail(intl, "unknown_internal_code")).toBeNull();
  });

  it("委派状态与类型全部映射为 i18n key，未知值回退为通用文案", () => {
    expect(resolveRoundtableDelegationStatusId("pending")).toBe(
      "roundtable.delegation.status.pending",
    );
    expect(resolveRoundtableDelegationStatusId("running")).toBe(
      "roundtable.delegation.status.running",
    );
    expect(resolveRoundtableDelegationStatusId("blocked")).toBe(
      "roundtable.delegation.status.blocked",
    );
    expect(resolveRoundtableDelegationStatusId("some_internal_status")).toBe(
      "roundtable.delegation.status.unknown",
    );
    expect(resolveRoundtableDelegationKindId("create")).toBe("roundtable.delegation.kind.create");
    expect(resolveRoundtableDelegationKindId("assign")).toBe("roundtable.delegation.kind.assign");
    expect(resolveRoundtableDelegationKindId(undefined)).toBe("roundtable.delegation.kind.unknown");
  });
});

describe("roundtable 选项与标题", () => {
  it("默认桌名取目标首行并截断，空目标使用回退文案", () => {
    expect(deriveRoundtableTitle("\n  完成发布检查  \n细节", "新圆桌")).toBe("完成发布检查");
    expect(deriveRoundtableTitle("   ", "新圆桌")).toBe("新圆桌");
  });

  it("加人选项排除归档、已在成员与跨工作区会话并去重", () => {
    const options = filterAddableSessionOptions({
      workspacePath: "E:/ws",
      workspaceIdentity: "ws-1",
      excludeSessionIds: new Set(["m1"]),
      tasks: [
        { taskId: "m1", title: "已在桌内", workspacePath: "E:/ws", workspaceIdentity: "ws-1" },
        { taskId: "m2", title: "可加入", workspacePath: "E:/ws", workspaceIdentity: "ws-1" },
        { taskId: "m2", title: "重复", workspacePath: "E:/ws", workspaceIdentity: "ws-1" },
        {
          taskId: "m3",
          title: "已归档",
          workspacePath: "E:/ws",
          workspaceIdentity: "ws-1",
          archived: true,
        },
        { taskId: "m4", title: "别的项目", workspacePath: "E:/other", workspaceIdentity: "ws-2" },
      ],
    });
    expect(options.map((option) => option.taskId)).toEqual(["m2"]);
  });
});
