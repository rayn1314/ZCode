import { access, mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SOURCE_SERVER_RELEASE_DESCRIPTOR_FILE_NAME,
  SOURCE_SERVER_REMOTE_RELEASE_TARGETS,
  beginSourceServerRemoteReleaseGeneration,
  collectSourceServerRemoteReleaseArchives,
  publishSourceServerRemoteRelease,
} from "../src/packaging/remoteAssetRelease.js";

describe("Source Server remote release assets", () => {
  // Bug 根因（2026-12-16 现场）：旧实现在 generation 开始时删除已发布 descriptor，
  // staging 中途失败后 descriptor 永远不会写回，桌面侧直接失去远端连接能力。
  // 新实现：本轮产物写进 staging 目录，全部就绪后原子切换；失败时已发布资产原封不动。
  it("keeps the published descriptor intact while a new generation is staged", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-source-release-generation-"));
    try {
      const versionReleaseDir = join(root, "releases", "3.8.0");
      const descriptorPath = join(versionReleaseDir, SOURCE_SERVER_RELEASE_DESCRIPTOR_FILE_NAME);
      await mkdir(versionReleaseDir, { recursive: true });
      await writeFile(descriptorPath, "published-generation");

      const stagingDir = await beginSourceServerRemoteReleaseGeneration({ versionReleaseDir });

      // staging 目录与正式目录同级，且不是正式目录本身。
      expect(stagingDir).not.toBe(versionReleaseDir);
      expect(dirname(stagingDir)).toBe(dirname(versionReleaseDir));
      // 已发布的 descriptor 必须在 staging 期间保持可用。
      expect(await readFile(descriptorPath, "utf8")).toBe("published-generation");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("publishes the staged generation atomically and drops the previous one", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-source-release-publish-"));
    try {
      const versionReleaseDir = join(root, "releases", "3.8.0");
      await mkdir(versionReleaseDir, { recursive: true });
      await writeFile(
        join(versionReleaseDir, SOURCE_SERVER_RELEASE_DESCRIPTOR_FILE_NAME),
        "old-generation",
      );
      await writeFile(join(versionReleaseDir, "stale-archive.tar.gz"), "old");

      const stagingDir = await beginSourceServerRemoteReleaseGeneration({ versionReleaseDir });
      await writeFile(
        join(stagingDir, SOURCE_SERVER_RELEASE_DESCRIPTOR_FILE_NAME),
        "new-generation",
      );
      await writeFile(join(stagingDir, "new-archive.tar.gz"), "new");

      await publishSourceServerRemoteRelease({ versionReleaseDir, stagingDir });

      expect(
        await readFile(join(versionReleaseDir, SOURCE_SERVER_RELEASE_DESCRIPTOR_FILE_NAME), "utf8"),
      ).toBe("new-generation");
      expect(await readFile(join(versionReleaseDir, "new-archive.tar.gz"), "utf8")).toBe("new");
      // 旧代际整体消失，不与新代际混搭。
      await expect(access(join(versionReleaseDir, "stale-archive.tar.gz"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      // staging 目录已被 rename 消费，不残留。
      await expect(access(stagingDir)).rejects.toMatchObject({ code: "ENOENT" });
      // 切换用的临时目录也不残留。
      const siblings = await readdir(dirname(versionReleaseDir));
      expect(siblings.filter((entry) => entry.includes("previous"))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("cleans staging leftovers left behind by a killed process", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-source-release-leftover-"));
    try {
      const versionReleaseDir = join(root, "releases", "3.8.0");
      // 残留目录名带 pid-uuid 后缀（与并发安全要求一致），前缀相同即属于本版本残留。
      const leftover = join(dirname(versionReleaseDir), ".staging-3.8.0-99999-deadbeef");
      await mkdir(leftover, { recursive: true });
      await writeFile(join(leftover, "partial.tar.gz"), "partial");

      const stagingDir = await beginSourceServerRemoteReleaseGeneration({ versionReleaseDir });

      await expect(access(leftover)).rejects.toMatchObject({ code: "ENOENT" });
      // 本轮自己的 staging 目录必须存活，且名字与残留不同（并发安全）。
      expect(stagingDir).not.toBe(leftover);
      await expect(access(stagingDir)).resolves.toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails closed when any POSIX Source Server archive is missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-source-release-missing-"));
    try {
      const distReleaseDir = join(root, "dist-release");
      await mkdir(distReleaseDir, { recursive: true });
      await writeFile(join(distReleaseDir, "zcode-server-linux-x64.tar.gz"), "linux-x64");
      const versionReleaseDir = join(root, "releases", "3.8.0");
      await mkdir(versionReleaseDir, { recursive: true });
      const descriptorPath = join(versionReleaseDir, SOURCE_SERVER_RELEASE_DESCRIPTOR_FILE_NAME);
      await writeFile(descriptorPath, "published-generation");

      await expect(
        collectSourceServerRemoteReleaseArchives({
          distReleaseDir,
          versionReleaseDir,
          version: "3.8.0",
        }),
      ).rejects.toThrow(/missing Source Server remote release archive.*linux-arm64/i);
      // collect 失败不得动已发布的 descriptor：失败不得降低远端可用性。
      expect(await readFile(descriptorPath, "utf8")).toBe("published-generation");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("copies exactly four POSIX archives into the version release root", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-source-release-complete-"));
    try {
      const distReleaseDir = join(root, "dist-release");
      const versionReleaseDir = join(root, "releases", "3.8.0");
      await mkdir(distReleaseDir, { recursive: true });
      for (const target of SOURCE_SERVER_REMOTE_RELEASE_TARGETS) {
        await writeFile(join(distReleaseDir, `zcode-server-${target}.tar.gz`), target);
      }

      const stagingDir = await beginSourceServerRemoteReleaseGeneration({ versionReleaseDir });
      const collected = await collectSourceServerRemoteReleaseArchives({
        distReleaseDir,
        versionReleaseDir,
        version: "3.8.0",
        stagingDir,
      });

      expect(collected.map((path) => basename(path))).toEqual(
        SOURCE_SERVER_REMOTE_RELEASE_TARGETS.map((target) => `zcode-server-${target}.tar.gz`),
      );
      await expect(
        Promise.all(collected.map(async (path) => await readFile(path, "utf8"))),
      ).resolves.toEqual(SOURCE_SERVER_REMOTE_RELEASE_TARGETS);

      const descriptor = JSON.parse(
        await readFile(join(stagingDir, SOURCE_SERVER_RELEASE_DESCRIPTOR_FILE_NAME), "utf8"),
      ) as {
        schemaVersion: number;
        version: string;
        archives: Array<{
          target: string;
          version: string;
          fileName: string;
          sha256: string;
          sizeBytes: number;
          urls: string[];
        }>;
      };
      expect(descriptor).toMatchObject({ schemaVersion: 1, version: "3.8.0" });
      expect(descriptor.archives).toHaveLength(4);
      expect(descriptor.archives[0]).toEqual({
        target: "linux-x64",
        version: "3.8.0",
        fileName: "zcode-server-linux-x64.tar.gz",
        sha256: "2cc29203eb8483cf10595a15013d5b2e6305a1472b38c933ef0cbaaa27989735",
        sizeBytes: 9,
        urls: ["zcode-server-linux-x64.tar.gz"],
      });

      // descriptor 与归档同在 staging 目录内，随目录一起切换，保证同代同源。
      expect(await readdir(stagingDir)).toEqual(
        expect.arrayContaining([
          SOURCE_SERVER_RELEASE_DESCRIPTOR_FILE_NAME,
          "zcode-server-linux-x64.tar.gz",
          "zcode-server-linux-arm64.tar.gz",
          "zcode-server-darwin-x64.tar.gz",
          "zcode-server-darwin-arm64.tar.gz",
        ]),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("materializes staged archives as hardlinks on the same volume", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-source-release-hardlink-"));
    try {
      const distReleaseDir = join(root, "dist-release");
      const versionReleaseDir = join(root, "releases", "3.8.0");
      await mkdir(distReleaseDir, { recursive: true });
      for (const target of SOURCE_SERVER_REMOTE_RELEASE_TARGETS) {
        await writeFile(join(distReleaseDir, `zcode-server-${target}.tar.gz`), target);
      }
      const stagingDir = await beginSourceServerRemoteReleaseGeneration({ versionReleaseDir });
      const collected = await collectSourceServerRemoteReleaseArchives({
        distReleaseDir,
        versionReleaseDir,
        version: "3.8.0",
        stagingDir,
      });
      const source = join(distReleaseDir, "zcode-server-linux-x64.tar.gz");
      const staged = collected.find((path) => basename(path) === "zcode-server-linux-x64.tar.gz")!;
      // 同卷优先硬链接：staging 与 dist-release 共享 inode，不重复占用磁盘数据块。
      expect((await stat(staged)).ino).toBe((await stat(source)).ino);
      await rm(source);
      expect(await readFile(staged, "utf8")).toBe("linux-x64");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("publishes only the requested Linux archives and removes stale descriptor targets", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-source-release-linux-"));
    try {
      const distReleaseDir = join(root, "dist-release");
      const versionReleaseDir = join(root, "releases", "3.8.0");
      await mkdir(distReleaseDir, { recursive: true });
      for (const target of SOURCE_SERVER_REMOTE_RELEASE_TARGETS) {
        await writeFile(join(distReleaseDir, `zcode-server-${target}.tar.gz`), target);
      }
      await collectSourceServerRemoteReleaseArchives({
        distReleaseDir,
        versionReleaseDir,
        version: "3.8.0",
      });
      const targets = ["linux-x64", "linux-arm64"] as const;
      for (const target of targets) {
        await writeFile(join(distReleaseDir, `zcode-server-${target}.tar.gz`), `new-${target}`);
      }
      // macOS 源包缺失也必须能发布 Linux，且旧发布目录的 macOS 条目不能混入新 descriptor。
      for (const target of ["darwin-x64", "darwin-arm64"]) {
        await rm(join(distReleaseDir, `zcode-server-${target}.tar.gz`));
      }
      const stagingDir = await beginSourceServerRemoteReleaseGeneration({ versionReleaseDir });
      const collected = await collectSourceServerRemoteReleaseArchives({
        distReleaseDir,
        versionReleaseDir,
        version: "3.8.0",
        targets,
        stagingDir,
      });
      expect(collected).toEqual(
        targets.map((target) => join(stagingDir, `zcode-server-${target}.tar.gz`)),
      );
      expect(await Promise.all(collected.map((path) => readFile(path, "utf8")))).toEqual(
        targets.map((target) => `new-${target}`),
      );
      const descriptor = JSON.parse(
        await readFile(join(stagingDir, SOURCE_SERVER_RELEASE_DESCRIPTOR_FILE_NAME), "utf8"),
      );
      expect(descriptor.archives.map((archive: { target: string }) => archive.target)).toEqual(
        targets,
      );
      expect(descriptor.archives[0]).toMatchObject({
        sizeBytes: 13,
        sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      });

      await rm(join(distReleaseDir, "zcode-server-linux-arm64.tar.gz"));
      await expect(
        collectSourceServerRemoteReleaseArchives({
          distReleaseDir,
          versionReleaseDir,
          version: "3.8.0",
          targets,
        }),
      ).rejects.toThrow(/missing.*linux-arm64/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
