import { describe, expect, it, vi } from "vitest";

import {
  getRoundtableIntegrationControlService,
  type RoundtableIntegrationControlService,
} from "./contract.js";
import type {
  CoordinationCandidatePublic,
  CoordinationIntegrationPublic,
  CoordinationLandingPublic,
} from "./integrationTypes.js";
import { resolveRoundtableCapabilityView } from "./pure.js";
import {
  resolveRoundtableIntegrationReasonId,
  resolveRoundtableIntegrationStatusId,
  resolveRoundtableIntegrationStatusTone,
  resolveRoundtableIntegrationView,
  resolveRoundtableLandingResultId,
  resolveRoundtableLandingStatusId,
  shouldShowRoundtableIntegrationSection,
} from "./integrationPure.js";
import {
  authorizeRoundtableLanding,
  cancelRoundtableIntegration,
  revokeRoundtableLandingAuthorization,
  submitRoundtableIntegrationDecision,
} from "./operations.js";
import { formatRoundtableOperationError, resolveRoundtableOperationErrorId } from "./errorIds.js";
import enUS from "../i18n/locales/en-US.js";
import esES from "../i18n/locales/es-ES.js";
import hiIN from "../i18n/locales/hi-IN.js";
import idID from "../i18n/locales/id-ID.js";
import jaJP from "../i18n/locales/ja-JP.js";
import koKR from "../i18n/locales/ko-KR.js";
import ptBR from "../i18n/locales/pt-BR.js";
import ruRU from "../i18n/locales/ru-RU.js";
import trTR from "../i18n/locales/tr-TR.js";
import zhCN from "../i18n/locales/zh-CN.js";

function candidate(
  overrides: Partial<CoordinationCandidatePublic> = {},
): CoordinationCandidatePublic {
  return {
    candidateId: "cand-1",
    planId: "plan-1",
    planVersion: 1,
    status: "verified",
    baseCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    candidateCommit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    inputCommits: ["cccccccccccccccccccccccccccccccccccccccc"],
    conflictPaths: [],
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

function landing(overrides: Partial<CoordinationLandingPublic> = {}): CoordinationLandingPublic {
  return {
    landingId: "land-1",
    planId: "plan-1",
    candidateId: "cand-1",
    planVersion: 1,
    status: "pending_authorization",
    targetBranch: "main",
    attempts: 0,
    updatedAt: 100,
    ...overrides,
  };
}

function integration(
  overrides: Partial<CoordinationIntegrationPublic> = {},
): CoordinationIntegrationPublic {
  return {
    planId: "plan-1",
    groupId: "g1",
    version: 1,
    status: "pending_landing",
    inputs: [
      {
        inputId: "in-1",
        order: 1,
        sessionId: "sess-a",
        commit: "cccccccccccccccccccccccccccccccccccccccc",
        status: "merged",
        createdAt: 100,
        updatedAt: 100,
      },
    ],
    candidate: candidate(),
    landing: landing(),
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

const intl = {
  formatMessage: ({ id }: { id: string }) => `t:${id}`,
};

const zhIntl = {
  formatMessage: ({ id }: { id: string }) =>
    (zhCN as Record<string, string>)[id] ?? `missing:${id}`,
};

describe("roundtable D 阶段集成视图与状态映射", () => {
  it("缺 integration 返回 null，面板展示条件在旧 Host / 结束桌 / advisory 桌下正确收敛", () => {
    expect(resolveRoundtableIntegrationView(undefined)).toBeNull();
    expect(resolveRoundtableIntegrationView(null)).toBeNull();

    expect(
      shouldShowRoundtableIntegrationSection({
        integration: undefined,
        integrationAvailable: true,
        groupMode: "delegated",
        groupStatus: "active",
      }),
    ).toBe(true);
    expect(
      shouldShowRoundtableIntegrationSection({
        integration: undefined,
        integrationAvailable: false,
        groupMode: "delegated",
        groupStatus: "active",
      }),
    ).toBe(false);
    expect(
      shouldShowRoundtableIntegrationSection({
        integration: undefined,
        integrationAvailable: true,
        groupMode: "delegated",
        groupStatus: "ended",
      }),
    ).toBe(false);
    expect(
      shouldShowRoundtableIntegrationSection({
        integration: undefined,
        integrationAvailable: true,
        groupMode: "advisory",
        groupStatus: "active",
      }),
    ).toBe(false);
    // 已结束桌仍展示历史集成投影。
    expect(
      shouldShowRoundtableIntegrationSection({
        integration: integration({ status: "landed" }),
        integrationAvailable: false,
        groupMode: "delegated",
        groupStatus: "ended",
      }),
    ).toBe(true);
  });

  it("计划状态全部映射为 i18n key 与色调，未知状态回退通用文案", () => {
    const cases: Array<[string, string, string]> = [
      ["collecting", "roundtable.integration.status.collecting", "neutral"],
      ["merging", "roundtable.integration.status.merging", "progress"],
      ["merge_conflict", "roundtable.integration.status.mergeConflict", "warning"],
      ["verifying", "roundtable.integration.status.verifying", "progress"],
      ["verified", "roundtable.integration.status.verified", "success"],
      ["rework_pending", "roundtable.integration.status.reworkPending", "warning"],
      ["pending_landing", "roundtable.integration.status.pendingLanding", "warning"],
      ["landing", "roundtable.integration.status.landing", "progress"],
      ["landed", "roundtable.integration.status.landed", "success"],
      ["landed_recheck_failed", "roundtable.integration.status.landedRecheckFailed", "danger"],
      ["blocked", "roundtable.integration.status.blocked", "danger"],
      ["stale", "roundtable.integration.status.stale", "warning"],
      ["cancelled", "roundtable.integration.status.cancelled", "neutral"],
      ["internal_status", "roundtable.integration.status.unknown", "neutral"],
    ];
    for (const [status, key, tone] of cases) {
      expect(resolveRoundtableIntegrationStatusId(status)).toBe(key);
      expect(resolveRoundtableIntegrationStatusTone(status)).toBe(tone);
      expect(zhIntl.formatMessage({ id: key })).not.toContain("missing:");
    }
    expect(resolveRoundtableIntegrationStatusId(undefined)).toBe(
      "roundtable.integration.status.unknown",
    );
  });

  it("领域原因全部映射为 i18n key，未知原因回退通用文案且不暴露内部 code", () => {
    const reasons = [
      "inputs_incomplete",
      "commit_missing",
      "merge_conflict",
      "merge_failed",
      "base_changed",
      "input_changed",
      "gate_missing",
      "gate_pending",
      "gate_changed",
      "check_failed",
      "check_parser_unsupported",
      "resource_waiting",
      "rework_limit_reached",
      "authorization_missing",
      "authorization_stale",
      "dirty_worktree",
      "untracked_conflict",
      "ignored_conflict",
      "non_fast_forward",
      "target_busy",
      "not_git",
      "target_branch_missing",
      "isolation_unavailable",
      "executor_lost",
      "outcome_unknown",
      "draft_recheck_failed",
    ];
    for (const reason of reasons) {
      const key = resolveRoundtableIntegrationReasonId(reason);
      expect(key).toBeTruthy();
      expect(key).not.toBe("roundtable.integration.reason.unknown");
      expect(zhIntl.formatMessage({ id: key! })).not.toContain("missing:");
    }
    expect(resolveRoundtableIntegrationReasonId("internal_secret_reason")).toBe(
      "roundtable.integration.reason.unknown",
    );
    expect(resolveRoundtableIntegrationReasonId(null)).toBeNull();
    expect(resolveRoundtableIntegrationReasonId(undefined)).toBeNull();
    expect(zhCN["roundtable.integration.reason.outcomeUnknown"]).toBe(
      "落地结果未知，请核实目标分支",
    );
  });

  it("输入/候选/落地视图派生短哈希、冲突路径与落地结果文案", () => {
    const view = resolveRoundtableIntegrationView(
      integration({
        status: "blocked",
        reason: "dirty_worktree",
        inputs: [
          {
            inputId: "in-1",
            order: 1,
            sessionId: "sess-a",
            commit: "11111112222222",
            branchName: "feat/a",
            status: "merged",
            createdAt: 1,
            updatedAt: 1,
          },
          {
            inputId: "in-2",
            order: 2,
            sessionId: "sess-b",
            commit: "33333334444444",
            status: "conflict",
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        candidate: candidate({
          status: "merge_conflict",
          conflictPaths: ["src/a.ts", "src/b.ts"],
          reworkAttempt: 2,
        }),
        landing: landing({
          status: "blocked",
          beforeCommit: "99999998888888",
          blockedReason: "dirty_worktree",
          resultCode: "landing_blocked",
          attempts: 2,
        }),
      }),
    );
    expect(view).not.toBeNull();
    expect(view?.reasonId).toBe("roundtable.integration.reason.dirtyWorktree");
    expect(view?.inputs[0]).toMatchObject({
      shortCommit: "1111111",
      statusLabelId: "roundtable.integration.inputStatus.merged",
      statusTone: "success",
    });
    expect(view?.inputs[1]).toMatchObject({
      statusLabelId: "roundtable.integration.inputStatus.conflict",
      statusTone: "warning",
    });
    expect(view?.candidate).toMatchObject({
      candidateShort: "bbbbbbb",
      baseShort: "aaaaaaa",
      statusLabelId: "roundtable.integration.candidateStatus.mergeConflict",
      statusTone: "warning",
      conflictPaths: ["src/a.ts", "src/b.ts"],
      reworkAttempt: 2,
    });
    expect(view?.landing).toMatchObject({
      statusLabelId: "roundtable.landing.status.blocked",
      statusTone: "danger",
      beforeShort: "9999999",
      blockedReasonId: "roundtable.integration.reason.dirtyWorktree",
      resultId: "roundtable.landing.result.landingBlocked",
      attempts: 2,
    });

    expect(resolveRoundtableLandingResultId("landing_unknown")).toBe(
      "roundtable.landing.result.landingUnknown",
    );
    expect(resolveRoundtableLandingResultId("internal_result")).toBe(
      "roundtable.landing.result.unknown",
    );
    expect(resolveRoundtableLandingResultId(null)).toBeNull();
    expect(resolveRoundtableLandingStatusId("landed_recheck_failed")).toBe(
      "roundtable.landing.status.landedRecheckFailed",
    );
  });

  it("动作可用性按状态收敛：未授权只给授权，已授权只给撤权，冲突给决策，终态全部关闭", () => {
    const pendingAuthorization = resolveRoundtableIntegrationView(integration());
    expect(pendingAuthorization?.actions).toEqual({
      canAuthorize: true,
      canRevoke: false,
      canDecide: false,
      canCancel: true,
    });
    expect(pendingAuthorization?.authorizationRequest).toEqual({
      planId: "plan-1",
      planVersion: 1,
      targetBranch: "main",
      expectedBaseCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });

    const authorized = resolveRoundtableIntegrationView(
      integration({
        status: "pending_landing",
        landing: landing({
          status: "pending_landing",
          authorization: {
            targetBranch: "main",
            expectedBaseCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            planVersion: 1,
            authVersion: 2,
            authorizedBy: "human",
            authorizedAt: 200,
          },
        }),
      }),
    );
    expect(authorized?.actions).toEqual({
      canAuthorize: false,
      canRevoke: true,
      canDecide: false,
      canCancel: true,
    });
    expect(authorized?.authorizationRequest).toBeNull();
    expect(authorized?.landing?.authorization).toEqual({
      planVersion: 1,
      targetBranch: "main",
      expectedBaseShort: "aaaaaaa",
      authVersion: 2,
    });

    const conflict = resolveRoundtableIntegrationView(
      integration({
        status: "merge_conflict",
        reason: "merge_conflict",
        candidate: candidate({ status: "merge_conflict" }),
        landing: undefined,
      }),
    );
    expect(conflict?.actions).toEqual({
      canAuthorize: false,
      canRevoke: false,
      canDecide: true,
      canCancel: true,
    });

    const staging = resolveRoundtableIntegrationView(
      integration({
        status: "landing",
        landing: landing({ status: "landing" }),
      }),
    );
    expect(staging?.actions).toEqual({
      canAuthorize: false,
      canRevoke: false,
      canDecide: false,
      canCancel: false,
    });

    const landed = resolveRoundtableIntegrationView(
      integration({
        status: "landed",
        landing: landing({
          status: "landed",
          beforeCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          afterCommit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          attempts: 1,
        }),
      }),
    );
    expect(landed?.actions).toEqual({
      canAuthorize: false,
      canRevoke: false,
      canDecide: false,
      canCancel: false,
    });

    // 缺目标分支时不能拼出授权请求，也不显示授权入口。
    const missingTarget = resolveRoundtableIntegrationView(integration({ landing: undefined }));
    expect(missingTarget?.actions.canAuthorize).toBe(false);
    expect(missingTarget?.authorizationRequest).toBeNull();
  });

  it("能力握手 integrationAvailable 在旧 Host 缺字段时按 false 处理", () => {
    const legacy = resolveRoundtableCapabilityView({
      state: "ready",
      capabilities: {
        protocolVersion: 1,
        coordinationEnabled: true,
        runtimeAvailable: true,
        advisoryOnly: false,
      },
      disconnected: false,
    });
    expect(legacy.integrationAvailable).toBe(false);

    const current = resolveRoundtableCapabilityView({
      state: "ready",
      capabilities: {
        protocolVersion: 1,
        coordinationEnabled: true,
        runtimeAvailable: true,
        advisoryOnly: false,
        integrationAvailable: true,
      },
      disconnected: false,
    });
    expect(current.integrationAvailable).toBe(true);
  });

  it("旧 Host 缺集成方法时 getter 返回 null，方法齐全时返回同一服务", () => {
    expect(getRoundtableIntegrationControlService(undefined)).toBeNull();
    expect(getRoundtableIntegrationControlService({} as never)).toBeNull();
    expect(
      getRoundtableIntegrationControlService({
        sessionCoordinationService: {
          getOperation: vi.fn(),
          getIntegrationStatus: vi.fn(),
          authorizeLanding: vi.fn(),
        },
      } as never),
    ).toBeNull();

    const service = {
      getOperation: vi.fn(),
      getIntegrationStatus: vi.fn(),
      authorizeLanding: vi.fn(),
      revokeLandingAuthorization: vi.fn(),
      submitIntegrationDecision: vi.fn(),
      cancelIntegration: vi.fn(),
    };
    expect(
      getRoundtableIntegrationControlService({
        sessionCoordinationService: service,
      } as never),
    ).toBe(service);
  });
});

describe("roundtable D 阶段集成写操作与错误映射", () => {
  function mockService() {
    const result = integration({
      status: "pending_landing",
      landing: landing({ status: "pending_landing" }),
    });
    return {
      getOperation: vi.fn(async () => ({
        operationId: "op-1",
        kind: "authorize_landing",
        status: "completed" as const,
        createdAt: 1,
        updatedAt: 1,
      })),
      getIntegrationStatus: vi.fn(async () => ({ integration: result })),
      authorizeLanding: vi.fn(async () => ({ integration: result })),
      revokeLandingAuthorization: vi.fn(async () => ({ integration: result })),
      submitIntegrationDecision: vi.fn(async () => ({ integration: result })),
      cancelIntegration: vi.fn(async () => ({ integration: result })),
    } satisfies RoundtableIntegrationControlService;
  }

  it("授权/撤权/决策/取消透传参数并复用 operationId", async () => {
    const service = mockService();
    const authorized = await authorizeRoundtableLanding({
      service,
      operationId: "op-authorize",
      groupId: "g1",
      planId: "plan-1",
      planVersion: 2,
      targetBranch: "main",
      expectedBaseCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      rationale: "人工授权",
    });
    expect(service.authorizeLanding).toHaveBeenCalledWith({
      groupId: "g1",
      planId: "plan-1",
      planVersion: 2,
      targetBranch: "main",
      expectedBaseCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      operationId: "op-authorize",
      rationale: "人工授权",
    });
    expect(authorized.planId).toBe("plan-1");

    await revokeRoundtableLandingAuthorization({
      service,
      operationId: "op-revoke",
      groupId: "g1",
      planId: "plan-1",
    });
    expect(service.revokeLandingAuthorization).toHaveBeenCalledWith({
      groupId: "g1",
      planId: "plan-1",
      operationId: "op-revoke",
    });

    await submitRoundtableIntegrationDecision({
      service,
      operationId: "op-decide",
      groupId: "g1",
      planId: "plan-1",
      decision: "request_rework",
      note: "请修正冲突文件",
    });
    expect(service.submitIntegrationDecision).toHaveBeenCalledWith({
      groupId: "g1",
      planId: "plan-1",
      decision: "request_rework",
      note: "请修正冲突文件",
      operationId: "op-decide",
    });

    await cancelRoundtableIntegration({
      service,
      operationId: "op-cancel",
      groupId: "g1",
      planId: "plan-1",
    });
    expect(service.cancelIntegration).toHaveBeenCalledWith({
      groupId: "g1",
      planId: "plan-1",
      operationId: "op-cancel",
    });
  });

  it("outcome_unknown 与领域错误码走可读文案，通用错误仍按既有映射", () => {
    expect(resolveRoundtableOperationErrorId("outcome_unknown")).toBe(
      "roundtable.integration.error.outcomeUnknown",
    );
    expect(formatRoundtableOperationError(zhIntl, { code: "outcome_unknown" })).toBe(
      "落地结果未知，请核实目标分支",
    );
    expect(formatRoundtableOperationError(intl, { code: "conflict" })).toBe(
      "t:roundtable.error.conflict",
    );
    expect(zhCN["roundtable.integration.error.outcomeUnknown"]).toBe(
      "落地结果未知，请核实目标分支",
    );
  });

  it("写操作失败时原样抛出错误供弹窗展示", async () => {
    const service = mockService();
    service.authorizeLanding.mockRejectedValueOnce(
      Object.assign(new Error("授权参数与当前计划快照不一致，请刷新后重试"), {
        code: "conflict",
      }),
    );
    await expect(
      authorizeRoundtableLanding({
        service,
        operationId: "op-authorize-fail",
        groupId: "g1",
        planId: "plan-1",
        planVersion: 1,
        targetBranch: "main",
        expectedBaseCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      }),
    ).rejects.toThrow("授权参数与当前计划快照不一致，请刷新后重试");
  });
});

describe("roundtable D 阶段 10 个 locale 文案完整性", () => {
  it("全部集成与落地 key 在 10 个 locale 均有非空文案", () => {
    const locales: Array<[string, Record<string, string>]> = [
      ["zh-CN", zhCN as Record<string, string>],
      ["en-US", enUS as Record<string, string>],
      ["ja-JP", jaJP as Record<string, string>],
      ["ko-KR", koKR as Record<string, string>],
      ["es-ES", esES as Record<string, string>],
      ["pt-BR", ptBR as Record<string, string>],
      ["ru-RU", ruRU as Record<string, string>],
      ["id-ID", idID as Record<string, string>],
      ["hi-IN", hiIN as Record<string, string>],
      ["tr-TR", trTR as Record<string, string>],
    ];
    const zhMessages = zhCN as Record<string, string>;
    const keys = Object.keys(zhMessages).filter(
      (key) => key.startsWith("roundtable.integration.") || key.startsWith("roundtable.landing."),
    );
    expect(keys.length).toBeGreaterThanOrEqual(120);
    for (const [localeName, messages] of locales) {
      for (const key of keys) {
        expect(messages[key], `${localeName} missing ${key}`).toBeTruthy();
      }
    }
  });
});
