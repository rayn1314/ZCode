import { describe, expect, it } from "vitest";
import { assertRemoteBundleIdentity } from "../src/packaging/bundleIdentity.js";

// 2026-11-26 事故回归：4.0.0 release 的 server bundle 构建时 env 干净，
// define 被烤成空串，无身份 bundle 进部署链后数据根漂进 serverRoot 空目录。
// 以下形态全部取自真实产物（mock-cdn/releases/4.0.0 归档与 3.14.3 带身份归档）。

/** esbuild 未压缩 define（server-cli.js / server-core.js 的 ESM 产物形态）。 */
const UNCOMPRESSED_WITH_IDENTITY = 'var ZCODE_DATA_ROOT_SUFFIX = true ? "-rayn".trim() : "";';
const UNCOMPRESSED_OFFICIAL = 'var ZCODE_DATA_ROOT_SUFFIX = true ? "".trim() : "";';
/** esbuild 压缩 define（agent bundle zcode.cjs 的产物形态）。 */
const COMPRESSED_OFFICIAL = 'var J_e="".trim()';
const COMPRESSED_WITH_IDENTITY = 'var J_e="-rayn".trim()';
/** 压缩后还会出现 env 名到 getter 的映射表。 */
const COMPRESSED_MAPPING = "ZCODE_DATA_ROOT_SUFFIX:()=>J_e";

describe("remote bundle identity assertion", () => {
  it("接受自建身份产物（未压缩与压缩两种 define 形态）", () => {
    for (const source of [UNCOMPRESSED_WITH_IDENTITY, COMPRESSED_WITH_IDENTITY]) {
      expect(() =>
        assertRemoteBundleIdentity([{ name: "bundle.js", source }], "-rayn"),
      ).not.toThrow();
    }
  });

  it("接受官方形态产物", () => {
    for (const source of [UNCOMPRESSED_OFFICIAL, COMPRESSED_OFFICIAL, COMPRESSED_MAPPING]) {
      expect(() => assertRemoteBundleIdentity([{ name: "bundle.js", source }], "")).not.toThrow();
    }
  });

  it("拒绝漏注入 define 的产物（标识符原样残留，运行时会崩）", () => {
    const source = "var dir = join(base, `.zcode${__ZCODE_DATA_ROOT_SUFFIX__}`);";
    expect(() =>
      assertRemoteBundleIdentity([{ name: "runtime/server-core.js", source }], "-rayn"),
    ).toThrow(/漏注入 __ZCODE_DATA_ROOT_SUFFIX__ define/);
  });

  it("自建构建期望 -rayn 而产物是官方空后缀时报错并指明事故形态", () => {
    expect(() =>
      assertRemoteBundleIdentity(
        [{ name: "runtime/server-core.js", source: UNCOMPRESSED_OFFICIAL }],
        "-rayn",
      ),
    ).toThrow(/2026-11-26 事故形态/);
  });

  it("官方构建期望空后缀而产物夹带非空身份时报错（身份来源混用）", () => {
    expect(() =>
      assertRemoteBundleIdentity(
        [{ name: "runtime/zcode.cjs", source: UNCOMPRESSED_WITH_IDENTITY }],
        "",
      ),
    ).toThrow(/夹带了非空身份 define/);
  });

  it("逐 bundle 报错带归档内文件名，定位到具体产物", () => {
    expect(() =>
      assertRemoteBundleIdentity(
        [
          { name: "runtime/server-cli.js", source: UNCOMPRESSED_WITH_IDENTITY },
          { name: "runtime/zcode.cjs", source: UNCOMPRESSED_OFFICIAL },
        ],
        "-rayn",
      ),
    ).toThrow(/runtime\/zcode\.cjs/);
  });
});
