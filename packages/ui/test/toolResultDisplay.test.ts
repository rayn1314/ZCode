import { describe, expect, it } from "vitest";
import { readToolResultDisplay } from "../src/ToolCallBlocks/toolResultDisplay.js";

describe("readToolResultDisplay", () => {
  it.each([
    [
      {
        kind: "local_agent_message",
        status: "success",
        message: "已发送",
        targetTitle: "检查登录流程",
      },
      "targetTitle",
      "检查登录流程",
    ],
    [
      {
        kind: "task_stop",
        taskId: "agent_1",
        taskType: "local_agent",
        message: "已停止",
        title: "检查登录流程",
      },
      "title",
      "检查登录流程",
    ],
    [
      {
        kind: "task_output",
        retrievalStatus: "success",
        output: "检查完成",
        title: "检查登录流程",
      },
      "title",
      "检查登录流程",
    ],
  ])("preserves the readable title on $kind", (display, field, expectedTitle) => {
    const parsed = readToolResultDisplay({ result: { display } });

    expect(parsed).toMatchObject({
      kind: display.kind,
      [field]: expectedTitle,
    });
  });

  it.each(["", "   ", 42, null])(
    "rejects a %j title without parsing a partially valid display",
    (invalidTitle) => {
      expect(
        readToolResultDisplay({
          result: {
            display: {
              kind: "local_agent_message",
              status: "success",
              targetTitle: invalidTitle,
            },
          },
        }),
      ).toBeUndefined();
      expect(
        readToolResultDisplay({
          result: {
            display: {
              kind: "task_stop",
              taskId: "agent_1",
              taskType: "local_agent",
              message: "已停止",
              title: invalidTitle,
            },
          },
        }),
      ).toBeUndefined();
      expect(
        readToolResultDisplay({
          result: {
            display: {
              kind: "task_output",
              retrievalStatus: "success",
              title: invalidTitle,
            },
          },
        }),
      ).toBeUndefined();
    },
  );
});
