// 桥接单测专用假引擎：按 open-computer-use 0.3.6 的响应形状走 MCP stdio JSON-RPC，
// 把每次 tools/call 的 {tool, args} 追加写入 FAKE_CUA_CALL_LOG 指定文件供测试断言。
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";

const logPath = process.env.FAKE_CUA_CALL_LOG;

// 1x1 透明 PNG（只断言块类型，不解码）
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

// 引擎 list_apps 文本格式：`name -- name [running, pid=N, window=T]`
const LIST_APPS_TEXT = [
  "FakeApp -- FakeApp [running, pid=4321, window=Fake Window]",
  "OtherApp -- OtherApp [running, pid=8888, window=Other]",
  "NotRunningApp -- NotRunningApp [not running]",
].join("\n");

// 引擎 get_app_state 树文本样本：覆盖窗口/按钮/编辑/组合框/无标题 pane/密码占位符。
const TREE_TEXT = [
  "App=FakeApp (pid 4321)",
  'Window: "Fake Window", App: FakeApp.',
  "\t0 window FakeApp Secondary Actions: ScrollIntoView Frame: {x: 0, y: 0, width: 800, height: 600}",
  "\t\t5 按钮 确定  Actions: Invoke, ScrollIntoView Frame: {x: 100, y: 200, width: 80, height: 30}",
  "\t\t6 编辑 用户名 Value: admin  Actions: SetValue, ScrollIntoView Frame: {x: 100, y: 260, width: 200, height: 24}",
  "\t\t7 组合框 主机 Value: 127.0.0.1 Secondary Actions: SetValue, Expand Frame: {x: 100, y: 300, width: 150, height: 24}",
  "\t\t8 pane  Frame: {x: 10, y: 10, width: 400, height: 100}",
  "\t\t9 切换按钮 密码 Secondary Actions: Toggle Frame: {x: 100, y: 340, width: 60, height: 24}",
].join("\n");

function reply(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function logCall(name, args) {
  if (!logPath) return;
  appendFileSync(logPath, JSON.stringify({ tool: name, args: args ?? {} }) + "\n");
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.method === "initialize") {
    reply({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "fake-cua-engine", version: "0.0.0" },
      },
    });
    return;
  }
  if (msg.method !== "tools/call") return; // notifications/initialized 等通知无 id，忽略
  const name = msg.params?.name;
  const args = msg.params?.arguments ?? {};
  logCall(name, args);

  if (name === "list_apps") {
    reply({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: LIST_APPS_TEXT }] } });
    return;
  }
  if (name === "get_app_state") {
    if (args.app === "ErrApp") {
      reply({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: 'appNotFound("ErrApp") at Resolve-App, runtime.ps1: line 329' }],
          isError: true,
        },
      });
      return;
    }
    reply({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [
          { type: "text", text: TREE_TEXT },
          { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
        ],
      },
    });
    return;
  }
  // 其余工具：回显实际收到的工具名与参数，测试据此断言桥接的请求构造。
  reply({
    jsonrpc: "2.0",
    id: msg.id,
    result: { content: [{ type: "text", text: JSON.stringify({ echo_tool: name, echo_args: args }) }] },
  });
});
