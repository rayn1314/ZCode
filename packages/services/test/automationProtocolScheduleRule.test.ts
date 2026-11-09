import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zcodeAutomationCreateParamsSchema } from "@zcode/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createZCodeAgentService } from "../src/zcode-agent/zcodeAgentService.js";
import { getTasksIndexDatabasePath } from "../src/paths.js";
import { sealDataRoot, type SealedDataRoot } from "./helpers/sealedDataRoot.js";

/**
 * 协议面 automation/create|update 对结构化调度规则与结束/模型/模式字段的保真。
 *
 * 这些字段协议 schema 曾经没有（create/update 缺 `scheduleRule`、`endAt`，update 缺
 * `modelSelection`/`mode`），于是手机/协议侧表达不了「首次触发时刻」「一次性任务」「重复截止」，
 * 改不了模型与权限模式。协议是公共合同，所以用例必须走真实协议入口（假 CLI 发请求 →
 * host handler → 落 tasks-index.sqlite），断言落库行与协议回读，而不是断言参数被透传。
 *
 * ⚠ 落库根必须用 `sealDataRoot` 封住：数据根解析顺序是
 * `setDataRootDir > ZCODE_DATA_ROOT(env) > {dataBaseDir}/.zcode`，宿主 shell 天然带
 * `ZCODE_DATA_ROOT`，只调 `setDataBaseDir` 会写进真实用户库并占满 20 条上限。
 * 规则见 `packages/services/spec/test-data-root-isolation.md`。
 */
const PROTOCOL_REQUEST_FAKE_AGENT = `
const fs = require("node:fs");
const requestPath = process.argv[2];
const logPath = process.argv[3];
const request = JSON.parse(fs.readFileSync(requestPath, "utf8"));
let buf = "";
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
setTimeout(() => send({ id: request.id, method: request.method, params: request.params }), 25);
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id !== undefined && msg.method && msg.id !== request.id) {
      // Host 就绪路径会先发 runtime/capabilities 并等响应；不答会让 initialize 卡到默认请求超时。
      if (msg.method === "runtime/capabilities") send({ id: msg.id, result: {} });
      else send({ id: msg.id, error: { code: -32601, message: "Method not found" } });
      continue;
    }
    if (msg.id === request.id && (msg.result !== undefined || msg.error !== undefined)) {
      fs.writeFileSync(logPath, JSON.stringify(msg));
    }
  }
});
`;

function createReadyZCodeAgentService(options?: Parameters<typeof createZCodeAgentService>[0]) {
  return createZCodeAgentService({
    modelSelectionReadinessSource: {
      async getView() {
        return {
          revision: 1,
          providers: [
            {
              providerId: "glm",
              config: {
                kind: "api" as const,
                api: {
                  type: "openai-chat-completions" as const,
                  baseUrl: "https://provider.test/v1",
                },
                models: ["glm-4.6"],
              },
              models: [{ modelId: "glm-4.6", config: {} }],
            },
          ],
        };
      },
    },
    ...options,
  });
}

interface AutomationRow {
  recurring: number;
  max_runs: number | null;
  next_run_at: number | null;
  end_at: number | null;
  mode: string | null;
  model_selection: string | null;
  schedule_rule: string | null;
}

function readAutomationRow(automationId: string): AutomationRow {
  const db = new DatabaseSync(getTasksIndexDatabasePath());
  try {
    const row = db
      .prepare(
        "SELECT recurring, max_runs, next_run_at, end_at, mode, model_selection, schedule_rule FROM automations WHERE automation_id = ?",
      )
      .get(automationId) as AutomationRow | undefined;
    if (!row) throw new Error(`automation ${automationId} not persisted`);
    return row;
  } finally {
    db.close();
  }
}

interface ProtocolResponse {
  id: string;
  result?: { automation: Record<string, unknown> };
  error?: { code: number; message: string };
}

describe("automation 协议面的 scheduleRule / endAt / modelSelection / mode 保真", () => {
  const sealedRoots: SealedDataRoot[] = [];

  afterEach(async () => {
    // 逆序释放：repo / runtime 句柄先于临时目录关闭，避免 Windows 上目录删不掉。
    for (const sealed of sealedRoots.splice(0).reverse()) {
      await sealed[Symbol.asyncDispose]();
    }
  });

  /** 每个用例一个封住的数据根（baseDir 同时充当 workspace 与假 CLI 的落盘目录）。 */
  async function sealSandbox(prefix: string): Promise<string> {
    const sealed = await sealDataRoot(prefix);
    sealedRoots.push(sealed);
    return sealed.baseDir;
  }

  /** 起一个只发一条协议请求的假 CLI，由 host 真实 handler 处理并回读落库结果。 */
  async function sendProtocolRequest(params: {
    sandboxRoot: string;
    workspacePath: string;
    request: { id: string; method: string; params: Record<string, unknown> };
  }): Promise<ProtocolResponse> {
    const scriptPath = join(params.sandboxRoot, "protocol-request-agent.cjs");
    const requestPath = join(params.sandboxRoot, "protocol-request.json");
    const logPath = join(params.sandboxRoot, "protocol-response.json");
    writeFileSync(scriptPath, PROTOCOL_REQUEST_FAKE_AGENT);
    writeFileSync(requestPath, JSON.stringify(params.request));
    const service = createReadyZCodeAgentService({
      commandResolver: () => ({
        command: process.execPath,
        args: [scriptPath, requestPath, logPath],
      }),
    });
    await expect(
      service.initialize({ workspacePath: params.workspacePath }),
    ).resolves.toMatchObject({ available: true });
    try {
      await vi.waitFor(() => expect(existsSync(logPath)).toBe(true), { timeout: 5000 });
      return JSON.parse(readFileSync(logPath, "utf8")) as ProtocolResponse;
    } finally {
      await service.disposeAllAndWait();
    }
  }

  it(
    "automation/create 的 scheduleRule（未来 startAt + 一次性）落库并回读",
    { timeout: 15_000 },
    async () => {
      const sandboxRoot = await sealSandbox("zcode-automation-protocol-schedule-");
      // 未来两小时、整分整秒：日历类规则的候选时刻与 startAt 完全对齐，nextRunAt 必须等于它。
      const start = new Date(Date.now() + 2 * 60 * 60 * 1_000);
      start.setSeconds(0, 0);
      const startAt = start.getTime();
      const scheduleRule = {
        unit: "daily",
        interval: 1,
        hour: start.getHours(),
        minute: start.getMinutes(),
        anchorAt: startAt,
        startAt,
      };

      const response = await sendProtocolRequest({
        sandboxRoot,
        workspacePath: sandboxRoot,
        request: {
          id: "automation-create-schedule-rule-1",
          method: "automation/create",
          params: {
            title: "protocol one shot",
            // cronExpr 仍是必填的兼容展示字段；scheduleRule 是调度权威。
            cronExpr: "0 * * * *",
            prompt: "两点钟跑一次",
            recurring: false,
            maxRuns: 1,
            scheduleRule,
          },
        },
      });

      expect(response.error).toBeUndefined();
      const automation = response.result!.automation;
      expect(automation).toMatchObject({
        recurring: false,
        maxRuns: 1,
        nextRunAt: startAt,
        scheduleRule,
      });
      expect(automation.endAt).toBeUndefined();

      const row = readAutomationRow(automation.automationId as string);
      expect(row.recurring).toBe(0);
      expect(row.max_runs).toBe(1);
      expect(row.next_run_at).toBe(startAt);
      expect(JSON.parse(row.schedule_rule!)).toEqual(scheduleRule);
    },
  );

  it(
    "automation/update 能改 modelSelection / mode / endAt 并回读",
    { timeout: 15_000 },
    async () => {
      const sandboxRoot = await sealSandbox("zcode-automation-protocol-update-fields-");
      const workspacePath = sandboxRoot;

      const service = createReadyZCodeAgentService();
      const created = await service.createAutomation({
        workspacePath,
        title: "update fields",
        cronExpr: "0 9 * * *",
        prompt: "巡检",
        recurring: true,
      });
      await service.disposeAllAndWait();

      const modelSelection = {
        providerId: "glm",
        modelId: "glm-4.6",
        options: { reasoningLevel: "high" },
      };
      const endAt = Date.now() + 7 * 24 * 60 * 60 * 1_000;
      const response = await sendProtocolRequest({
        sandboxRoot,
        workspacePath,
        request: {
          id: "automation-update-fields-1",
          method: "automation/update",
          params: { automationId: created.automationId, modelSelection, mode: "plan", endAt },
        },
      });

      expect(response.error).toBeUndefined();
      expect(response.result!.automation).toMatchObject({
        modelSelection,
        mode: "plan",
        endAt,
        lifecycleStatus: "active",
      });

      const row = readAutomationRow(created.automationId);
      expect(row.mode).toBe("plan");
      expect(row.end_at).toBe(endAt);
      expect(JSON.parse(row.model_selection!)).toEqual(modelSelection);
    },
  );

  it(
    "老 cronExpr 直传路径仍可用，且不会凭空多出 scheduleRule / endAt",
    { timeout: 15_000 },
    async () => {
      const sandboxRoot = await sealSandbox("zcode-automation-protocol-legacy-cron-");

      const response = await sendProtocolRequest({
        sandboxRoot,
        workspacePath: sandboxRoot,
        request: {
          id: "automation-create-legacy-cron-1",
          method: "automation/create",
          params: { title: "legacy cron", cronExpr: "0 9 * * *", prompt: "巡检" },
        },
      });

      expect(response.error).toBeUndefined();
      const automation = response.result!.automation;
      expect(automation).toMatchObject({ recurring: true });
      expect(automation.scheduleRule).toBeUndefined();
      expect(automation.endAt).toBeUndefined();

      const row = readAutomationRow(automation.automationId as string);
      expect(row.recurring).toBe(1);
      expect(row.schedule_rule).toBeNull();
      expect(row.end_at).toBeNull();
      expect(row.next_run_at).toBeGreaterThan(Date.now());
    },
  );

  it("scheduleRule 与周期 carrier / 相对延迟互斥，在协议入口就被拒绝", () => {
    const scheduleRule = {
      unit: "daily" as const,
      interval: 1,
      hour: 9,
      minute: 0,
      anchorAt: Date.now(),
    };
    for (const conflicting of [
      { intervalUnit: "minute" as const, interval: 5 },
      { relativeDelayMinutes: 5 },
    ]) {
      expect(
        zcodeAutomationCreateParamsSchema.safeParse({
          cronExpr: "0 9 * * *",
          prompt: "巡检",
          scheduleRule,
          ...conflicting,
        }).success,
      ).toBe(false);
    }
    expect(
      zcodeAutomationCreateParamsSchema.safeParse({
        cronExpr: "0 9 * * *",
        prompt: "巡检",
        scheduleRule,
      }).success,
    ).toBe(true);
  });
});
