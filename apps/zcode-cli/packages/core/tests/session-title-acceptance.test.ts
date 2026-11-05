import { describe, expect, it } from "vitest";
import { createSessionId } from "@zcode/contracts";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createTestModelSelection } from "./test-model-selection.js";
import { createRecordingSubagentSessionStore } from "./subagent-test-store.js";
import type { ModelInputMessage } from "../src/runtime/deps.js";
import { titleFromInput } from "../src/runtime/helpers/project.js";

const INPUT = "请把登录按钮的移动端适配修一下";
const ANSWER = "好的，我来检查一下登录按钮的移动端适配。\n先看样式文件，再看断点定义。";

/** 走真实 sidecar：假模型只负责回复标题请求，断言落在持久化结果与请求形态上。 */
async function runTitleGeneration(reply: string | { text: string; finishReason?: string }) {
  const sessionId = createSessionId(`title-${Math.random().toString(36).slice(2, 8)}`);
  const store = createRecordingSubagentSessionStore();
  const titleRequests: string[] = [];
  const runtime = createTestAgentRuntime(
    sessionId,
    {
      modelSelection: createTestModelSelection("test/model"),
      titleGeneration: {},
      workingDirectory: "/workspace",
    },
    {
      eventStore: createTestSessionEventStore(),
      sessionStore: store,
      modelFactory: createTestModelFactory({
        async generateText(request, observation) {
          if (observation.invocationContext?.metadata?.querySource === "session_title") {
            titleRequests.push(messagesToText(request.messages));
            return {
              finishReason: (typeof reply === "string" ? undefined : reply.finishReason) ?? "stop",
              text: typeof reply === "string" ? reply : reply.text,
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          }
          return {
            finishReason: "stop",
            text: "done",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        },
      } as never),
    },
  );

  await runtime.executeTurn(INPUT);
  await expect.poll(() => titleRequests.length).toBe(1);
  return { session: await store.getSession(sessionId), titleRequests };
}

function messagesToText(messages: readonly ModelInputMessage[]): string {
  return messages.map((message) => String(message.content)).join("\n---\n");
}

describe("会话标题验收", () => {
  it("结构化交付直接采纳", async () => {
    const { session } = await runTitleGeneration('{"title":"移动端登录按钮适配"}');
    expect(session?.title).toBe("移动端登录按钮适配");
    expect(session?.titleSource).toBe("generated");
  });

  it("fenced JSON 与思考块都能剥离", async () => {
    const { session } = await runTitleGeneration(
      '<think>先想想</think>\n```json\n{"title":"登录按钮适配"}\n```',
    );
    expect(session?.title).toBe("登录按钮适配");
  });

  it("对话式回答被拒：保留首条 query 原话，绝不用答案冒充标题", async () => {
    const { session } = await runTitleGeneration(ANSWER);
    expect(session?.title).toBe(titleFromInput(INPUT));
    expect(session?.titleSource).not.toBe("generated");
  });

  it("裸单行文本同样被拒（只认结构化交付）", async () => {
    const { session } = await runTitleGeneration("移动端登录按钮适配");
    expect(session?.title).toBe(titleFromInput(INPUT));
    expect(session?.titleSource).not.toBe("generated");
  });

  it("触顶截断的回复不采纳", async () => {
    const { session } = await runTitleGeneration({
      text: '{"title":"移动端登录按钮适配"',
      finishReason: "length",
    });
    expect(session?.title).toBe(titleFromInput(INPUT));
    expect(session?.titleSource).not.toBe("generated");
  });

  it("只发一次请求：不做纠错重试", async () => {
    const { titleRequests } = await runTitleGeneration(ANSWER);
    expect(titleRequests).toHaveLength(1);
  });

  it("query 被标签包裹，格式指令跟在数据之后", async () => {
    const { titleRequests } = await runTitleGeneration('{"title":"移动端登录按钮适配"}');
    // 这层包裹是守格式的关键，退化成裸塞原话会变成普通对话回答。
    expect(titleRequests[0]).toContain(`<query>\n${INPUT}\n</query>`);
    expect(titleRequests[0]?.trimEnd().endsWith("Reply with the JSON object only.")).toBe(true);
  });

  it("system 提示词保持精简：不再有禁令墙", async () => {
    const { titleRequests } = await runTitleGeneration('{"title":"移动端登录按钮适配"}');
    expect(titleRequests[0]).toContain("Generate a concise title for this coding session.");
    expect(titleRequests[0]).not.toContain("CRITICAL:");
    expect(titleRequests[0]).not.toContain("Never answer the user's question");
  });
});
