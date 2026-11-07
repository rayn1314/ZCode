// Computer Use 桥接运行时：把官方 CUA 工具面（get_app_state/type/list_apps 等）转发到
// 开源引擎 open-computer-use 的 MCP server。仅当显式开启桥接模式时由 index.js 使用。
//
// 官方插件 SDK（0.6.5）与开源引擎的契约差异全部在这一层消化：
//   - 请求侧：SDK 发嵌套 app_ref 与官方工具名（left_click/left_click_drag/perform_action/
//     key/type），引擎要扁平 app 与自己的工具名（click/drag/perform_secondary_action/
//     press_key/type_text），且所有工具 additionalProperties=false —— 必须按引擎 schema
//     精确白名单构造，禁止透传 SDK 专有键（include_screenshot/disable_diffing/strategy/
//     modifiers 等），否则引擎 schema 校验直接拒绝。
//   - 响应侧：引擎 list_apps 返回纯文本、get_app_state 返回「树文本+截图」且没有
//     structuredContent；官方 SDK 的 inventory()/appStateOf() 需要 JSON {apps} 与
//     state_id/app/window/elements，否则应用列表恒为空、观察报 STRUCTURED_STATE_UNAVAILABLE。
import { createMcpStdioClient } from "./bridge-mcp-client.js";
import { CUA_APP_ASSOCIATIONS_META_KEY } from "./host-display-contract.js";

// 官方工具名 → open-computer-use 工具名。
const TOOL_ALIASES = Object.freeze({
  list_apps: "list_apps",
  get_app_state: "get_app_state",
  type: "type_text",
  type_text: "type_text",
  click: "click",
  left_click: "click",
  key: "press_key",
  hold_key: "press_key",
  press_key: "press_key",
  scroll: "scroll",
  drag: "drag",
  left_click_drag: "drag",
  set_value: "set_value",
  perform_secondary_action: "perform_secondary_action",
  perform_action: "perform_secondary_action",
});

// 引擎没有对应工具的能力：本地语义化拒绝（与 open_application 同款 fail-closed 文案）。
const UNSUPPORTED_TOOLS = Object.freeze({
  select_text:
    "select_text is not supported by the open-source CUA engine; use set_value to assign an element's value directly.",
  paste:
    "paste is not supported by the open-source CUA engine (no clipboard tool); use setValue on settable elements or typeText for plain text.",
});

// 引擎 list_apps 文本行格式：`name -- name [running, pid=N, window=T]`
const LIST_APPS_LINE_RE = /^(.+?) -- .+? \[running, pid=(\d+), window=(.*)\]$/;
// 引擎 get_app_state 树文本头部：`App=<name> (pid N)` / `Window: "<title>", App: <name>.`
const TREE_APP_HEADER_RE = /^App=(.*?) \(pid (\d+)\)$/m;
const TREE_WINDOW_HEADER_RE = /^Window: "(.*?)", App:/m;
// 元素行：`\t<index> <role> <attrs> Frame: {x: N, y: N, width: N, height: N}`
const TREE_ELEMENT_RE = /^\t*(\d+)\s+(\S+)(.*)$/;
const TREE_FRAME_RE = / Frame: \{x: (-?\d+(?:\.\d+)?), y: (-?\d+(?:\.\d+)?), width: (\d+(?:\.\d+)?), height: (\d+(?:\.\d+)?)\}$/;

// pid → 应用名：SDK 绑定成功后收敛的 app_ref 只带 pid，而引擎按名字匹配进程。
// 两张表都从引擎响应里学习（list_apps 行 / get_app_state 头部）。
const pidToAppName = new Map();
// 应用名 → 元素索引 → Frame：引擎 drag 只收像素坐标，元素目标需要帧中心点。
// 键与引擎连接内的 element_index 状态同生命周期：每次 get_app_state 成功后整体刷新。
const appElementFrames = new Map();

let stateSeq = 0;

function textResult(text, { isError = false } = {}) {
  return { content: [{ type: "text", text }], isError };
}

function jsonResult(value, options) {
  return textResult(JSON.stringify(value), options);
}

function resultText(result) {
  if (!result || !Array.isArray(result.content)) return "";
  return result.content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

function withPrimaryAppMeta(result, app) {
  if (!app || !result || typeof result !== "object") return result;
  return {
    ...result,
    _meta: {
      ...(result._meta ?? {}),
      [CUA_APP_ASSOCIATIONS_META_KEY]: { primary: { appKey: app, displayName: app } },
    },
  };
}

/**
 * 从官方 SDK 的 app_ref（或老调用方的扁平字段）解析引擎要的 app 标识。
 * name 直接用；bundle_id 次之；pid 查学习表，未命中时降级传数字串（引擎会给出
 * 可读的 appNotFound，而不是把 pid 当名字静默匹配错应用）。
 */
function resolveAppIdentity(args) {
  const ref = args?.app_ref;
  if (ref && typeof ref === "object" && !Array.isArray(ref)) {
    if (typeof ref.name === "string" && ref.name.trim()) return ref.name.trim();
    if (typeof ref.bundle_id === "string" && ref.bundle_id.trim()) return ref.bundle_id.trim();
    if (typeof ref.pid === "number") {
      return pidToAppName.get(ref.pid) ?? String(ref.pid);
    }
    return undefined;
  }
  for (const key of ["app", "app_id", "application", "application_id", "bundle_id", "appId"]) {
    const value = args?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number") return pidToAppName.get(value) ?? String(value);
  }
  return undefined;
}

/** 元素目标 → 帧中心像素；坐标目标原样返回。无缓存返回 null（调用方 fail closed）。 */
function resolvePoint(target, app) {
  if (!target || typeof target !== "object") return undefined;
  if (target.type === "coordinate") {
    return { x: target.x, y: target.y };
  }
  if (target.type === "element") {
    const frame = appElementFrames.get(app)?.get(Number(target.index));
    return frame
      ? { x: Math.round(frame.x + frame.width / 2), y: Math.round(frame.y + frame.height / 2) }
      : null;
  }
  return undefined;
}

// ─────────────────────────────────────────────────────────── 引擎响应解析

function parseListAppsText(text) {
  const apps = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(LIST_APPS_LINE_RE);
    if (!m) continue;
    const name = m[1].trim();
    const pid = Number(m[2]);
    pidToAppName.set(pid, name);
    apps.push({ pid, name, bundle_id: null, active: false });
  }
  return apps;
}

/**
 * 解析引擎 get_app_state 的树文本。
 * 逐行从右向左剥离 Frame / Actions / Value / ID，剩余部分是标题。
 * 解析失败的行跳过（fail closed 于数据缺失，绝不猜索引）。
 */
function parseEngineTree(text) {
  const parsed = { name: null, pid: null, windowTitle: null, elements: [], frames: new Map() };
  const appHeader = text.match(TREE_APP_HEADER_RE);
  if (appHeader) {
    parsed.name = appHeader[1].trim();
    parsed.pid = Number(appHeader[2]);
  }
  const windowHeader = text.match(TREE_WINDOW_HEADER_RE);
  if (windowHeader) parsed.windowTitle = windowHeader[1];

  for (const line of text.split(/\r?\n/)) {
    const elementMatch = line.match(TREE_ELEMENT_RE);
    if (!elementMatch) continue;
    const index = Number(elementMatch[1]);
    const role = elementMatch[2];
    let rest = elementMatch[3];

    const frameMatch = rest.match(TREE_FRAME_RE);
    if (!frameMatch) continue;
    const frame = {
      x: Number(frameMatch[1]),
      y: Number(frameMatch[2]),
      width: Number(frameMatch[3]),
      height: Number(frameMatch[4]),
    };
    rest = rest.slice(0, frameMatch.index);

    let actions = [];
    const actionsIndex = rest.lastIndexOf(" Actions: ");
    if (actionsIndex >= 0) {
      actions = rest
        .slice(actionsIndex + " Actions: ".length)
        .split(",")
        .map((action) => action.trim())
        .filter(Boolean);
      rest = rest.slice(0, actionsIndex);
    }

    // 引擎在 Actions 块前用独立的 Secondary 词标记「该元素还有 secondary actions」，
    // 它不是标题/值的一部分（须在剥 Value 之前处理，否则值会带上这个尾巴）。
    if (rest.endsWith(" Secondary")) rest = rest.slice(0, -" Secondary".length);

    let value = null;
    const valueIndex = rest.lastIndexOf(" Value: ");
    if (valueIndex >= 0) {
      // 值与右侧 Actions 块之间的分隔空格会被 slice 带进来，序列化格式里尾空格无意义。
      value = rest.slice(valueIndex + " Value: ".length).trim();
      rest = rest.slice(0, valueIndex);
    }

    const idIndex = rest.lastIndexOf(" ID: ");
    if (idIndex >= 0) rest = rest.slice(0, idIndex);

    const title = rest.trim();
    parsed.elements.push({
      index,
      kind: role,
      title: title === "" ? null : title,
      value,
      actions,
    });
    parsed.frames.set(index, frame);
  }
  return parsed;
}

// ─────────────────────────────────────────────────────────── 响应转换

function transformListApps(result) {
  if (result?.isError) return result;
  return jsonResult({ apps: parseListAppsText(resultText(result)) });
}

function transformGetAppState(result, requestedApp) {
  if (result?.isError) return result;
  const text = resultText(result);
  const parsed = parseEngineTree(text);
  const appKey = parsed.name ?? requestedApp ?? "unknown";
  if (parsed.pid !== null && parsed.name) pidToAppName.set(parsed.pid, parsed.name);
  if (parsed.frames.size > 0) appElementFrames.set(appKey, parsed.frames);
  return {
    content: result.content ?? [{ type: "text", text }],
    structuredContent: {
      state_id: `ocu-${appKey}-${++stateSeq}`,
      app: { pid: parsed.pid, name: parsed.name ?? appKey, bundle_id: null },
      window: parsed.windowTitle !== null ? { title: parsed.windowTitle } : {},
      elements: parsed.elements,
      snapshot_mode: "full",
    },
    isError: false,
    _meta: {
      [CUA_APP_ASSOCIATIONS_META_KEY]: { primary: { appKey, displayName: appKey } },
    },
  };
}

// ─────────────────────────────────────────────────────────── 请求转换

/**
 * 按引擎 schema 白名单构造参数。返回 {tool, engineArgs} 或 {error}；
 * observe 类工具额外带 transform 决定响应是否要走官方形状转换。
 */
function planEngineCall(engineTool, args, app) {
  switch (engineTool) {
    case "list_apps":
      return { tool: "list_apps", engineArgs: {}, transform: transformListApps };

    case "get_app_state": {
      if (!app) return { error: "get_app_state needs an app (app_ref name, bundle_id or pid)." };
      return {
        tool: "get_app_state",
        engineArgs: { app },
        transform: (result) => transformGetAppState(result, app),
      };
    }

    case "click": {
      if (!app) return { error: "click needs an app (app_ref name, bundle_id or pid)." };
      const target = args?.target;
      const engineArgs = { app };
      if (target?.type === "element") {
        engineArgs.element_index = String(target.index);
      } else if (target?.type === "coordinate") {
        engineArgs.x = target.x;
        engineArgs.y = target.y;
      } else {
        return { error: "click needs a target (element index or coordinate)." };
      }
      if (args.mouse_button) engineArgs.mouse_button = args.mouse_button;
      if (args.click_count !== undefined) engineArgs.click_count = args.click_count;
      if (args.strategy === "a11y") engineArgs.click_method = "accessibility";
      else if (args.strategy === "event") engineArgs.click_method = "app_post";
      return { tool: "click", engineArgs, app };
    }

    case "drag": {
      if (!app) return { error: "drag needs an app (app_ref name, bundle_id or pid)." };
      const from = resolvePoint(args?.from_target, app);
      const to = resolvePoint(args?.to, app);
      if (from === null || to === null) {
        return {
          error:
            `drag could not resolve an element target for ${app}: the bridge only knows element ` +
            "frames after a get_app_state observation of that app (coordinate targets work without one).",
        };
      }
      if (!from || !to) {
        return { error: "drag needs from_target and to (element indices or pixel coordinates)." };
      }
      return {
        tool: "drag",
        engineArgs: { app, from_x: from.x, from_y: from.y, to_x: to.x, to_y: to.y },
        app,
      };
    }

    case "scroll": {
      if (!app) return { error: "scroll needs an app (app_ref name, bundle_id or pid)." };
      const target = args?.target;
      if (target?.type !== "element") {
        return {
          error:
            "scroll needs an element target; the open-source engine scrolls a specific element " +
            "and does not accept bare coordinates.",
        };
      }
      return {
        tool: "scroll",
        engineArgs: {
          app,
          element_index: String(target.index),
          direction: args.scroll_direction,
          pages: args.scroll_amount ?? 1,
        },
        app,
      };
    }

    case "type_text":
      if (!app) return { error: "type needs an app (app_ref name, bundle_id or pid)." };
      return { tool: "type_text", engineArgs: { app, text: args?.text ?? "" }, app };

    case "press_key":
      if (!app) return { error: "key needs an app (app_ref name, bundle_id or pid)." };
      // SDK 把键位chord放在 text 字段，引擎参数名叫 key。
      return { tool: "press_key", engineArgs: { app, key: args?.text ?? "" }, app };

    case "set_value": {
      if (!app) return { error: "set_value needs an app (app_ref name, bundle_id or pid)." };
      const target = args?.target;
      if (target?.type !== "element") {
        return { error: "set_value needs an element target." };
      }
      return {
        tool: "set_value",
        engineArgs: { app, element_index: String(target.index), value: args?.value ?? "" },
        app,
      };
    }

    case "perform_secondary_action": {
      if (!app) return { error: "perform_action needs an app (app_ref name, bundle_id or pid)." };
      const target = args?.target;
      if (target?.type !== "element") {
        return { error: "perform_action needs an element target." };
      }
      return {
        tool: "perform_secondary_action",
        engineArgs: { app, element_index: String(target.index), action: args?.action ?? "" },
        app,
      };
    }

    default: {
      // 未知工具：宽容透传（仅做 app_ref→app 归一），由引擎自己报错。
      const engineArgs = { ...(args ?? {}) };
      delete engineArgs.app_ref;
      if (app) engineArgs.app = app;
      return { tool: engineTool, engineArgs };
    }
  }
}

// 官方有、开源引擎没有的工具：在桥接层做语义化本地处理。
function handleSpecialTool(toolName) {
  switch (toolName) {
    case "request_access":
      // Windows 上 open-computer-use 不需要辅助功能/屏幕录制授权；not_required 让
      // UI 的权限详情渲染为"已满足"（见 ui cuaAccessDetails statusAfterToBoolean）。
      return jsonResult({
        accessibility: { status_after: "not_required" },
        screen_recording: { status_after: "not_required" },
        permission_request: { status_after: "not_required" },
      });
    case "stop_computer_control":
      return jsonResult({ ok: true });
    case "status":
      return jsonResult({
        ok: true,
        engine: "open-computer-use",
        bridge: "zcode-cua-bridge",
        platform: process.platform,
      });
    case "open_application":
      return textResult(
        "open_application is not supported by the open-source CUA bridge yet. " +
          "Use get_app_state on the target app instead.",
        { isError: true },
      );
    default:
      return null;
  }
}

export function createBridgeComputerUseRuntime(options = {}) {
  const client = createMcpStdioClient({
    command: options.command,
    args: options.args,
  });
  let disposed = false;

  return {
    async execute({ toolName, arguments: args }) {
      if (disposed) {
        return textResult("Computer Use bridge runtime is disposed.", { isError: true });
      }
      const name = typeof toolName === "string" ? toolName.trim().toLowerCase() : "";
      const special = handleSpecialTool(name);
      if (special) return special;
      const unsupported = UNSUPPORTED_TOOLS[name];
      if (unsupported) return textResult(unsupported, { isError: true });

      const app = resolveAppIdentity(args);
      const plan = planEngineCall(TOOL_ALIASES[name] ?? name, args, app);
      if (plan.error) return textResult(plan.error, { isError: true });
      try {
        const result = await client.callTool(plan.tool, plan.engineArgs);
        if (plan.transform) return plan.transform(result);
        return withPrimaryAppMeta(result, plan.app);
      } catch (error) {
        return textResult(
          `Computer Use bridge call failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
          { isError: true },
        );
      }
    },
    async closeSession() {
      // 桥接 runtime 无会话态；执行间共享同一个开源 MCP server 连接。
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      await client.close();
    },
  };
}
