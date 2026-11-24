import { describe, expect, it } from "vitest";
import {
  createCompatibilityManifest,
  evaluateSourceServerCompatibility,
} from "../src/source-server/compatibility.js";

// 事故背景（2026-11-24）：客户端含新命令、云机是同日构建的旧产物，两者 productVersion 同为
// 3.18.2。只比 semver 会判兼容，客户端发出的命令被旧 server 拒绝，用户只看到「保存失败」。
describe("远端兼容性：内容身份门禁", () => {
  it("同版本同内容 → 兼容", () => {
    const controller = createCompatibilityManifest("3.18.2", "3.18.2", "abc12345");
    const server = createCompatibilityManifest("3.18.2", "3.18.2", "abc12345");
    const result = evaluateSourceServerCompatibility(controller, server);
    expect(result.contentIdentity).toBe("match");
    expect(result.compatible).toBe(true);
    expect(result.upgradeTarget).toBeUndefined();
  });

  it("同版本不同内容 → 判不兼容并要求更新 server", () => {
    const controller = createCompatibilityManifest("3.18.2", "3.18.2", "newcomm1");
    const server = createCompatibilityManifest("3.18.2", "3.18.2", "oldcomm1");
    const result = evaluateSourceServerCompatibility(controller, server);
    expect(result.contentIdentity).toBe("mismatch");
    expect(result.compatible).toBe(false);
    // server 是后部署的一方，semver 相同时必须指向 server。
    expect(result.upgradeTarget).toBe("server");
  });

  it("内容不同且 server 版本更高 → 要求更新客户端", () => {
    const controller = createCompatibilityManifest("3.18.2", "3.18.2", "oldcomm1");
    const server = createCompatibilityManifest("4.0.0", "4.0.0", "newcomm1");
    const result = evaluateSourceServerCompatibility(controller, server);
    expect(result.contentIdentity).toBe("mismatch");
    expect(result.upgradeTarget).toBe("controller");
  });

  it("旧 server 缺 buildId → 退回 semver 判定，不把旧端一律判死", () => {
    const controller = createCompatibilityManifest("3.18.2", "3.18.2", "abc12345");
    const legacyServer = createCompatibilityManifest("3.18.2", "3.18.2", "");
    const result = evaluateSourceServerCompatibility(controller, legacyServer);
    expect(result.contentIdentity).toBe("unknown");
    expect(result.compatible).toBe(true);
    expect(result.upgradeTarget).toBeUndefined();
  });

  it("旧 server 缺 buildId 且版本低于下限 → 仍按 semver 要求更新", () => {
    const controller = createCompatibilityManifest("4.0.0", "4.0.0", "abc12345");
    const legacyServer = createCompatibilityManifest("3.10.0", "3.10.0", "");
    const result = evaluateSourceServerCompatibility(controller, legacyServer);
    expect(result.contentIdentity).toBe("unknown");
    expect(result.compatible).toBe(false);
    expect(result.upgradeTarget).toBe("server");
  });

  it("buildId 是可选增量字段，旧清单解析不因缺失而失败", () => {
    const manifest = createCompatibilityManifest("3.18.2", "3.18.2", "");
    expect(manifest).toEqual({
      schemaVersion: 1,
      productVersion: "3.18.2",
      minCompatibleVersion: "3.18.2",
    });
    expect("buildId" in manifest).toBe(false);
  });
});
