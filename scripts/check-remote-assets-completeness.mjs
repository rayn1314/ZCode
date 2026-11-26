#!/usr/bin/env node
// 自建 / 离线链路打包收尾自检。
//
// 启动器把 ZCODE_REMOTE_ASSET_LOCAL_DIR 指向 packages/desktop/mock-cdn，远端部署
// 只消费本机资产。缺当前版本的任一架构归档、或归档与 descriptor 记录的 sha256 不一致
// 时，连接会静默回落官方 CDN：官方包没有 fork 私有方法（如 replaceSubagentState），
// 首同步以 target-call-failed 失败，且回落过程无任何提示。安装包产出前必须硬失败
// 并指明缺项，不能把问题留到云机上才发现。
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const defaultMockCdnDir = join(repoRoot, "packages", "desktop", "mock-cdn");
const descriptorFileName = "source-server-release.json";
// 与 packages/shared/src/source-server/release.ts 的 SOURCE_SERVER_RELEASE_TARGETS 对齐；
// 构建期脚本不 import 工作区 TS 包，改发布目标时两处同步（staging 侧同清单见
// packages/zcode-server-cli/src/packaging/remoteAssetRelease.ts）。
const releaseTargets = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"];

async function sha256File(path) {
  const hash = createHash("sha256");
  // 流式计算：单归档约 90MB，不整块读进内存。
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * 校验本地远端资产根对指定版本备齐全部架构归档，且哈希与 descriptor 一致。
 * 返回问题清单（空数组表示通过）；由调用方决定以非零码失败并输出。
 */
export async function checkRemoteAssetsCompleteness({ mockCdnDir = defaultMockCdnDir, version }) {
  const releaseDir = join(mockCdnDir, "releases", version);
  const descriptorPath = join(releaseDir, descriptorFileName);
  let descriptor;
  try {
    descriptor = JSON.parse(await readFile(descriptorPath, "utf8"));
  } catch (error) {
    // descriptor 缺失或损坏时无法核对任何归档，直接按根因报告。
    const reason = error.code === "ENOENT" ? "文件不存在" : error.message;
    return [`${version} 的 release descriptor 不可用（${reason}）：${descriptorPath}`];
  }
  const problems = [];
  if (descriptor.version !== version) {
    problems.push(
      `descriptor 版本不匹配：期望 ${version}，实际 ${String(descriptor.version)}（${descriptorPath}）`,
    );
  }
  const archives = new Map(
    (Array.isArray(descriptor.archives) ? descriptor.archives : []).map((archive) => [
      archive?.target,
      archive,
    ]),
  );
  for (const target of releaseTargets) {
    const archive = archives.get(target);
    if (!archive) {
      problems.push(`descriptor 缺少 ${target} 归档条目：${descriptorPath}`);
      continue;
    }
    if (typeof archive.fileName !== "string" || typeof archive.sha256 !== "string") {
      problems.push(`descriptor 的 ${target} 条目缺少 fileName / sha256：${descriptorPath}`);
      continue;
    }
    const archivePath = join(releaseDir, archive.fileName);
    let sha256;
    try {
      sha256 = await sha256File(archivePath);
    } catch (error) {
      if (error.code === "ENOENT") {
        problems.push(`缺少 ${target} 归档：${archivePath}`);
        continue;
      }
      throw error;
    }
    if (sha256 !== archive.sha256) {
      problems.push(
        `${target} 归档 sha256 与 descriptor 不一致：${archivePath}\n` +
          `    descriptor: ${archive.sha256}\n    actual:     ${sha256}`,
      );
    }
  }
  return problems;
}

async function main() {
  const { version } = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8"));
  const problems = await checkRemoteAssetsCompleteness({ version });
  if (problems.length > 0) {
    console.error(`[remote-assets] ${version} 的本地远端资产不完整，自建包会静默回落官方 CDN：`);
    for (const problem of problems) console.error(`[remote-assets]   - ${problem}`);
    console.error(
      `[remote-assets] 运行 pnpm prepare:remote-assets 重新生成 ${defaultMockCdnDir} 资产。`,
    );
    process.exitCode = 1;
    return;
  }
  console.log(`[remote-assets] ${version} 四个架构归档齐全，且与 descriptor 哈希一致。`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
