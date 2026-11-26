import { describe, expect, it } from "vitest";
import {
  createCompatibilityManifest,
  evaluateSourceServerCompatibility,
  type CompatibilityManifest,
} from "../src/source-server/compatibility.js";
import { computeProtocolSurfaceFingerprint } from "../src/source-server/protocol-surface.js";

const manifest = (
  productVersion: string,
  minCompatibleVersion: string,
  buildId?: string,
  protocolSurface?: string,
): CompatibilityManifest => ({
  schemaVersion: 1,
  productVersion,
  minCompatibleVersion,
  ...(buildId ? { buildId } : {}),
  ...(protocolSurface ? { protocolSurface } : {}),
});

// 事故背景（2026-11-24）：客户端含新命令、云机是同日构建的旧产物，两者 productVersion 同为
// 3.18.2。只比 semver 会判兼容，客户端发出的命令被旧 server 拒绝，用户只看到「保存失败」。
// 2026-11-27 修正：硬门禁改为协议面指纹；commit 差异只降级为可连接提示（见下方回归用例）。
describe("远端兼容性：协议面硬门禁", () => {
  it("协议面相同 → 兼容，无更新提示", () => {
    const client = manifest("4.0.0", "4.0.0", "7a8c182b", "surface-a");
    const server = manifest("4.0.0", "4.0.0", "7a8c182b", "surface-a");
    const result = evaluateSourceServerCompatibility(client, server);
    expect(result.contentIdentity).toBe("match");
    expect(result.compatible).toBe(true);
    expect(result.updateAvailable).toBe(false);
    expect(result.upgradeTarget).toBeUndefined();
  });

  it("同版本但协议面不同 → 判不兼容并要求更新 server", () => {
    const client = manifest("4.0.0", "4.0.0", "newcomm1", "surface-new");
    const server = manifest("4.0.0", "4.0.0", "oldcomm1", "surface-old");
    const result = evaluateSourceServerCompatibility(client, server);
    expect(result.contentIdentity).toBe("mismatch");
    expect(result.compatible).toBe(false);
    expect(result.updateAvailable).toBe(true);
    // server 是后部署的一方，semver 相同时必须指向 server。
    expect(result.upgradeTarget).toBe("server");
  });

  it("协议面不同且 server 版本更高 → 要求更新客户端", () => {
    const client = manifest("4.0.0", "4.0.0", "oldcomm1", "surface-old");
    const server = manifest("4.1.0", "4.1.0", "newcomm1", "surface-new");
    const result = evaluateSourceServerCompatibility(client, server);
    expect(result.contentIdentity).toBe("mismatch");
    expect(result.compatible).toBe(false);
    expect(result.upgradeTarget).toBe("controller");
  });

  it("commit 不同但协议面相同 → 仍然兼容，只提示有新构建", () => {
    // 回归用例（2026-11-27 实测）：云机 4.0.0 产物烘的是 19212f0a，客户端已是 7a8c182b，
    // 两者协议面一致。按 commit 硬拦会让每次重新打包都必须先上传服务端归档才能连上。
    const client = manifest("4.0.0", "4.0.0", "7a8c182b", "surface-a");
    const server = manifest("4.0.0", "4.0.0", "19212f0a", "surface-a");
    const result = evaluateSourceServerCompatibility(client, server);
    expect(result.contentIdentity).toBe("match");
    expect(result.staleBuild).toBe(true);
    expect(result.compatible).toBe(true);
    expect(result.updateAvailable).toBe(true);
    expect(result.upgradeTarget).toBe("server");
  });

  it("旧 server 缺协议面 → 退回 semver 判定，不把旧端一律判死", () => {
    const client = manifest("4.0.0", "4.0.0", "7a8c182b", "surface-a");
    const legacyServer = manifest("4.0.0", "4.0.0");
    const result = evaluateSourceServerCompatibility(client, legacyServer);
    expect(result.contentIdentity).toBe("unknown");
    expect(result.compatible).toBe(true);
    expect(result.updateAvailable).toBe(false);
  });

  it("旧 server 缺协议面但 commit 不同 → 兼容可连接，只提示有新构建", () => {
    const client = manifest("4.0.0", "4.0.0", "7a8c182b", "surface-a");
    const staleServer = manifest("4.0.0", "4.0.0", "19212f0a");
    const result = evaluateSourceServerCompatibility(client, staleServer);
    expect(result.contentIdentity).toBe("unknown");
    expect(result.staleBuild).toBe(true);
    expect(result.compatible).toBe(true);
    expect(result.updateAvailable).toBe(true);
    expect(result.upgradeTarget).toBe("server");
  });

  it("旧 server 缺协议面且版本低于下限 → 仍按 semver 要求更新", () => {
    const client = manifest("4.0.0", "4.0.0", "7a8c182b", "surface-a");
    const legacyServer = manifest("3.10.0", "3.10.0");
    const result = evaluateSourceServerCompatibility(client, legacyServer);
    expect(result.contentIdentity).toBe("unknown");
    expect(result.compatible).toBe(false);
    expect(result.upgradeTarget).toBe("server");
  });

  it("缺省字段是可选的增量扩展，旧清单解析不因缺失而失败", () => {
    const bare = createCompatibilityManifest("4.0.0", "4.0.0", "", "");
    expect(bare).toEqual({
      schemaVersion: 1,
      productVersion: "4.0.0",
      minCompatibleVersion: "4.0.0",
    });
  });
});

describe("协议面指纹", () => {
  it("命令增删会改变指纹", () => {
    const before = computeProtocolSurfaceFingerprint(["sendText", "forkAssistant"]);
    const after = computeProtocolSurfaceFingerprint([
      "sendText",
      "forkAssistant",
      "setSubagentModelOverride",
    ]);
    expect(after).not.toBe(before);
  });

  it("输入顺序不影响指纹", () => {
    expect(computeProtocolSurfaceFingerprint(["b", "a"])).toBe(
      computeProtocolSurfaceFingerprint(["a", "b"]),
    );
  });

  it("分隔符不可被命令名本身伪造，命令集合不同就必然不同", () => {
    // 单条含换行的名字不能与两条命令拼出同一个载荷。
    expect(computeProtocolSurfaceFingerprint(["a\nb"])).not.toBe(
      computeProtocolSurfaceFingerprint(["a", "b"]),
    );
  });
});
