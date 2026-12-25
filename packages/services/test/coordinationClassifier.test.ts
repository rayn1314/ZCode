import { describe, expect, it } from "vitest";
import {
  classifyCoordination,
  normalizeCoordinationReason,
  type CoordinationClassifierInput,
  type CoordinationDecision,
  type CoordinationSummarySnapshot,
} from "../src/session-coordination/classifier.js";

const NOW = 1_800_000_000_000;
const GROUP = "g-classifier";
const MEMBER = { sessionId: "sess-member", notifyOnComplete: true };

function base(overrides: Partial<CoordinationClassifierInput> = {}): CoordinationClassifierInput {
  return { groupId: GROUP, now: NOW, member: MEMBER, ...overrides };
}

function snapshot(
  overrides: Partial<CoordinationSummarySnapshot> = {},
): CoordinationSummarySnapshot {
  return { sessionId: MEMBER.sessionId, phase: "idle", ...overrides };
}

function kinds(decisions: CoordinationDecision[]): string[] {
  return decisions.map((d) =>
    d.type === "leader_request" ? `leader:${d.kind}` : `${d.type}:${d.kind}`,
  );
}

describe("协调事件分级器 E1–E10", () => {
  it("E1 自动重试后恢复与 E2 超时停滞只产生知会，不产生处置单", () => {
    const recovered = classifyCoordination(
      base({
        current: snapshot({ phase: "completedSuccess", lastOutcome: "completed" }),
        modelRetry: {
          active: false,
          recovered: true,
          attempts: 2,
          reason: "network",
          provider: "p",
          model: "m",
        },
      }),
    );
    expect(kinds(recovered)).toEqual(["inbox:stream_recovered", "inbox:member_completed"]);

    const stalled = classifyCoordination(
      base({
        modelRetry: { active: true, since: NOW - 6 * 60_000, attempts: 3, reason: "timeout" },
      }),
    );
    expect(kinds(stalled)).toEqual(["inbox:retry_stalled"]);
  });

  it("E3 流恢复阻断（有副作用）发 critical 处置单 + 找人单；E4 在 E3 信号在场时被抑制", () => {
    const decisions = classifyCoordination(
      base({
        streamRecoveryBlocked: {
          reason: "running_side_effect",
          message: "tool call in flight",
        },
        turnError: { message: "stream broke", retryable: false },
      }),
    );
    expect(kinds(decisions)).toEqual([
      "leader:stream_recovery_blocked",
      "human_request:stream_recovery_blocked",
    ]);
    const leader = decisions.find((d) => d.type === "leader_request");
    expect(leader?.type === "leader_request" && leader.severity).toBe("critical");

    const nonRetryable = classifyCoordination(
      base({
        streamRecoveryBlocked: { reason: "non_retryable_failure", message: "400 bad request" },
        turnError: { message: "400 bad request", retryable: false },
      }),
    );
    expect(nonRetryable.some((d) => d.type === "human_request")).toBe(false);
  });

  it("E4 轮次错误发 warn 处置单；同 code 不同错误文本共享指纹", () => {
    const a = classifyCoordination(
      base({ turnError: { message: "timeout at 12:00:01", code: "ETIMEDOUT" } }),
    );
    const b = classifyCoordination(
      base({ turnError: { message: "timeout at 12:34:56", code: "ETIMEDOUT" } }),
    );
    expect(kinds(a)).toEqual(["leader:turn_error"]);
    expect(a[0]?.fingerprint).toBe(b[0]?.fingerprint);
    expect(a[0]?.type === "leader_request" && a[0].severity).toBe("warn");
  });

  it("E5 完成态只在 notifyOnComplete 时产生知会；E6 用户中断产生知会", () => {
    const previous = snapshot({ phase: "running" });
    const current = snapshot({
      phase: "completedSuccess",
      lastOutcome: "completed",
      lastActivityAt: NOW,
    });
    expect(kinds(classifyCoordination(base({ previous, current })))).toEqual([
      "inbox:member_completed",
    ]);
    expect(
      classifyCoordination(
        base({ previous, current, member: { ...MEMBER, notifyOnComplete: false } }),
      ),
    ).toEqual([]);
    expect(
      kinds(
        classifyCoordination(
          base({
            previous,
            current: snapshot({
              phase: "completedInterrupted",
              lastOutcome: "interrupted",
              lastActivityAt: NOW,
            }),
          }),
        ),
      ),
    ).toEqual(["inbox:member_interrupted"]);
  });

  it("E7 10 分钟内运行时退出 ≥3 次同时发知会与找人单", () => {
    const few = classifyCoordination(
      base({ runtimeExited: { exitCode: 1, signal: null, recentCountIn10m: 2 } }),
    );
    expect(kinds(few)).toEqual(["inbox:runtime_exited"]);

    const many = classifyCoordination(
      base({
        runtimeExited: { exitCode: 1, signal: null, recentCountIn10m: 3, affectedMembers: 2 },
      }),
    );
    expect(kinds(many)).toEqual(["inbox:runtime_exited", "human_request:runtime_unstable"]);
  });

  it("E8/E9 权限与提问等待超阈值发找人单，计数清零后自动关单", () => {
    const permission = classifyCoordination(
      base({
        current: snapshot({ pendingInteractionSummary: { permissionCount: 1, userInputCount: 0 } }),
        pendingWait: { permissionSince: NOW - 6 * 60_000, userInputSince: null, reason: "Bash" },
      }),
    );
    expect(kinds(permission)).toEqual(["human_request:permission_wait", "inbox:permission_wait"]);
    const human = permission.find((d) => d.type === "human_request");
    expect(human?.type === "human_request" && human.dedupeOpenKey).toBe(
      `auto-esc:permission_wait:${MEMBER.sessionId}`,
    );

    const userInput = classifyCoordination(
      base({
        current: snapshot({ pendingInteractionSummary: { permissionCount: 0, userInputCount: 1 } }),
        pendingWait: {
          permissionSince: null,
          userInputSince: NOW - 11 * 60_000,
          reason: "AskUserQuestion",
        },
      }),
    );
    expect(kinds(userInput)).toEqual(["human_request:user_input_wait"]);

    const cleared = classifyCoordination(
      base({
        current: snapshot({ pendingInteractionSummary: { permissionCount: 0, userInputCount: 0 } }),
        pendingWait: { permissionSince: NOW - 6 * 60_000, userInputSince: NOW - 11 * 60_000 },
      }),
    );
    expect(
      cleared.map((d) => (d.type === "auto_close_human" ? `auto_close:${d.kind}` : d.type)),
    ).toEqual(["auto_close:permission_wait", "auto_close:user_input_wait"]);
  });

  it("normalizeCoordinationReason 归一化 UUID、时间戳、时长与数字", () => {
    expect(
      normalizeCoordinationReason(
        "  Timeout after 30s at 2026-12-25T10:00:00Z for 550e8400-e29b-41d4-a716-446655440000 (code 42) ",
      ),
    ).toBe("timeout after <duration> at <ts> for <uuid> (code <n>)");
  });
});
