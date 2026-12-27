import { describe, expect, it, vi } from "vitest";

import type {
  CoordinationCapabilities,
  CoordinationGroupPublic,
  CoordinationOperationPublic,
  CoordinationRoundtableSnapshot,
  CoordinationWorktreeChanges,
} from "./contract.js";
import { resolveRoundtableErrorDetail } from "./errorIds.js";
import { RoundtableOperationError, runRoundtableOperation } from "./operations.js";
import {
  analyzeWorktreeChanges,
  buildPendingItems,
  deriveRoundtableTitle,
  filterAddableSessionOptions,
  resolveRoundtableCapabilityView,
  resolveRoundtableMemberStatusId,
} from "./pure.js";

function group(overrides: Partial<CoordinationGroupPublic> = {}): CoordinationGroupPublic {
  return {
    groupId: "g1",
    title: "圆桌",
    workspaceKey: "ws-1",
    workspacePath: "E:/ws",
    enabled: true,
    status: "active",
    mode: "advisory",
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
    advisoryOnly: true,
    ...overrides,
  };
}

const capabilities: CoordinationCapabilities = {
  protocolVersion: 1,
  coordinationEnabled: true,
  runtimeAvailable: true,
  advisoryOnly: true,
};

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
