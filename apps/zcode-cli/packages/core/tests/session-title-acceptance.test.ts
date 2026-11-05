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

interface TitleReply {
  text: string;
  finishReason?: string;
}

/** 走真实 sidecar：假模型只负责按脚本回复标题请求，断言落在持久化结果上。 */
async function runTitleGeneration(replies: readonly TitleReply[]) {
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
            const index = titleRequests.length;
            titleRequests.push(messagesToText(request.messages));
            const reply = replies[Math.min(index, replies.length - 1)]!;
            return {
              finishReason: reply.finishReason ?? "stop",
              text: reply.text,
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
  await expect.poll(() => titleRequests.length).toBe(replies.length);
  return { session: await store.getSession(sessionId), titleRequests };
}

function messagesToText(messages: readonly ModelInputMessage[]): string {
  return messages.map((message) => String(message.content)).join("\n---\n");
}

describe("会话标题验收", () => {
  it("结构化交付直接采纳", async () => {
    const { session } = await runTitleGeneration([{ text: '{"title":"移动端登录按钮适配"}' }]);
    expect(session?.title).toBe("移动端登录按钮适配");
    expect(session?.titleSource).toBe("generated");
  });

  it("fenced JSON 与思考块都能剥离", async () => {
    const { session } = await runTitleGeneration([
      { text: '<think>先想想</think>\n```json\n{"title":"登录按钮适配"}\n```' },
    ]);
    expect(session?.title).toBe("登录按钮适配");
  });

  it("单行短文本按裸标题采纳", async () => {
    const { session } = await runTitleGeneration([{ text: "移动端登录按钮适配" }]);
    expect(session?.title).toBe("移动端登录按钮适配");
  });

  it("对话式回答两轮都拒：保留首条 query 原话，绝不用答案首行冒充标题", async () => {
    const { session, titleRequests } = await runTitleGeneration([
      { text: ANSWER },
      { text: ANSWER },
    ]);
    expect(session?.title).toBe(titleFromInput(INPUT));
    expect(session?.titleSource).not.toBe("generated");
    // 第二轮必须带回显与纠正指令，否则等于原地重问一次。
    expect(titleRequests[1]).toContain("好的，我来检查一下登录按钮的移动端适配。");
    expect(titleRequests[1]).toContain("Your previous reply did not follow the output format");
  });

  it("首轮答非所问、纠错轮给出 JSON：标题落库", async () => {
    const { session, titleRequests } = await runTitleGeneration([
      { text: ANSWER },
      { text: '{"title":"移动端登录按钮适配"}' },
    ]);
    expect(session?.title).toBe("移动端登录按钮适配");
    expect(session?.titleSource).toBe("generated");
    expect(titleRequests).toHaveLength(2);
  });

  it("单行但结句的回答不采纳", async () => {
    const answer = { text: "我来检查一下主工作区的 Git 状态。" };
    const { session } = await runTitleGeneration([answer, answer]);
    expect(session?.title).toBe(titleFromInput(INPUT));
    expect(session?.titleSource).not.toBe("generated");
  });

  it("触顶截断的回复不采纳", async () => {
    const truncated = { text: "我需要先知道你在哪个仓库/分支上，才能判断", finishReason: "length" };
    const { session } = await runTitleGeneration([truncated, truncated]);
    expect(session?.title).toBe(titleFromInput(INPUT));
    expect(session?.titleSource).not.toBe("generated");
  });

  it("query 被标签包裹，格式指令跟在数据之后", async () => {
    const { titleRequests } = await runTitleGeneration([{ text: '{"title":"移动端登录按钮适配"}' }]);
    expect(titleRequests[0]).toContain(`<query>\n${INPUT}\n</query>`);
    expect(titleRequests[0]?.trimEnd().endsWith("Reply with the JSON object only.")).toBe(true);
  });
});
