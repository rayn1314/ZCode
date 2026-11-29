import { afterEach, describe, expect, it, vi } from "vitest";
import type { ZCodeAutomation } from "@zcode/shared";
import {
  AUTOMATION_PREFLIGHT_TIMEOUT_MS,
  createAutomationPreflightChannel,
} from "../src/scheduler/automationPreflightChannel.js";
import type { MainToSchedulerMessage } from "../src/scheduler/schedulerProtocol.js";

const NOW = 1_700_000_000_000;

function buildAutomation(overrides: Partial<ZCodeAutomation> = {}): ZCodeAutomation {
  return {
    automationId: "automation-1",
    title: "预检通道",
    cronExpr: "0 9 * * *",
    prompt: "检查构建",
    workspaceKey: "/work/demo",
    workspacePath: "/work/demo",
    locationKind: "local",
    recurring: false,
    runCount: 0,
    enabled: true,
    lifecycleStatus: "active",
    dispatchStatus: "claimed",
    dispatchAttempts: 0,
    nextRunAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function preflightResult(
  msg: Extract<MainToSchedulerMessage, { type: "automation-preflight-result" }>,
): MainToSchedulerMessage {
  return msg;
}

describe("automationPreflightChannel（scheduler 侧预检配对）", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("生产默认超时为 30s（spec D3：超时按 transient）", () => {
    expect(AUTOMATION_PREFLIGHT_TIMEOUT_MS).toBe(30_000);
  });

  it("request 只带解析权益的最小字段；可选字段缺省不占位", async () => {
    const posted: unknown[] = [];
    const channel = createAutomationPreflightChannel({ postMessage: (m) => posted.push(m) });
    const pending = channel.request({
      automation: buildAutomation({
        workspaceIdentity: "identity-demo",
        hostId: "host-9",
      }),
      modelSelection: {
        providerId: "zcode",
        modelId: "glm-5",
        options: { reasoningLevel: "high" },
      },
    });
    void pending.catch(() => {});

    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      type: "automation-preflight-request",
      automationId: "automation-1",
      workspacePath: "/work/demo",
      workspaceIdentity: "identity-demo",
      hostId: "host-9",
      modelSelection: { providerId: "zcode", modelId: "glm-5" },
    });
    expect(typeof (posted[0] as { preflightId?: string }).preflightId).toBe("string");
  });

  it("ok 回报按 preflightId 配对并带出冻结 selection", async () => {
    const posted: unknown[] = [];
    const channel = createAutomationPreflightChannel({ postMessage: (m) => posted.push(m) });
    const pending = channel.request({ automation: buildAutomation() });
    const preflightId = (posted[0] as { preflightId: string }).preflightId;

    channel.resolve(
      preflightResult({
        type: "automation-preflight-result",
        preflightId,
        ok: true,
        selection: { providerId: "zcode", modelId: "glm-5", options: { reasoningLevel: "high" } },
      }),
    );
    await expect(pending).resolves.toEqual({
      ok: true,
      selection: { providerId: "zcode", modelId: "glm-5", options: { reasoningLevel: "high" } },
    });
  });

  it("defer 回报保留生效时刻与原因；transient/permanent 只带错误文本", async () => {
    const posted: unknown[] = [];
    const channel = createAutomationPreflightChannel({ postMessage: (m) => posted.push(m) });
    const deferPending = channel.request({ automation: buildAutomation() });
    const deferId = (posted.at(-1) as { preflightId: string }).preflightId;
    channel.resolve(
      preflightResult({
        type: "automation-preflight-result",
        preflightId: deferId,
        ok: false,
        kind: "defer",
        effectiveAt: 1_800_000_000,
        reason: "start-plan-effective-later",
      }),
    );
    await expect(deferPending).resolves.toEqual({
      ok: false,
      kind: "defer",
      effectiveAt: 1_800_000_000,
      reason: "start-plan-effective-later",
    });

    for (const kind of ["transient", "permanent"] as const) {
      const pending = channel.request({
        automation: buildAutomation({ automationId: `automation-${kind}` }),
      });
      const id = (posted.at(-1) as { preflightId: string }).preflightId;
      channel.resolve(
        preflightResult({
          type: "automation-preflight-result",
          preflightId: id,
          ok: false,
          kind,
          error: "host unavailable",
        }),
      );
      await expect(pending).resolves.toEqual({ ok: false, kind, error: "host unavailable" });
    }
  });

  it("并发请求各自配对，不串线", async () => {
    const posted: unknown[] = [];
    const channel = createAutomationPreflightChannel({ postMessage: (m) => posted.push(m) });
    const first = channel.request({
      automation: buildAutomation({ automationId: "automation-a" }),
    });
    const second = channel.request({
      automation: buildAutomation({ automationId: "automation-b" }),
    });
    const firstId = (posted[0] as { preflightId: string }).preflightId;
    const secondId = (posted[1] as { preflightId: string }).preflightId;
    expect(firstId).not.toBe(secondId);

    channel.resolve(
      preflightResult({
        type: "automation-preflight-result",
        preflightId: secondId,
        ok: false,
        kind: "defer",
        effectiveAt: 1_800_000_000,
        reason: "start-plan-effective-later",
      }),
    );
    await expect(second).resolves.toMatchObject({ kind: "defer" });
    channel.resolve(
      preflightResult({
        type: "automation-preflight-result",
        preflightId: firstId,
        ok: true,
        selection: { providerId: "zcode", modelId: "glm-5", options: { reasoningLevel: "high" } },
      }),
    );
    await expect(first).resolves.toMatchObject({ ok: true });
  });

  it("超时按 transient 结算；迟到回报被幂等丢弃", async () => {
    vi.useFakeTimers();
    const posted: unknown[] = [];
    const channel = createAutomationPreflightChannel({
      postMessage: (m) => posted.push(m),
      timeoutMs: 50,
    });
    const pending = channel.request({ automation: buildAutomation() });
    const preflightId = (posted[0] as { preflightId: string }).preflightId;

    vi.advanceTimersByTime(50);
    await expect(pending).resolves.toEqual({
      ok: false,
      kind: "transient",
      error: "automation preflight timed out after 50ms",
    });

    // 迟到的回报没有配对项：直接丢弃，不得二次 settle（promise 已结算，不能再变）。
    expect(() =>
      channel.resolve(
        preflightResult({
          type: "automation-preflight-result",
          preflightId,
          ok: true,
          selection: { providerId: "zcode", modelId: "glm-5", options: { reasoningLevel: "high" } },
        }),
      ),
    ).not.toThrow();
    await expect(pending).resolves.toMatchObject({ ok: false, kind: "transient" });
  });

  it("未知 preflightId 的回报与 clear() 后的定时器都不产生结算", async () => {
    vi.useFakeTimers();
    const posted: unknown[] = [];
    const channel = createAutomationPreflightChannel({
      postMessage: (m) => posted.push(m),
      timeoutMs: 50,
    });
    const pending = channel.request({ automation: buildAutomation() });
    // 挂起态不结算也不抛未处理 rejection：显式吞掉（clear 后本 promise 不再 settle）。
    pending.catch(() => {});

    // 未知 id：无配对项，no-op。
    channel.resolve(
      preflightResult({
        type: "automation-preflight-result",
        preflightId: "unknown-id",
        ok: true,
        selection: { providerId: "zcode", modelId: "glm-5", options: { reasoningLevel: "high" } },
      }),
    );
    vi.advanceTimersByTime(10);

    // dispose 路径：清掉全部在途定时器，超时不再 settle（进程随即退出）。
    channel.clear();
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    vi.advanceTimersByTime(100_000);
    await Promise.resolve();
    expect(settled).toBe(false);
  });
});
