import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createZCodeAgentService } from "../src/zcode-agent/zcodeAgentService.js";
import { getTasksIndexDatabasePath } from "../src/paths.js";
import { sealDataRoot, type SealedDataRoot } from "./helpers/sealedDataRoot.js";

/**
 * 协议面 automation/create、automation/update 的字段保真。
 * 这两条 handler 曾把 schema 已声明的 catchUpMissed 整段丢掉，写成 DB 行恒为 0，
 * 而直接通道 createAutomation/updateAutomation 是传的 —— 两端行为不一致。
 * 用例走真实协议入口（假 CLI 进程发请求 → host 处理 → 落 tasks-index.sqlite），
 * 断言落库行与协议回读，而不是断言调用参数被透传。
 *
 * ⚠ 落库根必须用 `sealDataRoot` 封住：数据根解析顺序是
 * `setDataRootDir > ZCODE_DATA_ROOT(env) > {dataBaseDir}/.zcode`，而宿主 shell 天然带
 * `ZCODE_DATA_ROOT`（本会话就是宿主进程的子进程）。只调 `setDataBaseDir` 会封根失效，
 * 用例直接写真实用户数据根 —— 实测会写满 20 条 automations 上限，把用户的定时任务锁死。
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
      // Host 就绪路径会先发 runtime/capabilities 并等响应；不答会让 initialize 卡到
      // 3 分钟默认请求超时。其余未知方法按旧 CLI 语义回 method-not-found。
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
  catch_up_missed: number;
  objective: string | null;
  deadline_ms: number | null;
  recurring: number;
}

function readAutomationRow(automationId: string): AutomationRow {
  const db = new DatabaseSync(getTasksIndexDatabasePath());
  try {
    const row = db
      .prepare(
        "SELECT catch_up_missed, objective, deadline_ms, recurring FROM automations WHERE automation_id = ?",
      )
      .get(automationId) as AutomationRow | undefined;
    if (!row) throw new Error(`automation ${automationId} not persisted`);
    return row;
  } finally {
    db.close();
  }
}

describe("automation 协议面的 catchUpMissed 保真", () => {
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

  /**
   * 起一个只发一条协议请求的假 CLI，让 host 的真实 handler 处理，返回协议响应。
   * 响应体由 host 处理后回读，因此用它断言等于断言真实落库结果。
   */
  async function sendProtocolRequest(params: {
    sandboxRoot: string;
    workspacePath: string;
    request: { id: string; method: string; params: Record<string, unknown> };
  }) {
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
      return JSON.parse(readFileSync(logPath, "utf8")) as {
        id: string;
        result?: { automation: Record<string, unknown> };
        error?: { code: number; message: string };
      };
    } finally {
      await service.disposeAllAndWait();
    }
  }

  it("automation/create 的 catchUpMissed 落库并回读", { timeout: 15_000 }, async () => {
    const sandboxRoot = await sealSandbox("zcode-automation-protocol-create-");
    const deadlineMs = Date.now() + 3_600_000;

    const response = await sendProtocolRequest({
      sandboxRoot,
      workspacePath: sandboxRoot,
      request: {
        id: "automation-create-1",
        method: "automation/create",
        params: {
          title: "protocol catch-up",
          cronExpr: "0 9 * * *",
          prompt: "总结今天的变更",
          objective: "持续跟进编译告警",
          deadlineMs,
          catchUpMissed: true,
        },
      },
    });

    expect(response.error).toBeUndefined();
    const automation = response.result?.automation;
    expect(automation).toMatchObject({
      catchUpMissed: true,
      objective: "持续跟进编译告警",
      deadlineMs,
    });

    const row = readAutomationRow(automation!.automationId as string);
    expect(row).toEqual({
      catch_up_missed: 1,
      objective: "持续跟进编译告警",
      deadline_ms: deadlineMs,
      recurring: 1,
    });
  });

  it("automation/update 可以清空已有的 catchUpMissed", { timeout: 15_000 }, async () => {
    const sandboxRoot = await sealSandbox("zcode-automation-protocol-clear-");
    const workspacePath = sandboxRoot;

    const service = createReadyZCodeAgentService();
    const created = await service.createAutomation({
      workspacePath,
      title: "clear catch-up",
      cronExpr: "0 9 * * *",
      prompt: "巡检",
      recurring: true,
      catchUpMissed: true,
    });
    await service.disposeAllAndWait();
    expect(readAutomationRow(created.automationId).catch_up_missed).toBe(1);

    const response = await sendProtocolRequest({
      sandboxRoot,
      workspacePath,
      request: {
        id: "automation-update-clear-1",
        method: "automation/update",
        params: { automationId: created.automationId, catchUpMissed: false },
      },
    });

    expect(response.error).toBeUndefined();
    expect(response.result?.automation).toMatchObject({ catchUpMissed: false });
    expect(readAutomationRow(created.automationId).catch_up_missed).toBe(0);
  });

  it("automation/update 可以打开默认关闭的 catchUpMissed", { timeout: 15_000 }, async () => {
    const sandboxRoot = await sealSandbox("zcode-automation-protocol-set-");
    const workspacePath = sandboxRoot;

    const service = createReadyZCodeAgentService();
    const created = await service.createAutomation({
      workspacePath,
      title: "set catch-up",
      cronExpr: "0 9 * * *",
      prompt: "巡检",
      recurring: true,
    });
    await service.disposeAllAndWait();
    expect(readAutomationRow(created.automationId).catch_up_missed).toBe(0);

    const response = await sendProtocolRequest({
      sandboxRoot,
      workspacePath,
      request: {
        id: "automation-update-set-1",
        method: "automation/update",
        params: { automationId: created.automationId, catchUpMissed: true },
      },
    });

    expect(response.error).toBeUndefined();
    expect(response.result?.automation).toMatchObject({ catchUpMissed: true });
    expect(readAutomationRow(created.automationId).catch_up_missed).toBe(1);
  });
});
