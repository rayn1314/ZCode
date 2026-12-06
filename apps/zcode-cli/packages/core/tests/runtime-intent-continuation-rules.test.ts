import { describe, expect, it } from "vitest";
import { DEFAULT_INTENT_CONTINUATION_PREFERENCES } from "@zcode/shared";
import {
  buildIntentContinuationRules,
  classifyIntentContinuation,
  evaluateIntentContinuation,
} from "../src/runtime/methods/turn-intent-continuation.js";

const config = {
  ...DEFAULT_INTENT_CONTINUATION_PREFERENCES,
  // 规则表只测文本分类，门槛放到最低。
  minToolCalls: 0,
};

function classify(text: string) {
  return classifyIntentContinuation(
    text,
    buildIntentContinuationRules(config),
    config.maxTextLength,
  );
}

function evaluate(text: string, overrides: Partial<typeof config> = {}) {
  return evaluateIntentContinuation({
    text,
    finishReason: "stop",
    turnToolCallCount: 10,
    continuationCount: 0,
    config: { ...config, ...overrides },
    isSubagentChild: false,
  });
}

describe("intent continuation text classification", () => {
  it("命中计划规则：先排除后命中，计划标记词后跟动作词", () => {
    expect(classify("前置说明。现在打包并重启 dev，然后在浏览器里实测。")).toBe("plan");
    expect(classify("接下来执行构建，随后检查输出。")).toBe("plan");
  });

  it("命中试探规则：用/拿 + 测试类动作 + 一下", () => {
    expect(classify("我用 curl 通过这个代理测试一下实际连通性。")).toBe("probe");
  });

  it("排除对用户说话、已完成、交给用户决定", () => {
    expect(classify("现在打包并重启，你看着办。")).toBe("second_person");
    expect(classify("您提到的方案我已经看过。")).toBe("second_person");
    expect(classify("已完成打包并重启。")).toBe("done");
    expect(classify("提交了改动。")).toBe("done");
    expect(classify("开始处理了，等结果。")).toBe("done");
    expect(classify("要不要重来一遍。")).toBe("handoff");
    expect(classify("建议先看看日志。")).toBe("handoff");
  });

  it("排除结构化文本、疑问句、超长文本与空文本", () => {
    expect(classify("- 现在打包\n- 然后重启")).toBe("structured");
    expect(classify("| 步骤 | 状态 |\n| --- | --- |\n| 打包 | 待办 |")).toBe("structured");
    expect(classify("现在打包并重启？")).toBe("question");
    expect(classify("现在" + "打包".repeat(200))).toBe("too_long");
    expect(classify("   ")).toBe("empty");
  });

  it("普通陈述不命中", () => {
    expect(classify("今天天气不错。")).toBe("none");
  });
});

describe("intent continuation word-list boundaries", () => {
  it("清空对用户说话的词后，含「你」的文本不再被这一组排除", () => {
    const custom = { ...config, secondPerson: [] };
    const rules = buildIntentContinuationRules(custom);
    expect(classifyIntentContinuation("现在打包，你看下结果。", rules, custom.maxTextLength)).toBe(
      "plan",
    );
  });

  it("清空计划标记词或动作词时计划规则整体停用", () => {
    const noPlan = buildIntentContinuationRules({ ...config, planMarkers: [] });
    expect(classifyIntentContinuation("现在打包并重启。", noPlan, config.maxTextLength)).toBe(
      "none",
    );
    const noProbe = buildIntentContinuationRules({ ...config, probeVerbs: [] });
    expect(classifyIntentContinuation("现在打包并重启。", noProbe, config.maxTextLength)).toBe(
      "none",
    );
  });

  it("清空已完成的词后完成规则只剩固定的「开始…了」", () => {
    const rules = buildIntentContinuationRules({ ...config, doneRoots: [] });
    expect(classifyIntentContinuation("已经完成。", rules, config.maxTextLength)).toBe("none");
    expect(classifyIntentContinuation("开始处理了。", rules, config.maxTextLength)).toBe("done");
  });

  it("正则特殊字符按字面匹配，编译不抛错", () => {
    const custom = { ...config, planMarkers: ["现在("], probeVerbs: ["打包"] };
    const rules = buildIntentContinuationRules(custom);
    expect(() => buildIntentContinuationRules(custom)).not.toThrow();
    expect(classifyIntentContinuation("现在(打包。", rules, config.maxTextLength)).toBe("plan");
    expect(classifyIntentContinuation("现在X打包。", rules, config.maxTextLength)).toBe("none");
  });
});

describe("intent continuation gates", () => {
  it("配置缺失、关闭与子代理都不续跑", () => {
    expect(
      evaluateIntentContinuation({
        text: "现在打包并重启。",
        finishReason: "stop",
        turnToolCallCount: 10,
        continuationCount: 0,
        config: undefined,
        isSubagentChild: false,
      }).reason,
    ).toBe("disabled");
    expect(evaluate("现在打包并重启。", { enabled: false }).reason).toBe("disabled");
    expect(
      evaluateIntentContinuation({
        text: "现在打包并重启。",
        finishReason: "stop",
        turnToolCallCount: 10,
        continuationCount: 0,
        config,
        isSubagentChild: true,
      }).reason,
    ).toBe("subagent");
  });

  it("非 stop、工具次数不足、已达上限都不续跑", () => {
    expect(
      evaluateIntentContinuation({
        text: "现在打包并重启。",
        finishReason: "length",
        turnToolCallCount: 10,
        continuationCount: 0,
        config,
        isSubagentChild: false,
      }).reason,
    ).toBe("finish_reason");
    expect(evaluate("现在打包并重启。", { minToolCalls: 20 }).reason).toBe("tool_calls");
    expect(
      evaluateIntentContinuation({
        text: "现在打包并重启。",
        finishReason: "stop",
        turnToolCallCount: 10,
        continuationCount: 1,
        config,
        isSubagentChild: false,
      }).reason,
    ).toBe("limit");
  });

  it("配置的上限不能超过 core 硬上限 3", () => {
    expect(
      evaluateIntentContinuation({
        text: "现在打包并重启。",
        finishReason: "stop",
        turnToolCallCount: 10,
        continuationCount: 3,
        config: { ...config, maxContinuations: 9 },
        isSubagentChild: false,
      }).reason,
    ).toBe("limit");
  });
});
