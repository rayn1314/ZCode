import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

// ZCODE_DATA_ROOT_SUFFIX 是编译期常量，官方测试构建为空串。这里把两条身份路径来源
// （@zcode/shared 的常量与 identity-paths-node 的派生函数）一并 mock 成自建 fork 的
// "-rayn"：两者必须同值，否则 prepare 推导与 core 推导在本文件内会各用各的后缀，契约失去意义。
const FORK_SUFFIX = "-rayn";
vi.mock("@zcode/shared", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@zcode/shared")>()),
  ZCODE_DATA_ROOT_SUFFIX: FORK_SUFFIX,
}));
vi.mock("@zcode/shared/identity-paths-node", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@zcode/shared/identity-paths-node")>()),
  getIdentityDataRootForBaseDir: (baseDir: string) => join(baseDir, `.zcode${FORK_SUFFIX}`),
}));

// core 按 ZCODE_DATA_BASE_DIR 推导 getAppConfigDir（services paths 在模块加载时冻结 env），
// 因此先设 env 再动态导入，与 packages/services/test/dataRootIsolation.test.ts 同一模式。
// 布局根用真实临时目录：resolveServerLayout 内部会 resolve，POSIX 风格的 "/root" 在 Windows
// 上会被解析到当前盘符，硬编码绝对路径的断言不可移植。
const layoutBase = await mkdtemp(join(tmpdir(), "zcode-fork-cred-"));
process.env.ZCODE_DATA_BASE_DIR = layoutBase;
const { getAppConfigDir } = await import("@zcode/services/node");
const { resolveCredentialsFilePathForDataBaseDir, resolveServerLayout } = await import(
  "../src/runtime/paths.js"
);

describe("credential path identity suffix", () => {
  it("prepare/rollback credential path matches the core getAppConfigDir derivation under the fork layout", () => {
    // 远端布局：后缀在 server 段（{base}/.zcode/server-rayn），base dir 推回 {base}。
    const layout = resolveServerLayout(join(layoutBase, ".zcode", "server-rayn"));
    expect(layout.dataBaseDir).toBe(layoutBase);

    const prepared = resolveCredentialsFilePathForDataBaseDir(layout.dataBaseDir);
    // 与 core 唯一读取路径逐字节一致，且落在身份根（.zcode-rayn）而非官方根（.zcode）：
    // 否则 prepare 在官方根创建 credential-secret，core 在身份根读取缺失即启动失败。
    expect(prepared).toBe(join(getAppConfigDir(), "credentials.json"));
    expect(prepared).toBe(join(layoutBase, ".zcode-rayn", "v2", "credentials.json"));
  });
});
