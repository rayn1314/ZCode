import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { runServerCli } from "../src/cli.js";
import { DataRootLock } from "../src/runtime/lock.js";
import {
  ensureServerInstallOwnership,
  rewriteServerInstallOwnership,
  validateServerInstallOwnership,
} from "../src/runtime/installationOwnership.js";
import { resolveServerLayout } from "../src/runtime/paths.js";

async function createServerRoot(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "zcode-reidentity-"));
}

async function readInstallJson(serverRoot: string) {
  const layout = resolveServerLayout(serverRoot);
  return JSON.parse(await readFile(layout.installFile, "utf8")) as {
    product: string;
    schemaVersion: number;
    canonicalServerRoot: string;
    installationId: string;
    installedAt: number;
  };
}

describe("zcode server reidentity", () => {
  it("rewrites installationId when the daemon is stopped and keeps canonicalServerRoot and schema", async () => {
    const serverRoot = await createServerRoot();
    const layout = resolveServerLayout(serverRoot);
    const original = await ensureServerInstallOwnership(layout);
    const stdout: string[] = [];
    const exit = await runServerCli(["reidentity", "--server-root", serverRoot, "--json"], {
      stdout: { write: (value) => (stdout.push(value), undefined) },
    });
    expect(exit).toBe(0);
    const payload = JSON.parse(stdout[0]!) as { ok: boolean; installationId: string };
    expect(payload.ok).toBe(true);
    expect(payload.installationId).not.toBe(original.installationId);
    const rewritten = await validateServerInstallOwnership(layout);
    // 身份重置只换 installationId；canonical root 与 schema 契约必须保持，否则别名路径会分裂身份。
    expect(rewritten.installationId).toBe(payload.installationId);
    expect(rewritten.canonicalServerRoot).toBe(original.canonicalServerRoot);
    expect(rewritten.schemaVersion).toBe(original.schemaVersion);
    expect(rewritten.product).toBe(original.product);
    expect(rewritten.installedAt).toBeGreaterThanOrEqual(original.installedAt);
    await expect(readInstallJson(serverRoot)).resolves.toMatchObject({
      installationId: payload.installationId,
    });
  });

  it("accepts the `zcode server reidentity` two-word form", async () => {
    const serverRoot = await createServerRoot();
    await ensureServerInstallOwnership(resolveServerLayout(serverRoot));
    const stdout: string[] = [];
    const exit = await runServerCli(
      ["server", "reidentity", "--server-root", serverRoot, "--json"],
      { stdout: { write: (value) => (stdout.push(value), undefined) } },
    );
    expect(exit).toBe(0);
    expect(JSON.parse(stdout[0]!)).toMatchObject({ ok: true });
  });

  it("refuses to run while the daemon holds the data-root lock and leaves install.json untouched", async () => {
    const serverRoot = await createServerRoot();
    const layout = resolveServerLayout(serverRoot);
    const original = await ensureServerInstallOwnership(layout);
    const lock = new DataRootLock(layout.lockFile);
    await lock.acquire();
    try {
      const stdout: string[] = [];
      const exit = await runServerCli(["reidentity", "--server-root", serverRoot, "--json"], {
        stdout: { write: (value) => (stdout.push(value), undefined) },
      });
      expect(exit).toBe(1);
      // json 模式错误走 stdout；错误信息必须指引先 stop。install.json 保持原值（运行中的 daemon 仍持有身份）。
      const payload = JSON.parse(stdout[0]!) as { ok: boolean; error: string };
      expect(payload.ok).toBe(false);
      expect(payload.error).toContain("zcode server stop");
      await expect(readInstallJson(serverRoot)).resolves.toMatchObject({
        installationId: original.installationId,
      });
    } finally {
      await lock.release();
    }
  });

  it("keeps install.json intact when the atomic rewrite fails", async () => {
    const serverRoot = await createServerRoot();
    const layout = resolveServerLayout(serverRoot);
    const original = await ensureServerInstallOwnership(layout);
    // run 目录被替换成普通文件：临时文件创建必然失败，install.json 必须保持完整原值。
    await rm(layout.runDir, { recursive: true, force: true });
    await writeFile(layout.runDir, "not a directory");
    await expect(
      rewriteServerInstallOwnership(layout, {
        installationId: "00000000-0000-4000-8000-000000000000",
        installedAt: 42,
      }),
    ).rejects.toThrow();
    const unchanged = await readInstallJson(serverRoot);
    expect(unchanged).toMatchObject({ installationId: original.installationId });
    await expect(
      validateServerInstallOwnership(resolveServerLayout(serverRoot)),
    ).resolves.toMatchObject({ installationId: original.installationId });
  });
});
