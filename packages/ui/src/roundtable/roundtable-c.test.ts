import { describe, expect, it, vi } from "vitest";

import type {
  CoordinationExecutionStatus,
  CoordinationWorkOrderPublic,
  RoundtableExecutionControlService,
} from "./contract.js";
import {
  formatRoundtableCheckConfigError,
  formatRoundtableOperationError,
  resolveRoundtableErrorDetail,
  resolveRoundtableWorkOrderCodeDetail,
} from "./errorIds.js";
import {
  isRoundtableWorkOrderActive,
  resolveRoundtableCheckConfigStateTone,
  resolveRoundtableExecutionView,
  resolveRoundtableWorkOrderEvidenceId,
  resolveRoundtableWorkOrderKindId,
  resolveRoundtableWorkOrderStatusId,
  resolveRoundtableWorkOrderStatusTone,
  resolveRoundtableWorkOrderStepStatusId,
  resolveRoundtableWorkOrderStepStatusTone,
  sortRoundtableWorkOrders,
} from "./executionPure.js";
import { approveRoundtableCheckConfig } from "./operations.js";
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

function execution(
  overrides: Partial<CoordinationExecutionStatus> = {},
): CoordinationExecutionStatus {
  return {
    available: true,
    degradationReasons: [],
    leaderWorkspaceAvailable: true,
    checkConfig: {
      configured: true,
      valid: true,
      currentVersion: "v-current",
      approvedVersion: "v-current",
      approved: true,
      pendingApproval: false,
    },
    ...overrides,
  };
}

function workOrder(
  overrides: Partial<CoordinationWorkOrderPublic> = {},
): CoordinationWorkOrderPublic {
  return {
    workOrderId: "wo-1",
    groupId: "g1",
    kind: "check",
    title: "类型检查",
    status: "succeeded",
    recipeId: "recipe-1",
    resourcePool: "build",
    attemptCount: 1,
    evidenceKind: "check_passed",
    createdAt: 1_000,
    steps: [],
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

describe("roundtable C 阶段执行能力与门禁视图", () => {
  it("快照缺 execution 时返回 null，界面隐藏 C 阶段区块", () => {
    expect(resolveRoundtableExecutionView(undefined)).toBeNull();
  });

  it("隔离不可用时统一提示只能协调，未配置门禁展示缺少验收规则", () => {
    const view = resolveRoundtableExecutionView(
      execution({
        available: false,
        leaderWorkspaceAvailable: false,
        degradationReasons: ["isolation_unavailable", "check_config_missing"],
        checkConfig: {
          configured: false,
          valid: false,
          approved: false,
          pendingApproval: false,
        },
      }),
    );
    expect(view).toEqual({
      available: false,
      degradationReasonId: "roundtable.execution.unavailable",
      checkConfig: {
        state: "missing",
        stateLabelId: "roundtable.checkConfig.missing",
        canApprove: false,
      },
    });
    expect(zhCN["roundtable.execution.unavailable"]).toBe("当前环境只能协调，不能自动执行命令");
    expect(zhCN["roundtable.checkConfig.missing"]).toBe("缺少验收规则");
  });

  it("仅缺统筹受管副本时提示工作副本未就绪，门禁已批准仍保持成功态", () => {
    const view = resolveRoundtableExecutionView(
      execution({
        available: false,
        leaderWorkspaceAvailable: false,
        degradationReasons: ["no_leader_workspace"],
      }),
    );
    expect(view?.degradationReasonId).toBe("roundtable.execution.degraded.noLeaderWorkspace");
    expect(view?.checkConfig.state).toBe("approved");
    expect(view?.checkConfig.stateLabelId).toBe("roundtable.checkConfig.approved");
    expect(resolveRoundtableCheckConfigStateTone("approved")).toBe("success");
  });

  it("门禁状态按未配置 > 无效 > 待复核 > 已批准推导，待复核需版本指纹才能批准", () => {
    const pending = resolveRoundtableExecutionView(
      execution({
        checkConfig: {
          configured: true,
          valid: true,
          currentVersion: "v2",
          approvedVersion: "v1",
          approved: false,
          pendingApproval: true,
        },
      }),
    );
    expect(pending).toMatchObject({
      available: true,
      degradationReasonId: null,
      checkConfig: {
        state: "pending",
        stateLabelId: "roundtable.checkConfig.pending",
        currentVersion: "v2",
        canApprove: true,
      },
    });
    expect(zhCN["roundtable.checkConfig.pending"]).toBe("门禁配置待复核");
    expect(zhCN["roundtable.checkConfig.approve"]).toBe("批准此配置");
    expect(resolveRoundtableCheckConfigStateTone("pending")).toBe("warning");

    const pendingWithoutVersion = resolveRoundtableExecutionView(
      execution({
        checkConfig: {
          configured: true,
          valid: true,
          approved: false,
          pendingApproval: true,
        },
      }),
    );
    expect(pendingWithoutVersion?.checkConfig.canApprove).toBe(false);

    const invalid = resolveRoundtableExecutionView(
      execution({
        checkConfig: {
          configured: true,
          valid: false,
          currentVersion: "v2",
          approved: false,
          pendingApproval: false,
        },
      }),
    );
    expect(invalid?.checkConfig).toMatchObject({
      state: "invalid",
      stateLabelId: "roundtable.checkConfig.invalid",
      canApprove: false,
    });
    expect(resolveRoundtableCheckConfigStateTone("invalid")).toBe("danger");
  });
});

describe("roundtable C 阶段工单状态与排序", () => {
  it("工单状态全部映射为 i18n key；自由命令成功显示已完成，正式检查才显示已通过", () => {
    expect(resolveRoundtableWorkOrderStatusId("queued")).toBe("roundtable.workOrder.status.queued");
    expect(resolveRoundtableWorkOrderStatusId("waiting_resource")).toBe(
      "roundtable.workOrder.status.waitingResource",
    );
    expect(resolveRoundtableWorkOrderStatusId("running")).toBe(
      "roundtable.workOrder.status.running",
    );
    expect(resolveRoundtableWorkOrderStatusId("succeeded", "check")).toBe(
      "roundtable.workOrder.status.succeeded",
    );
    // 自由命令成功只算排障证据，不能冒充「验证通过」。
    expect(resolveRoundtableWorkOrderStatusId("succeeded", "command")).toBe(
      "roundtable.workOrder.status.completed",
    );
    expect(resolveRoundtableWorkOrderStatusId("failed")).toBe("roundtable.workOrder.status.failed");
    expect(resolveRoundtableWorkOrderStatusId("needs_review")).toBe(
      "roundtable.workOrder.status.needsReview",
    );
    expect(resolveRoundtableWorkOrderStatusId("cancelled")).toBe(
      "roundtable.workOrder.status.cancelled",
    );
    expect(resolveRoundtableWorkOrderStatusId("some_internal_status")).toBe(
      "roundtable.workOrder.status.unknown",
    );
    expect(resolveRoundtableWorkOrderStatusId(undefined)).toBe(
      "roundtable.workOrder.status.unknown",
    );

    expect(zhCN["roundtable.workOrder.status.queued"]).toBe("待排队");
    expect(zhCN["roundtable.workOrder.status.waitingResource"]).toBe("等待资源");
    expect(zhCN["roundtable.workOrder.status.running"]).toBe("执行中");
    expect(zhCN["roundtable.workOrder.status.succeeded"]).toBe("已通过");
    expect(zhCN["roundtable.workOrder.status.completed"]).toBe("已完成");
    expect(zhCN["roundtable.workOrder.status.failed"]).toBe("失败");
    expect(zhCN["roundtable.workOrder.status.needsReview"]).toBe("需核实");
    expect(zhCN["roundtable.workOrder.status.cancelled"]).toBe("已取消");
  });

  it("工单类型、步骤状态与证据徽标映射完整，未知值回退", () => {
    expect(resolveRoundtableWorkOrderKindId("command")).toBe("roundtable.workOrder.kind.command");
    expect(resolveRoundtableWorkOrderKindId("check")).toBe("roundtable.workOrder.kind.check");
    expect(resolveRoundtableWorkOrderKindId("unknown_kind")).toBe(
      "roundtable.workOrder.kind.unknown",
    );

    expect(resolveRoundtableWorkOrderStepStatusId("pending")).toBe(
      "roundtable.workOrder.stepStatus.pending",
    );
    expect(resolveRoundtableWorkOrderStepStatusId("running")).toBe(
      "roundtable.workOrder.stepStatus.running",
    );
    expect(resolveRoundtableWorkOrderStepStatusId("succeeded")).toBe(
      "roundtable.workOrder.stepStatus.succeeded",
    );
    expect(resolveRoundtableWorkOrderStepStatusId("failed")).toBe(
      "roundtable.workOrder.stepStatus.failed",
    );
    expect(resolveRoundtableWorkOrderStepStatusId("waiting_resource")).toBe(
      "roundtable.workOrder.stepStatus.waitingResource",
    );
    expect(resolveRoundtableWorkOrderStepStatusId("needs_review")).toBe(
      "roundtable.workOrder.stepStatus.needsReview",
    );
    expect(resolveRoundtableWorkOrderStepStatusId("cancelled")).toBe(
      "roundtable.workOrder.stepStatus.cancelled",
    );
    expect(resolveRoundtableWorkOrderStepStatusId("internal")).toBe(
      "roundtable.workOrder.stepStatus.unknown",
    );

    expect(resolveRoundtableWorkOrderEvidenceId("diagnostic")).toBe(
      "roundtable.workOrder.evidence.diagnostic",
    );
    expect(resolveRoundtableWorkOrderEvidenceId("check_passed")).toBe(
      "roundtable.workOrder.evidence.checkPassed",
    );
    expect(resolveRoundtableWorkOrderEvidenceId("other")).toBeNull();
  });

  it("状态色调与在途判断符合排队/执行/终态语义", () => {
    expect(resolveRoundtableWorkOrderStatusTone("running")).toBe("progress");
    expect(resolveRoundtableWorkOrderStatusTone("waiting_resource")).toBe("warning");
    expect(resolveRoundtableWorkOrderStatusTone("needs_review")).toBe("warning");
    expect(resolveRoundtableWorkOrderStatusTone("succeeded")).toBe("success");
    expect(resolveRoundtableWorkOrderStatusTone("failed")).toBe("danger");
    expect(resolveRoundtableWorkOrderStatusTone("cancelled")).toBe("neutral");
    expect(resolveRoundtableWorkOrderStatusTone("queued")).toBe("neutral");

    expect(resolveRoundtableWorkOrderStepStatusTone("running")).toBe("progress");
    expect(resolveRoundtableWorkOrderStepStatusTone("succeeded")).toBe("success");
    expect(resolveRoundtableWorkOrderStepStatusTone("failed")).toBe("danger");
    expect(resolveRoundtableWorkOrderStepStatusTone("waiting_resource")).toBe("warning");
    expect(resolveRoundtableWorkOrderStepStatusTone("pending")).toBe("neutral");

    expect(isRoundtableWorkOrderActive("queued")).toBe(true);
    expect(isRoundtableWorkOrderActive("waiting_resource")).toBe(true);
    expect(isRoundtableWorkOrderActive("running")).toBe(true);
    expect(isRoundtableWorkOrderActive("succeeded")).toBe(false);
    expect(isRoundtableWorkOrderActive("needs_review")).toBe(false);
    expect(isRoundtableWorkOrderActive("cancelled")).toBe(false);
  });

  it("排序把在途工单放前面（执行中 > 等待资源 > 待排队），终态按创建时间从新到旧", () => {
    const sorted = sortRoundtableWorkOrders([
      workOrder({ workOrderId: "finished-old", status: "succeeded", createdAt: 100 }),
      workOrder({ workOrderId: "queued", status: "queued", createdAt: 500 }),
      workOrder({ workOrderId: "finished-new", status: "failed", createdAt: 300 }),
      workOrder({ workOrderId: "waiting", status: "waiting_resource", createdAt: 200 }),
      workOrder({ workOrderId: "running", status: "running", createdAt: 100 }),
      workOrder({ workOrderId: "running-2", status: "running", createdAt: 400 }),
    ]);
    expect(sorted.map((item) => item.workOrderId)).toEqual([
      "running-2",
      "running",
      "waiting",
      "queued",
      "finished-new",
      "finished-old",
    ]);
  });
});

describe("roundtable C 阶段工单原因与错误文案", () => {
  it("等待原因与结果码全部映射为 i18n key，未知 code 不暴露", () => {
    const reasons: Array<[string, string]> = [
      ["budget_exhausted", "roundtable.workOrder.reason.budgetExhausted"],
      ["resource_rejected", "roundtable.workOrder.reason.resourceRejected"],
      ["exit_78_unknown", "roundtable.workOrder.reason.exit78Unknown"],
      ["exit_nonzero", "roundtable.workOrder.result.exitNonzero"],
      ["check_failed", "roundtable.workOrder.result.checkFailed"],
      ["spawn_failed", "roundtable.workOrder.result.spawnFailed"],
      ["timed_out", "roundtable.workOrder.result.timedOut"],
      ["cancelled", "roundtable.workOrder.result.cancelled"],
      ["parser_unsupported", "roundtable.workOrder.result.parserUnsupported"],
      ["isolation_unavailable", "roundtable.workOrder.result.isolationUnavailable"],
      ["check_config_missing", "roundtable.workOrder.result.checkConfigMissing"],
      ["check_config_invalid", "roundtable.workOrder.result.checkConfigInvalid"],
      ["check_config_pending", "roundtable.workOrder.result.checkConfigPending"],
      ["lease_expired", "roundtable.workOrder.reason.leaseExpired"],
      ["orphaned_run", "roundtable.workOrder.reason.orphanedRun"],
      ["process_tree_not_exited", "roundtable.workOrder.reason.processTreeNotExited"],
      ["revoked", "roundtable.workOrder.reason.revoked"],
    ];
    for (const [code, key] of reasons) {
      expect(resolveRoundtableWorkOrderCodeDetail(intl, code)).toBe(`t:${key}`);
      expect(zhIntl.formatMessage({ id: key })).not.toContain("missing:");
    }
    // 未知内部 code 返回 null，由界面回退到通用文案，不原样展示。
    expect(resolveRoundtableWorkOrderCodeDetail(intl, "internal_secret_code")).toBeNull();
    expect(resolveRoundtableWorkOrderCodeDetail(intl, "   ")).toBeNull();
    expect(resolveRoundtableWorkOrderCodeDetail(intl, undefined)).toBeNull();
    expect(zhCN["roundtable.workOrder.reason.exit78Unknown"]).toContain("退出码 78");
  });

  it("Host 以 C 阶段内部 code 作为错误 message 时也翻译为可读文案", () => {
    expect(resolveRoundtableErrorDetail(intl, "isolation_unavailable")).toBe(
      "t:roundtable.execution.unavailable",
    );
    expect(resolveRoundtableErrorDetail(intl, "check_config_missing")).toBe(
      "t:roundtable.checkConfig.missing",
    );
    expect(resolveRoundtableErrorDetail(intl, "check_config_invalid")).toBe(
      "t:roundtable.checkConfig.invalid",
    );
    expect(resolveRoundtableErrorDetail(intl, "check_config_pending")).toBe(
      "t:roundtable.checkConfig.pending",
    );
    expect(resolveRoundtableErrorDetail(intl, "unknown_internal_code")).toBeNull();
  });

  it("门禁复核冲突给出刷新重审提示，相同文案去重，其它错误沿用通用映射", () => {
    const staleError = Object.assign(new Error("配置已变化，请刷新后重新复核"), {
      code: "conflict",
    });
    expect(formatRoundtableCheckConfigError(zhIntl, staleError)).toBe(
      "配置已变化，请刷新后重新复核",
    );
    expect(zhCN["roundtable.checkConfig.error.stale"]).toBe("配置已变化，请刷新后重新复核");

    const pendingCodeError = Object.assign(new Error("check_config_pending"), { code: "conflict" });
    expect(formatRoundtableCheckConfigError(zhIntl, pendingCodeError)).toBe(
      "配置已变化，请刷新后重新复核 · 门禁配置待复核",
    );

    const forbiddenError = Object.assign(new Error("当前身份无权操作"), { code: "forbidden" });
    expect(formatRoundtableCheckConfigError(zhIntl, forbiddenError)).toBe(
      formatRoundtableOperationError(zhIntl, forbiddenError),
    );
    expect(formatRoundtableOperationError(intl, { code: "forbidden" })).toBe(
      "t:roundtable.error.forbidden",
    );
  });

  it("approveCheckConfig 操作透传 groupId / version / rationale 并返回状态", async () => {
    const approveCheckConfig = vi.fn(async () => ({
      status: {
        configured: true,
        valid: true,
        currentVersion: "v2",
        approvedVersion: "v2",
        approved: true,
        pendingApproval: false,
        checks: [{ id: "typecheck", title: "类型检查" }],
      },
    }));
    const service: RoundtableExecutionControlService = { approveCheckConfig };

    const status = await approveRoundtableCheckConfig({
      service,
      groupId: "g1",
      version: "v2",
    });
    expect(approveCheckConfig).toHaveBeenCalledWith({ groupId: "g1", version: "v2" });
    expect(status.approved).toBe(true);
    expect(status.approvedVersion).toBe("v2");

    await approveRoundtableCheckConfig({
      service,
      groupId: "g1",
      version: "v2",
      rationale: "人工复核通过",
    });
    expect(approveCheckConfig).toHaveBeenLastCalledWith({
      groupId: "g1",
      version: "v2",
      rationale: "人工复核通过",
    });
  });

  it("approveCheckConfig 失败时把错误原样抛给调用方显示", async () => {
    const service: RoundtableExecutionControlService = {
      approveCheckConfig: vi.fn(async () => {
        throw Object.assign(new Error("配置已变化，请刷新后重新复核"), { code: "conflict" });
      }),
    };
    await expect(
      approveRoundtableCheckConfig({ service, groupId: "g1", version: "v2" }),
    ).rejects.toThrow("配置已变化，请刷新后重新复核");
  });
});

describe("roundtable C 阶段 10 个 locale 文案完整性", () => {
  const keys = [
    "roundtable.execution.heading",
    "roundtable.execution.available",
    "roundtable.execution.unavailable",
    "roundtable.execution.degraded.noLeaderWorkspace",
    "roundtable.checkConfig.label",
    "roundtable.checkConfig.missing",
    "roundtable.checkConfig.invalid",
    "roundtable.checkConfig.pending",
    "roundtable.checkConfig.approved",
    "roundtable.checkConfig.approve",
    "roundtable.checkConfig.approving",
    "roundtable.checkConfig.error.stale",
    "roundtable.workOrder.heading",
    "roundtable.workOrder.empty",
    "roundtable.workOrder.kind.command",
    "roundtable.workOrder.kind.check",
    "roundtable.workOrder.kind.unknown",
    "roundtable.workOrder.status.queued",
    "roundtable.workOrder.status.waitingResource",
    "roundtable.workOrder.status.running",
    "roundtable.workOrder.status.succeeded",
    "roundtable.workOrder.status.completed",
    "roundtable.workOrder.status.failed",
    "roundtable.workOrder.status.needsReview",
    "roundtable.workOrder.status.cancelled",
    "roundtable.workOrder.status.unknown",
    "roundtable.workOrder.evidence.diagnostic",
    "roundtable.workOrder.evidence.checkPassed",
    "roundtable.workOrder.attemptCount",
    "roundtable.workOrder.stepStatus.pending",
    "roundtable.workOrder.stepStatus.running",
    "roundtable.workOrder.stepStatus.succeeded",
    "roundtable.workOrder.stepStatus.failed",
    "roundtable.workOrder.stepStatus.waitingResource",
    "roundtable.workOrder.stepStatus.needsReview",
    "roundtable.workOrder.stepStatus.cancelled",
    "roundtable.workOrder.stepStatus.unknown",
    "roundtable.workOrder.showSteps",
    "roundtable.workOrder.hideSteps",
    "roundtable.workOrder.step.exitCode",
    "roundtable.workOrder.step.copyLog",
    "roundtable.workOrder.step.logCopied",
    "roundtable.workOrder.step.logCopyFailed",
    "roundtable.workOrder.reason.budgetExhausted",
    "roundtable.workOrder.reason.resourceRejected",
    "roundtable.workOrder.reason.exit78Unknown",
    "roundtable.workOrder.reason.leaseExpired",
    "roundtable.workOrder.reason.orphanedRun",
    "roundtable.workOrder.reason.processTreeNotExited",
    "roundtable.workOrder.reason.revoked",
    "roundtable.workOrder.reason.waiting",
    "roundtable.workOrder.result.exitNonzero",
    "roundtable.workOrder.result.checkFailed",
    "roundtable.workOrder.result.spawnFailed",
    "roundtable.workOrder.result.timedOut",
    "roundtable.workOrder.result.cancelled",
    "roundtable.workOrder.result.parserUnsupported",
    "roundtable.workOrder.result.isolationUnavailable",
    "roundtable.workOrder.result.checkConfigMissing",
    "roundtable.workOrder.result.checkConfigInvalid",
    "roundtable.workOrder.result.checkConfigPending",
    "roundtable.workOrder.result.failedHint",
    "roundtable.workOrder.result.needsReviewHint",
  ];

  it("每个 C 阶段 key 在 10 个 locale 均有非空文案", () => {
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
    for (const [localeName, messages] of locales) {
      for (const key of keys) {
        expect(messages[key], `${localeName} missing ${key}`).toBeTruthy();
      }
    }
  });
});
