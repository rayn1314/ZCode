import { readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "./runCommand.js";
import {
  SOURCE_SERVER_REMOTE_RELEASE_TARGETS,
  beginSourceServerRemoteReleaseGeneration,
  collectSourceServerRemoteReleaseArchives,
  publishSourceServerRemoteRelease,
} from "./remoteAssetRelease.js";

async function main(): Promise<void> {
  const linuxOnly = process.argv.slice(2).includes("--linux");
  // E2E onPrepare 已在本轮构建 agent bundle 时传入：所有 target 复用它，不再构建第二轮。
  const callerBuiltAgent = process.argv.slice(2).includes("--skip-agent-build");
  const targets = linuxOnly
    ? SOURCE_SERVER_REMOTE_RELEASE_TARGETS.filter((target: string) => target.startsWith("linux-"))
    : SOURCE_SERVER_REMOTE_RELEASE_TARGETS;
  const env = { ...process.env };
  if (linuxOnly) {
    // Linux 开发入口与 dev:desktop 共用 production 默认值，避免远端模型配置退回 test。
    // 原全平台入口继续沿用通用构建器的环境选择规则。
    const zcodeEnv = env.ZCODE_ENV?.trim().toLowerCase() || "production";
    if (zcodeEnv !== "test" && zcodeEnv !== "production") {
      throw new Error(`Invalid ZCODE_ENV for prepare:remote-assets:linux: ${zcodeEnv}`);
    }
    env.ZCODE_ENV = zcodeEnv;
  }
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const repoRoot = resolve(packageRoot, "../..");
  const { version } = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8")) as {
    version: string;
  };
  const versionReleaseDir = join(repoRoot, "packages/desktop/mock-cdn/releases", version);
  // staging 期间不触碰已发布的资产目录：本轮产物先写进 staging 目录，
  // 全部就绪后一次性原子切换。中途失败时已发布资产（含旧 descriptor）原封不动，
  // 远端连接不会因一次失败的构建而失效。
  const stagingDir = await beginSourceServerRemoteReleaseGeneration({ versionReleaseDir });
  try {
    await runCommand("pnpm", ["--filter", "@zcode/server-cli", "build"], {
      cwd: repoRoot,
      env,
      stdin: "inherit",
    });
    for (const [index, target] of targets.entries()) {
      await runCommand(
        "pnpm",
        [
          "--filter",
          "@zcode/server-cli",
          "exec",
          "tsx",
          "src/packaging/stageCli.ts",
          "--target",
          target,
          // 发布链只消费整包 tar.gz 与 descriptor：独立组件归档会把同一批内容再复制 + 压缩一遍
          // （每架构约 200MB）且无消费者，所有 target 统一跳过（组件哈希仍写入归档内 manifest）。
          "--skip-component-archives",
          // 归档成功后立即删除解包目录：四架构不再残留约 1.6GB 临时目录，峰值只保留单架构。
          "--cleanup-release-dir",
          ...(index === 0 && !callerBuiltAgent ? [] : ["--skip-agent-build"]),
        ],
        { cwd: repoRoot, env, stdin: "inherit" },
      );
    }
    const collected = await collectSourceServerRemoteReleaseArchives({
      distReleaseDir: join(packageRoot, "dist-release"),
      versionReleaseDir,
      version,
      targets,
      stagingDir,
    });
    await publishSourceServerRemoteRelease({ versionReleaseDir, stagingDir });
    for (const path of collected) console.log(`[source-server-release] ${path}`);
  } catch (error) {
    // 只清 staging 目录；已发布资产不动，保证失败不降低远端可用性。
    await rm(stagingDir, { force: true, recursive: true }).catch(() => undefined);
    throw error;
  }
}

await main();
