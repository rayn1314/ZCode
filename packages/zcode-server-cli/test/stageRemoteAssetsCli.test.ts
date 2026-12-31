import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawn, begin, collect, publish } = vi.hoisted(() => ({
  spawn: vi.fn(),
  begin: vi.fn(),
  collect: vi.fn(),
  publish: vi.fn(),
}));
vi.mock("node:child_process", () => ({ spawn }));

const releaseModulePath = fileURLToPath(
  new URL("../src/packaging/remoteAssetRelease.ts", import.meta.url),
);
const cliModulePath = fileURLToPath(
  new URL("../src/packaging/stageRemoteAssetsCli.ts", import.meta.url),
);
const allTargets = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"];
const stagingDir = "/tmp/mock-cdn/releases/.staging-4.2.0";

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  begin.mockResolvedValue(stagingDir);
  collect.mockResolvedValue([]);
  publish.mockResolvedValue(undefined);
  spawn.mockImplementation(() => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("exit", 0));
    return child;
  });
  vi.doMock(releaseModulePath, () => ({
    SOURCE_SERVER_REMOTE_RELEASE_TARGETS: allTargets,
    beginSourceServerRemoteReleaseGeneration: begin,
    collectSourceServerRemoteReleaseArchives: collect,
    publishSourceServerRemoteRelease: publish,
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.doUnmock(releaseModulePath);
});

async function runCli(args: string[]) {
  vi.spyOn(process, "argv", "get").mockReturnValue([process.execPath, cliModulePath, ...args]);
  await import(cliModulePath);
}

// runCommand 在 Windows 上走 shell：Node 24 对 `shell: true` + args 数组会报 DEP0190，
// 因此它把命令行拼成一个字符串再 spawn（options 落到第 2 个参数）。其他平台仍是
// spawn(command, args, options)。断言按同一口径取值，避免测试只对一种平台成立。
function spawnArgs(call: unknown[], platform = process.platform): string[] {
  const [command, argsOrOptions] = call as [string, string[]];
  // Windows 上首段是命令名本身，与数组口径对齐时要去掉。
  return platform === "win32" ? command.split(" ").slice(1) : argsOrOptions;
}

function spawnOptions(
  call: unknown[],
  platform = process.platform,
): { env?: NodeJS.ProcessEnv; shell?: boolean } {
  const [, argsOrOptions, options] = call as [unknown, unknown, Record<string, unknown>];
  return (platform === "win32" ? argsOrOptions : options) as {
    env?: NodeJS.ProcessEnv;
    shell?: boolean;
  };
}

describe("remote asset staging CLI", () => {
  it("wires the root Linux command to the existing staging entry", async () => {
    const rootPackage = JSON.parse(
      await readFile(new URL("../../../package.json", import.meta.url), "utf8"),
    );
    expect(rootPackage.scripts["prepare:remote-assets:linux"]).toBe(
      "pnpm --filter @zcode/server-cli stage:remote-assets --linux",
    );
  });

  it.each([
    [undefined, "production"],
    ["   ", "production"],
    [" TEST ", "test"],
    ["production", "production"],
  ])("stages only Linux targets with ZCODE_ENV=%s", async (input, expected) => {
    vi.stubEnv("ZCODE_ENV", input);
    await runCli(["--linux"]);
    expect(spawn.mock.calls.map((call) => spawnArgs(call))).toEqual([
      ["--filter", "@zcode/server-cli", "build"],
      [
        "--filter",
        "@zcode/server-cli",
        "exec",
        "tsx",
        "src/packaging/stageCli.ts",
        "--target",
        "linux-x64",
        "--skip-component-archives",
        "--cleanup-release-dir",
      ],
      [
        "--filter",
        "@zcode/server-cli",
        "exec",
        "tsx",
        "src/packaging/stageCli.ts",
        "--target",
        "linux-arm64",
        "--skip-component-archives",
        "--cleanup-release-dir",
        "--skip-agent-build",
      ],
    ]);
    for (const call of spawn.mock.calls) {
      expect(spawnOptions(call).env?.ZCODE_ENV).toBe(expected);
    }
    expect(collect).toHaveBeenCalledWith(
      expect.objectContaining({ targets: ["linux-x64", "linux-arm64"] }),
    );
    expect(begin.mock.invocationCallOrder[0]).toBeLessThan(spawn.mock.invocationCallOrder[0]!);
    expect(collect.mock.invocationCallOrder[0]).toBeGreaterThan(
      spawn.mock.invocationCallOrder.at(-1)!,
    );
  });

  it("preserves all four targets and environment for the default entry", async () => {
    vi.stubEnv("ZCODE_ENV", undefined);
    await runCli([]);
    expect(spawn).toHaveBeenCalledTimes(5);
    expect(spawn.mock.calls.slice(1).map((call) => spawnArgs(call)[6])).toEqual(allTargets);
    // 发布链不消费独立组件归档，所有 target 统一跳过，并在归档后清理解包目录。
    for (const call of spawn.mock.calls.slice(1)) {
      const args = spawnArgs(call);
      expect(args).toContain("--skip-component-archives");
      expect(args).toContain("--cleanup-release-dir");
    }
    expect(spawnOptions(spawn.mock.calls[0]!).env?.ZCODE_ENV).toBeUndefined();
    expect(collect).toHaveBeenCalledWith(expect.objectContaining({ targets: allTargets }));
  });

  // E2E onPrepare 已在本轮构建 agent bundle；调用方声明后，第一个 target 也复用，不再构建第二轮。
  it("skips the agent build for every target when the caller already built it", async () => {
    vi.stubEnv("ZCODE_ENV", "test");
    await runCli(["--linux", "--skip-agent-build"]);
    // Windows 上 spawn 走 shell：args 已被拼成命令行字符串，取值口径必须用 spawnArgs，
    // 否则 call[1] 是字符串，args.filter 直接抛 TypeError（本用例在 Windows 上恒红）。
    const stageCalls = spawn.mock.calls.slice(1).map((call) => spawnArgs(call));
    expect(stageCalls).toHaveLength(2);
    for (const args of stageCalls) {
      expect(args.filter((arg: string) => arg === "--skip-agent-build")).toHaveLength(1);
    }
  });

  it("rejects invalid Linux environments before invalidating or building", async () => {
    vi.stubEnv("ZCODE_ENV", "invalid");
    await expect(runCli(["--linux"])).rejects.toThrow(/Invalid ZCODE_ENV/);
    expect(begin).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(collect).not.toHaveBeenCalled();
  });

  it.each([
    ["win32", true],
    ["darwin", false],
    ["linux", false],
  ])("spawns pnpm through a shell only on Windows (platform=%s)", async (platform, shell) => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...originalPlatform, value: platform });
    try {
      await runCli(["--linux"]);
    } finally {
      Object.defineProperty(process, "platform", originalPlatform);
    }
    expect(spawn).toHaveBeenCalledTimes(3);
    for (const call of spawn.mock.calls) {
      const options = spawnOptions(call, platform);
      if (platform === "win32") {
        // shell 路径下命令行已拼好，args 不再是独立参数。
        expect((call[0] as string).startsWith("pnpm ")).toBe(true);
        expect(options.shell).toBe(shell);
      } else {
        expect(call[0]).toBe("pnpm");
        // 非 shell 路径不传 shell 字段，Node 视同 false。
        expect(options.shell ?? false).toBe(shell);
      }
    }
  });

  it("does not publish when the second Linux target fails", async () => {
    spawn.mockImplementation((command: string, argsOrOptions: string[]) => {
      const child = new EventEmitter();
      const args = spawnArgs([command, argsOrOptions]);
      queueMicrotask(() => child.emit("exit", args.includes("linux-arm64") ? 1 : 0));
      return child;
    });
    await expect(runCli(["--linux"])).rejects.toThrow(/exited with code 1/);
    expect(begin).toHaveBeenCalledOnce();
    expect(collect).not.toHaveBeenCalled();
    // 关键不变式：中途失败不得发布，已发布资产（含旧 descriptor）必须原封不动。
    expect(publish).not.toHaveBeenCalled();
  });

  it("publishes the staged release only after every target succeeds", async () => {
    await runCli(["--linux"]);
    expect(collect).toHaveBeenCalledWith(
      expect.objectContaining({ targets: ["linux-x64", "linux-arm64"], stagingDir }),
    );
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ stagingDir }));
    // publish 必须晚于 collect：产物没收齐不能切换发布目录。
    expect(publish.mock.invocationCallOrder[0]).toBeGreaterThan(
      collect.mock.invocationCallOrder[0]!,
    );
  });
});
