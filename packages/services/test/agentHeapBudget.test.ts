import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_HEAP_LIMIT_ENV,
  CORE_HEAP_LIMIT_ENV,
  DEFAULT_AGENT_HEAP_LIMIT_MB,
  DEFAULT_CORE_HEAP_LIMIT_MB,
  appendHeapLimitFlag,
  buildHeapLimitFlag,
  hasHeapLimitFlag,
  isNodeRuntimeCommand,
  prependHeapLimitFlag,
  resolveAgentHeapBudget,
  resolveCoreHeapBudget,
  withNodeOptionsHeapLimit,
} from "@zcode/shared";
import { resolveDefaultZCodeAgentCommand } from "#src/zcode-agent/zcodeAgentProcessManager.js";

const ENV_KEYS = [
  AGENT_HEAP_LIMIT_ENV,
  CORE_HEAP_LIMIT_ENV,
  "ZCODE_AGENT_SERVER_COMMAND",
  "ZCODE_AGENT_SERVER_ARGS_JSON",
  "ZCODE_AGENT_SERVER_CWD",
  "NODE_OPTIONS",
] as const;

const originalEnv = new Map<string, string | undefined>(
  ENV_KEYS.map((key) => [key, process.env[key]]),
);

afterEach(() => {
  for (const [key, value] of originalEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

function clearAgentCommandEnv(): void {
  delete process.env.ZCODE_AGENT_SERVER_COMMAND;
  delete process.env.ZCODE_AGENT_SERVER_ARGS_JSON;
  delete process.env.ZCODE_AGENT_SERVER_CWD;
}

describe("agent 堆上限预算解析", () => {
  it("缺省走 3072 / core 1024，并标记来源为 default", () => {
    expect(resolveAgentHeapBudget({})).toEqual({
      limitMb: DEFAULT_AGENT_HEAP_LIMIT_MB,
      source: "default",
    });
    expect(resolveCoreHeapBudget({})).toEqual({
      limitMb: DEFAULT_CORE_HEAP_LIMIT_MB,
      source: "default",
    });
    expect(DEFAULT_AGENT_HEAP_LIMIT_MB).toBe(3072);
    expect(DEFAULT_CORE_HEAP_LIMIT_MB).toBe(1024);
  });

  it("环境变量覆盖优先，非法值回落到缺省而不是静默取 0", () => {
    expect(resolveAgentHeapBudget({ [AGENT_HEAP_LIMIT_ENV]: " 2048 " })).toEqual({
      limitMb: 2048,
      source: "env",
    });
    for (const raw of ["0", "128", "abc", "99999", ""]) {
      expect(resolveAgentHeapBudget({ [AGENT_HEAP_LIMIT_ENV]: raw }).source).toBe("default");
    }
  });
});

describe("Node CLI 旗标注入", () => {
  it("缺省渲染成 --max-old-space-size=<n>", () => {
    expect(buildHeapLimitFlag(3072)).toBe("--max-old-space-size=3072");
    expect(buildHeapLimitFlag(3072.9)).toBe("--max-old-space-size=3072");
  });

  it("fork 的 execArgv 去掉继承的同名旗标（含两段式）后追加权威值", () => {
    expect(
      appendHeapLimitFlag(["--inspect", "--max-old-space-size=512", "--trace-warnings"], 1024),
    ).toEqual(["--inspect", "--trace-warnings", "--max-old-space-size=1024"]);
    expect(appendHeapLimitFlag(["--max-old-space-size", "512"], 1024)).toEqual([
      "--max-old-space-size=1024",
    ]);
  });

  it("spawn args 的旗标必须落在入口脚本之前；调用方已显式配置时原样保留", () => {
    expect(prependHeapLimitFlag(["zcode.cjs", "app-server", "--stdio"], 3072)).toEqual([
      "--max-old-space-size=3072",
      "zcode.cjs",
      "app-server",
      "--stdio",
    ]);
    const explicit = ["--max-old-space-size=4096", "zcode.cjs"];
    expect(prependHeapLimitFlag(explicit, 3072)).toEqual(explicit);
    expect(hasHeapLimitFlag(["--max-old-space-size", "4096"])).toBe(true);
  });

  it("只把 Node 命令认作可注入 CLI 旗标的目标", () => {
    expect(isNodeRuntimeCommand("/usr/bin/node")).toBe(true);
    expect(isNodeRuntimeCommand("C:\\Program Files\\nodejs\\node.exe")).toBe(true);
    expect(isNodeRuntimeCommand("/opt/app/zcode-agent")).toBe(false);
    expect(isNodeRuntimeCommand("node_modules/.bin/tsx")).toBe(false);
    expect(isNodeRuntimeCommand("/tmp/custom", "/tmp/custom")).toBe(true);
  });

  it("原生二进制的 NODE_OPTIONS 不被运维显式上限覆盖", () => {
    expect(withNodeOptionsHeapLimit(undefined, 3072)).toEqual({
      nodeOptions: "--max-old-space-size=3072",
      applied: true,
    });
    expect(withNodeOptionsHeapLimit("--enable-source-maps", 3072)).toEqual({
      nodeOptions: "--enable-source-maps --max-old-space-size=3072",
      applied: true,
    });
    expect(withNodeOptionsHeapLimit("--max-old-space-size=8192", 3072)).toEqual({
      nodeOptions: "--max-old-space-size=8192",
      applied: false,
    });
  });
});

describe("resolveDefaultZCodeAgentCommand 的堆上限注入", () => {
  it("Node 命令：旗标前置到入口脚本之前", () => {
    clearAgentCommandEnv();
    delete process.env[AGENT_HEAP_LIMIT_ENV];
    process.env.ZCODE_AGENT_SERVER_COMMAND = process.execPath;
    process.env.ZCODE_AGENT_SERVER_ARGS_JSON = JSON.stringify(["-e", "process.exit(0)"]);

    const command = resolveDefaultZCodeAgentCommand({
      workspacePath: "/repo/workspace",
      workspaceKey: "/repo/workspace",
    });

    expect(command?.args?.[0]).toBe("--max-old-space-size=3072");
    expect(command?.args?.slice(1)).toEqual(["-e", "process.exit(0)"]);
    expect(command?.heapBudget).toMatchObject({
      limitMb: 3072,
      source: "default",
      channel: "argv",
    });
  });

  it("环境变量设定的上限会进入实际启动参数", () => {
    clearAgentCommandEnv();
    process.env[AGENT_HEAP_LIMIT_ENV] = "2048";
    process.env.ZCODE_AGENT_SERVER_COMMAND = process.execPath;
    process.env.ZCODE_AGENT_SERVER_ARGS_JSON = JSON.stringify(["-e", "process.exit(0)"]);

    const command = resolveDefaultZCodeAgentCommand({
      workspacePath: "/repo/workspace",
      workspaceKey: "/repo/workspace",
    });

    expect(command?.args?.[0]).toBe("--max-old-space-size=2048");
    expect(command?.heapBudget).toMatchObject({ limitMb: 2048, source: "env" });
  });

  it("调用方自己写死旗标时不做二次注入", () => {
    clearAgentCommandEnv();
    process.env.ZCODE_AGENT_SERVER_COMMAND = process.execPath;
    process.env.ZCODE_AGENT_SERVER_ARGS_JSON = JSON.stringify([
      "--max-old-space-size=4096",
      "-e",
      "process.exit(0)",
    ]);

    const command = resolveDefaultZCodeAgentCommand({
      workspacePath: "/repo/workspace",
      workspaceKey: "/repo/workspace",
    });

    expect(command?.args).toEqual(["--max-old-space-size=4096", "-e", "process.exit(0)"]);
    expect(command?.heapBudget).toMatchObject({ channel: "preserved" });
  });

  it("原生 SEA 二进制只走 NODE_OPTIONS，绝不把旗标当 CLI 参数", () => {
    clearAgentCommandEnv();
    delete process.env[AGENT_HEAP_LIMIT_ENV];
    process.env.ZCODE_AGENT_SERVER_COMMAND = "zcode-agent";
    process.env.ZCODE_AGENT_SERVER_ARGS_JSON = JSON.stringify(["app-server", "--stdio"]);

    const command = resolveDefaultZCodeAgentCommand({
      workspacePath: "/repo/workspace",
      workspaceKey: "/repo/workspace",
    });

    expect(command?.args).toEqual(["app-server", "--stdio"]);
    expect(command?.env?.NODE_OPTIONS).toBe("--max-old-space-size=3072");
    expect(command?.heapBudget).toMatchObject({ channel: "node-options" });
  });

  it("原生二进制且运维已设 NODE_OPTIONS 上限时保持原值", () => {
    clearAgentCommandEnv();
    process.env.ZCODE_AGENT_SERVER_COMMAND = "zcode-agent";
    process.env.ZCODE_AGENT_SERVER_ARGS_JSON = JSON.stringify(["app-server", "--stdio"]);
    process.env.NODE_OPTIONS = "--max-old-space-size=8192";

    const command = resolveDefaultZCodeAgentCommand({
      workspacePath: "/repo/workspace",
      workspaceKey: "/repo/workspace",
    });

    expect(command?.env?.NODE_OPTIONS).toBe("--max-old-space-size=8192");
    expect(command?.heapBudget).toMatchObject({ channel: "preserved" });
  });
});
