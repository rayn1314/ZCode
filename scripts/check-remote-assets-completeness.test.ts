import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkRemoteAssetsCompleteness } from "./check-remote-assets-completeness.mjs";

const version = "9.9.9-test";
const descriptorFileName = "source-server-release.json";

function sha256Hex(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

async function stageMockCdn(options: { omitArchiveTarget?: string; tamperTarget?: string } = {}) {
  const mockCdnDir = await mkdtemp(join(tmpdir(), "remote-assets-completeness-"));
  const releaseDir = join(mockCdnDir, "releases", version);
  await mkdir(releaseDir, { recursive: true });
  const archives = [];
  for (const target of ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"]) {
    const fileName = `zcode-server-${target}.tar.gz`;
    const content = `archive-${target}`;
    if (options.omitArchiveTarget !== target) {
      // tamper 场景把磁盘内容改成与 descriptor 记录不同的字节，模拟 staging 半途被替换。
      await writeFile(
        join(releaseDir, fileName),
        options.tamperTarget === target ? "tampered" : content,
      );
    }
    archives.push({
      target,
      version,
      fileName,
      sha256: sha256Hex(content),
      sizeBytes: content.length,
      urls: [fileName],
    });
  }
  await writeFile(
    join(releaseDir, descriptorFileName),
    JSON.stringify({ schemaVersion: 1, version, archives }, null, 2),
  );
  return { mockCdnDir, releaseDir };
}

describe("checkRemoteAssetsCompleteness", () => {
  const stagedDirs: string[] = [];
  afterEach(async () => {
    await Promise.all(stagedDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("四个架构归档齐全且哈希与 descriptor 一致时通过", async () => {
    const { mockCdnDir } = await stageMockCdn();
    stagedDirs.push(mockCdnDir);

    await expect(checkRemoteAssetsCompleteness({ mockCdnDir, version })).resolves.toEqual([]);
  });

  it("缺少某个架构归档时失败并指出缺哪个", async () => {
    const { mockCdnDir } = await stageMockCdn({ omitArchiveTarget: "linux-arm64" });
    stagedDirs.push(mockCdnDir);

    const problems = await checkRemoteAssetsCompleteness({ mockCdnDir, version });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("linux-arm64");
    expect(problems[0]).toContain("zcode-server-linux-arm64.tar.gz");
  });

  it("归档 sha256 与 descriptor 不一致时失败", async () => {
    const { mockCdnDir } = await stageMockCdn({ tamperTarget: "darwin-arm64" });
    stagedDirs.push(mockCdnDir);

    const problems = await checkRemoteAssetsCompleteness({ mockCdnDir, version });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("darwin-arm64");
  });

  it("descriptor 版本与目标版本不一致时失败", async () => {
    const { mockCdnDir, releaseDir } = await stageMockCdn();
    stagedDirs.push(mockCdnDir);
    const descriptorPath = join(releaseDir, descriptorFileName);
    const descriptor = JSON.parse(await readFile(descriptorPath, "utf8")) as { version: string };
    await writeFile(
      descriptorPath,
      JSON.stringify({ ...descriptor, version: "9.9.8-other" }, null, 2),
    );

    const problems = await checkRemoteAssetsCompleteness({ mockCdnDir, version });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("9.9.8-other");
  });
});
