import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createComputerUseRuntime } from "../index.js";
import { CUA_APP_ASSOCIATIONS_META_KEY } from "../host-display-contract.js";

// 桥接层是官方 SDK 与开源引擎之间的全部契约差异消化点：这里用假引擎（按
// open-computer-use 0.3.6 响应形状回话并记录每次 tools/call 的实收参数）断言
// 「引擎实际收到什么」与「SDK 实际读到什么」，而不是只测桥接内部函数。
const fakeEnginePath = fileURLToPath(new URL("./fake-mcp-engine.mjs", import.meta.url));

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "cua-bridge-test-"));
});

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function useFakeEngine(label: string) {
  const logPath = join(tmpDir, `${label}.jsonl`);
  process.env.FAKE_CUA_CALL_LOG = logPath;
  const runtime = createComputerUseRuntime({
    bridge: true,
    command: process.execPath,
    args: [fakeEnginePath],
  });
  return {
    runtime,
    logPath,
    async cleanup() {
      delete process.env.FAKE_CUA_CALL_LOG;
      await runtime.dispose();
    },
  };
}

function readCalls(logPath: string) {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function textOf(result: any) {
  return result.content.find((block: any) => block.type === "text")?.text ?? "";
}

describe("Computer Use 桥接运行时", () => {
  it("list_apps：引擎纯文本转成官方 JSON {apps}，非 running 行不入表", async () => {
    const { runtime, logPath, cleanup } = useFakeEngine("list-apps");
    try {
      const result = await runtime.execute({ toolName: "list_apps", arguments: {} });
      expect(result.isError).toBeFalsy();
      const payload = JSON.parse(textOf(result));
      expect(payload.apps).toEqual([
        { pid: 4321, name: "FakeApp", bundle_id: null, active: false },
        { pid: 8888, name: "OtherApp", bundle_id: null, active: false },
      ]);
      const calls = readCalls(logPath);
      expect(calls[0].tool).toBe("list_apps");
      expect(calls[0].args).toEqual({});
    } finally {
      await cleanup();
    }
  });

  it("get_app_state：树文本转成官方 structuredContent，截图块原样保留，引擎只收到白名单参数", async () => {
    const { runtime, logPath, cleanup } = useFakeEngine("get-state");
    try {
      const result = await runtime.execute({
        toolName: "get_app_state",
        arguments: {
          app_ref: { name: "FakeApp", window_id: 77 },
          include_screenshot: true,
          disable_diffing: true,
          tree_shown_to_model: false,
        },
      });
      expect(result.isError).toBeFalsy();

      const structured = result.structuredContent;
      expect(structured.state_id.startsWith("ocu-FakeApp-")).toBe(true);
      expect(structured.app).toEqual({ pid: 4321, name: "FakeApp", bundle_id: null });
      expect(structured.window).toEqual({ title: "Fake Window" });
      expect(structured.snapshot_mode).toBe("full");
      expect(structured.elements.length).toBe(6);

      expect(structured.elements[0]).toEqual({
        index: 0,
        kind: "window",
        title: "FakeApp",
        value: null,
        actions: ["ScrollIntoView"],
      });
      expect(structured.elements[1]).toEqual({
        index: 5,
        kind: "按钮",
        title: "确定",
        value: null,
        actions: ["Invoke", "ScrollIntoView"],
      });
      expect(structured.elements[2].value).toBe("admin");
      expect(structured.elements[3].value).toBe("127.0.0.1");
      expect(structured.elements[4].title).toBeNull();
      expect(structured.elements[4].actions).toEqual([]);
      expect(structured.elements[5].title).toBe("密码");

      const imageBlock = result.content.find((block: any) => block.type === "image");
      expect(imageBlock.mimeType).toBe("image/png");
      expect(result._meta[CUA_APP_ASSOCIATIONS_META_KEY].primary.appKey).toBe("FakeApp");

      // 引擎侧只收到 {app}：嵌套 app_ref / SDK 专有键 / window_id 全部不得透传
      const calls = readCalls(logPath);
      expect(calls[0].tool).toBe("get_app_state");
      expect(calls[0].args).toEqual({ app: "FakeApp" });
    } finally {
      await cleanup();
    }
  });

  it("left_click：工具名映射 click、element_index 转 string、鼠标键与点击数透传", async () => {
    const { runtime, logPath, cleanup } = useFakeEngine("click-element");
    try {
      const result = await runtime.execute({
        toolName: "left_click",
        arguments: {
          app_ref: { name: "FakeApp" },
          target: { type: "element", index: 5 },
          mouse_button: "right",
          click_count: 2,
        },
      });
      expect(result.isError).toBeFalsy();
      const calls = readCalls(logPath);
      expect(calls[0].tool).toBe("click");
      expect(calls[0].args).toEqual({
        app: "FakeApp",
        element_index: "5",
        mouse_button: "right",
        click_count: 2,
      });
      expect(typeof calls[0].args.element_index).toBe("string");
    } finally {
      await cleanup();
    }
  });

  it("left_click：坐标目标转 x/y，strategy 映射 click_method", async () => {
    const { runtime, logPath, cleanup } = useFakeEngine("click-coordinate");
    try {
      await runtime.execute({
        toolName: "left_click",
        arguments: {
          app_ref: { name: "FakeApp" },
          target: { type: "coordinate", x: 10, y: 20 },
          strategy: "a11y",
        },
      });
      await runtime.execute({
        toolName: "left_click",
        arguments: {
          app_ref: { name: "FakeApp" },
          target: { type: "coordinate", x: 30, y: 40 },
          strategy: "event",
        },
      });
      const calls = readCalls(logPath);
      expect(calls[0].args).toEqual({ app: "FakeApp", x: 10, y: 20, click_method: "accessibility" });
      expect(calls[1].args).toEqual({ app: "FakeApp", x: 30, y: 40, click_method: "app_post" });
    } finally {
      await cleanup();
    }
  });

  it("app_ref 收敛为 pid 后：靠 get_app_state 学到的映射解析回应用名", async () => {
    const { runtime, logPath, cleanup } = useFakeEngine("pid-converge");
    try {
      // 先观察一次，让桥接学习 pid 4321 → FakeApp
      await runtime.execute({
        toolName: "get_app_state",
        arguments: { app_ref: { name: "FakeApp" } },
      });
      await runtime.execute({
        toolName: "left_click",
        arguments: {
          app_ref: { pid: 4321 },
          target: { type: "coordinate", x: 1, y: 2 },
        },
      });
      const calls = readCalls(logPath);
      expect(calls[1].tool).toBe("click");
      expect(calls[1].args.app).toBe("FakeApp");
    } finally {
      await cleanup();
    }
  });

  it("key：键位 chord 文本映射到 press_key 的 key 参数", async () => {
    const { runtime, logPath, cleanup } = useFakeEngine("press-key");
    try {
      await runtime.execute({
        toolName: "key",
        arguments: { app_ref: { name: "FakeApp" }, text: "ctrl+a" },
      });
      const calls = readCalls(logPath);
      expect(calls[0].tool).toBe("press_key");
      expect(calls[0].args).toEqual({ app: "FakeApp", key: "ctrl+a" });
    } finally {
      await cleanup();
    }
  });

  it("type：映射 type_text 且只带 app/text", async () => {
    const { runtime, logPath, cleanup } = useFakeEngine("type-text");
    try {
      await runtime.execute({
        toolName: "type",
        arguments: { app_ref: { name: "FakeApp" }, text: "hello" },
      });
      const calls = readCalls(logPath);
      expect(calls[0].tool).toBe("type_text");
      expect(calls[0].args).toEqual({ app: "FakeApp", text: "hello" });
    } finally {
      await cleanup();
    }
  });

  it("left_click_drag：元素目标经观察缓存解析为帧中心像素坐标", async () => {
    const { runtime, logPath, cleanup } = useFakeEngine("drag-elements");
    try {
      await runtime.execute({
        toolName: "get_app_state",
        arguments: { app_ref: { name: "FakeApp" } },
      });
      await runtime.execute({
        toolName: "left_click_drag",
        arguments: {
          app_ref: { name: "FakeApp" },
          from_target: { type: "element", index: 5 },
          to: { type: "element", index: 6 },
        },
      });
      const calls = readCalls(logPath);
      expect(calls[1].tool).toBe("drag");
      // 按钮 5 Frame {100,200,80,30} 中心 (140,215)；编辑 6 Frame {100,260,200,24} 中心 (200,272)
      expect(calls[1].args).toEqual({
        app: "FakeApp",
        from_x: 140,
        from_y: 215,
        to_x: 200,
        to_y: 272,
      });
    } finally {
      await cleanup();
    }
  });

  it("left_click_drag：未观察过的应用元素目标 fail closed，不猜测坐标", async () => {
    const { runtime, logPath, cleanup } = useFakeEngine("drag-unobserved");
    try {
      const result = await runtime.execute({
        toolName: "left_click_drag",
        arguments: {
          app_ref: { name: "NeverSeen" },
          from_target: { type: "element", index: 1 },
          to: { type: "element", index: 2 },
        },
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("get_app_state");
      // 引擎侧零调用：拒绝发生在桥接层，不把猜测坐标发给引擎
      expect(readCalls(logPath).length).toBe(0);
    } finally {
      await cleanup();
    }
  });

  it("scroll：映射 direction/pages，坐标目标被明确拒绝", async () => {
    const { runtime, logPath, cleanup } = useFakeEngine("scroll");
    try {
      await runtime.execute({
        toolName: "scroll",
        arguments: {
          app_ref: { name: "FakeApp" },
          target: { type: "element", index: 5 },
          scroll_direction: "down",
          scroll_amount: 3,
        },
      });
      await runtime.execute({
        toolName: "scroll",
        arguments: { app_ref: { name: "FakeApp" }, target: { type: "element", index: 5 } },
      });
      const coordinate = await runtime.execute({
        toolName: "scroll",
        arguments: {
          app_ref: { name: "FakeApp" },
          target: { type: "coordinate", x: 5, y: 5 },
          scroll_direction: "down",
        },
      });
      const calls = readCalls(logPath);
      expect(calls[0].tool).toBe("scroll");
      expect(calls[0].args).toEqual({
        app: "FakeApp",
        element_index: "5",
        direction: "down",
        pages: 3,
      });
      expect(calls[1].args.pages).toBe(1);
      expect(coordinate.isError).toBe(true);
      expect(textOf(coordinate)).toContain("element target");
      expect(calls.length).toBe(2);
    } finally {
      await cleanup();
    }
  });

  it("set_value 与 perform_action：映射到引擎工具名与扁平参数", async () => {
    const { runtime, logPath, cleanup } = useFakeEngine("set-perform");
    try {
      await runtime.execute({
        toolName: "set_value",
        arguments: {
          app_ref: { name: "FakeApp" },
          target: { type: "element", index: 6 },
          value: "rayn@example.com",
        },
      });
      await runtime.execute({
        toolName: "perform_action",
        arguments: {
          app_ref: { name: "FakeApp" },
          target: { type: "element", index: 5 },
          action: "Invoke",
        },
      });
      const calls = readCalls(logPath);
      expect(calls[0].tool).toBe("set_value");
      expect(calls[0].args).toEqual({
        app: "FakeApp",
        element_index: "6",
        value: "rayn@example.com",
      });
      expect(calls[1].tool).toBe("perform_secondary_action");
      expect(calls[1].args).toEqual({
        app: "FakeApp",
        element_index: "5",
        action: "Invoke",
      });
    } finally {
      await cleanup();
    }
  });

  it("select_text / paste：引擎没有对应工具，桥接层语义化拒绝且不发起调用", async () => {
    const { runtime, logPath, cleanup } = useFakeEngine("unsupported");
    try {
      const selectResult = await runtime.execute({
        toolName: "select_text",
        arguments: { app_ref: { name: "FakeApp" }, target: { type: "element", index: 6 } },
      });
      const pasteResult = await runtime.execute({
        toolName: "paste",
        arguments: { app_ref: { name: "FakeApp" }, text: "x" },
      });
      expect(selectResult.isError).toBe(true);
      expect(pasteResult.isError).toBe(true);
      expect(textOf(selectResult)).toContain("not supported");
      expect(readCalls(logPath).length).toBe(0);
    } finally {
      await cleanup();
    }
  });

  it("get_app_state：引擎 isError（如 appNotFound）原样透传", async () => {
    const { runtime, logPath, cleanup } = useFakeEngine("engine-error");
    try {
      const result = await runtime.execute({
        toolName: "get_app_state",
        arguments: { app_ref: { name: "ErrApp" } },
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("appNotFound");
      expect(readCalls(logPath)[0].args).toEqual({ app: "ErrApp" });
    } finally {
      await cleanup();
    }
  });

  it("request_access / stop_computer_control：保留本地语义化处理", async () => {
    const { runtime, cleanup } = useFakeEngine("special-tools");
    try {
      const access = await runtime.execute({ toolName: "request_access", arguments: {} });
      expect(JSON.parse(textOf(access)).accessibility.status_after).toBe("not_required");
      const stop = await runtime.execute({ toolName: "stop_computer_control", arguments: {} });
      expect(JSON.parse(textOf(stop))).toEqual({ ok: true });
    } finally {
      await cleanup();
    }
  });

  it("未知工具：宽容透传，仅做 app_ref→app 归一", async () => {
    const { runtime, logPath, cleanup } = useFakeEngine("unknown-tool");
    try {
      const result = await runtime.execute({
        toolName: "forward_unknown",
        arguments: { app_ref: { name: "FakeApp" }, extra: 1 },
      });
      expect(result.isError).toBeFalsy();
      expect(textOf(result)).toContain("forward_unknown");
      const calls = readCalls(logPath);
      expect(calls[0].tool).toBe("forward_unknown");
      expect(calls[0].args).toEqual({ extra: 1, app: "FakeApp" });
    } finally {
      await cleanup();
    }
  });

  it("dispose 后 execute：fail closed 文案", async () => {
    const { runtime, cleanup } = useFakeEngine("disposed");
    await runtime.dispose();
    try {
      const result = await runtime.execute({ toolName: "list_apps", arguments: {} });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("disposed");
    } finally {
      await cleanup();
    }
  });
});
