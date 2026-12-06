import { describe, expect, it } from "vitest";
import { DEFAULT_INTENT_CONTINUATION_PREFERENCES } from "@zcode/shared";
import { OUTPUT_TOKEN_CONTINUATION_SOURCE } from "../src/agent/message-history.js";
import { INTENT_CONTINUATION_PROMPT } from "../src/runtime/methods/turn-intent-continuation.js";
import {
  createRuntime,
  createRecordingMessageStore,
  requestText,
  stopResult,
} from "./runtime-output-token-continuation-test-helpers.js";

const config = {
  ...DEFAULT_INTENT_CONTINUATION_PREFERENCES,
  // 控制流只测护栏接线，门槛放到最低；门槛本身由规则表单测覆盖。
  minToolCalls: 0,
};

const PROMISE_TEXT = "现在打包并重启 dev，然后在浏览器里实测。";

function runTurn(options: {
  config: typeof config;
  id: string;
  responses?: string[];
  taskType?: "subagent_child";
}) {
  const requests: any[] = [];
  const store = createRecordingMessageStore();
  const responses = options.responses ?? [PROMISE_TEXT, "done"];
  const runtime = createRuntime({
    id: options.id,
    config: {
      ...(options.taskType ? { taskType: options.taskType } : {}),
      intentContinuation: options.config,
    },
    deps: { sessionStore: store as never },
    modelAdapter: {
      async generateText(request: any) {
        requests.push(request);
        return stopResult(responses[Math.min(requests.length - 1, responses.length - 1)], 20);
      },
    } as never,
  });
  return { requests, store, runtime };
}

describe("intent continuation control-flow boundaries", () => {
  it("命中时再发一次请求，隐藏提醒按原来源落库且不渲染给用户", async () => {
    const { requests, store, runtime } = runTurn({ config, id: "intent-hit" });
    const result = await runtime.executeTurn("start");

    expect(result.response).toBe("done");
    expect(requests).toHaveLength(2);
    expect(requestText(requests[1].messages)).toContain(INTENT_CONTINUATION_PROMPT);

    const reminder = store.savedMessages.find(
      (message) => message.semantics?.source === OUTPUT_TOKEN_CONTINUATION_SOURCE,
    );
    expect(reminder).toBeDefined();
    expect(reminder?.semantics?.uiVisibility).toBe("hidden");
    expect(reminder?.semantics?.transcriptVisibility).toBe("hidden");
    expect(reminder?.visibility).toBe("model-only");
    const parts = store.savedParts.filter((part) => part.messageID === reminder?.id);
    expect(parts.some((part) => part.text === INTENT_CONTINUATION_PROMPT)).toBe(true);
  });

  it("关闭、子代理与未命中都不追加请求", async () => {
    const disabled = runTurn({
      config: { ...config, enabled: false },
      id: "intent-disabled",
    });
    expect(await disabled.runtime.executeTurn("start")).toMatchObject({ response: PROMISE_TEXT });
    expect(disabled.requests).toHaveLength(1);

    const child = runTurn({ config, id: "intent-child", taskType: "subagent_child" });
    expect(await child.runtime.executeTurn("start")).toMatchObject({ response: PROMISE_TEXT });
    expect(child.requests).toHaveLength(1);

    const negative = runTurn({
      config,
      id: "intent-negative",
      responses: ["已完成打包并重启。"],
    });
    expect(await negative.runtime.executeTurn("start")).toMatchObject({
      response: "已完成打包并重启。",
    });
    expect(negative.requests).toHaveLength(1);
  });

  it("催过一次后仍光说不做就不再催", async () => {
    const { requests, runtime } = runTurn({
      config,
      id: "intent-once",
      responses: [PROMISE_TEXT, PROMISE_TEXT],
    });
    const result = await runtime.executeTurn("start");

    expect(result.response).toBe(PROMISE_TEXT);
    expect(requests).toHaveLength(2);
    expect(requestText(requests[1].messages)).toContain(INTENT_CONTINUATION_PROMPT);
  });
});
