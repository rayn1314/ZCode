import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  desktopProductIdentities,
  resolveBuildProductFlavor,
  resolveBuildProductIdentity,
  resolveBuildProductIdentityForFlavor,
  resolveDesktopArtifactSuffix,
  resolveDesktopProductFlavor,
  resolveWindowsAppUserModelId,
  resolveWindowsAppUserModelIdForFlavor,
  resolveDesktopProductIdentity,
} from "../../../scripts/product-identity.mjs";

describe("desktop product identity", () => {
  it("根锁文件的发布版本与构建版本一致", () => {
    // 合并上游发布提交只对齐当前版本，不恢复上游旧版本，也不重算依赖锁。
    const readRootJson = (name: string) =>
      JSON.parse(readFileSync(resolve(import.meta.dirname, "../../..", name), "utf8"));
    const version = readRootJson("package.json").version;
    const lock = readRootJson("package-lock.json");
    expect(lock.version).toBe(version);
    expect(lock.packages[""].version).toBe(version);
  });

  it("ZCODE_ENV=test 使用可与生产版并排安装的 Preview 身份", () => {
    expect(resolveDesktopProductIdentity({ ZCODE_ENV: "test" })).toEqual({
      flavor: "preview",
      appId: "dev.zcode.app.preview",
      productName: "ZCode Preview",
      // 本地新增：身份记录携带数据根后缀（双身份并排安装的数据根隔离，见
      // packages/desktop/spec/product-identity-data-root.md）。
      dataRootSuffix: "",
      linuxExecutableName: "zcode-preview",
      linuxPackageName: "zcode-preview",
      cuaHelperInstallVariant: "preview",
    });
  });

  it("ZCODE_PREVIEW_IDENTITY=1 让生产后端的构建改用 Preview 身份", () => {
    // 身份与后端环境分轴：同一份 Preview 身份既可以连测试后端，也可以连生产后端。
    for (const flag of ["1", " 1 "]) {
      const env = { ZCODE_ENV: "production", ZCODE_PREVIEW_IDENTITY: flag };
      expect(resolveDesktopProductFlavor(env)).toBe("preview");
      expect(resolveDesktopProductIdentity(env)).toBe(desktopProductIdentities.preview);
    }
    for (const flag of ["", "0"]) {
      const env = { ZCODE_ENV: "production", ZCODE_PREVIEW_IDENTITY: flag };
      expect(resolveDesktopProductFlavor(env)).toBe("production");
    }
  });

  it("开关只认 1/0：其它拼写在构建期直接失败，不能在路由层漏匹配却在脚本层开启", () => {
    // CI workflow 规则与 release 门做 == "1" 精确比较；若脚本层再接受 true/yes/on，
    // `ZCODE_PREVIEW_IDENTITY=true` 会落入 @electron/dev 生产验收目录却打出 Preview 身份包。
    for (const flag of ["true", "yes", "on", "false", "no", "off", "2"]) {
      expect(() =>
        resolveDesktopProductFlavor({ ZCODE_ENV: "production", ZCODE_PREVIEW_IDENTITY: flag }),
      ).toThrow(/expected 1 or 0/);
    }
  });

  it("测试后端永远是 Preview 身份，开关无法把它变成正式 ZCode", () => {
    expect(resolveDesktopProductFlavor({ ZCODE_ENV: "test", ZCODE_PREVIEW_IDENTITY: "0" })).toBe(
      "preview",
    );
    expect(resolveDesktopProductFlavor({ ZCODE_ENV: "test", ZCODE_PREVIEW_IDENTITY: "1" })).toBe(
      "preview",
    );
  });

  it("产物后缀只标记后端环境，生产后端的 Preview 包靠 productName 区分", () => {
    expect(resolveDesktopArtifactSuffix({ ZCODE_ENV: "test" })).toBe("_TEST");
    expect(resolveDesktopArtifactSuffix({ ZCODE_ENV: "production" })).toBe("");
    expect(
      resolveDesktopArtifactSuffix({ ZCODE_ENV: "production", ZCODE_PREVIEW_IDENTITY: "1" }),
    ).toBe("");
    expect(resolveDesktopArtifactSuffix({})).toBe("_TEST");
  });

  it("ZCODE_ENV=production 完整保留正式包身份", () => {
    expect(resolveDesktopProductIdentity({ ZCODE_ENV: "production" })).toBe(
      desktopProductIdentities.production,
    );
    expect(desktopProductIdentities.production).toEqual({
      flavor: "production",
      appId: "dev.zcode.app",
      productName: "ZCode",
      // 本地新增：同上，身份记录携带数据根后缀。
      dataRootSuffix: "",
      linuxExecutableName: "zcode",
      linuxPackageName: "zcode",
      cuaHelperInstallVariant: null,
    });
  });

  it("未注入或未知环境时不应误生成正式安装身份", () => {
    expect(resolveDesktopProductIdentity({}).flavor).toBe("preview");
    expect(resolveDesktopProductIdentity({ ZCODE_ENV: "staging" }).flavor).toBe("preview");
  });

  it("打包态 Windows AUMID 必须和 NSIS appId 保持一致", () => {
    expect(resolveWindowsAppUserModelId({ ZCODE_ENV: "production" })).toBe(
      desktopProductIdentities.production.appId,
    );
    expect(resolveWindowsAppUserModelId({ ZCODE_ENV: "test" })).toBe(
      desktopProductIdentities.preview.appId,
    );
    expect(
      resolveWindowsAppUserModelId({ ZCODE_ENV: "production", ZCODE_PREVIEW_IDENTITY: "1" }),
    ).toBe(desktopProductIdentities.preview.appId);
    // 主进程按编译期 flavor 取 AUMID，不依赖安装后机器上的环境变量。
    expect(resolveWindowsAppUserModelIdForFlavor("preview")).toBe(
      desktopProductIdentities.preview.appId,
    );
    expect(resolveWindowsAppUserModelIdForFlavor("production")).toBe(
      desktopProductIdentities.production.appId,
    );
  });

  it("开发态继续使用独立 AUMID，避免污染打包版 Shell 身份", () => {
    expect(resolveWindowsAppUserModelId({}, { isPackaged: false })).toBe("cn.aminer.zcode");
  });

  // 2026-11-26 事故回归：构建入口直接调 resolveDesktopProductIdentity() 时，fork 仓库
  // 裸跑构建（env 干净）会烤出官方空后缀 bundle，远端数据根漂进空目录。构建期身份单点
  // 必须先套 fork 身份默认值，且不得污染纯函数语义与被传入的 env。
  describe("构建期身份单点", () => {
    it("干净 env 走 fork 自建身份，裸跑任何构建都不再漏 -rayn", () => {
      expect(resolveBuildProductIdentity({}).dataRootSuffix).toBe("-rayn");
      expect(resolveBuildProductIdentity({}).appId).toBe("dev.zcode.app.rayn");
      // flavor 同源套默认：ZCODE_PREVIEW_IDENTITY=1 让自建包走 preview flavor，
      // 不参与官方强制更新链（fork-build-env.mjs 的隔离意图）。
      expect(resolveBuildProductIdentity({ ZCODE_ENV: "production" }).flavor).toBe("preview");
      expect(resolveBuildProductFlavor({ ZCODE_ENV: "production" })).toBe("preview");
    });

    it("显式身份覆盖优先，官方风格构建仍可得空后缀", () => {
      // 逃生阀：ZCODE_FORK_IDENTITY=0 不套 fork 默认值。注意直接传官方 appId 得不到
      // 空后缀——上游 resolveDataRootSuffix 对任何身份覆盖都派生后缀（末段 app → `-app`），
      // 禁用默认值才是官方形态的正路。
      expect(
        resolveBuildProductIdentity({
          ZCODE_FORK_IDENTITY: "0",
          ZCODE_ENV: "production",
        }).dataRootSuffix,
      ).toBe("");
      expect(
        resolveBuildProductIdentity({
          ZCODE_PRODUCT_NAME: "ZCode Rayn",
          ZCODE_ENV: "production",
        }).dataRootSuffix,
      ).toBe("-rayn");
    });

    it("不修改调用方传入的 env 对象", () => {
      const env = { ZCODE_ENV: "production" };
      resolveBuildProductIdentity(env);
      expect(env).toEqual({ ZCODE_ENV: "production" });
    });

    it("flavor 版供桌面构建使用：身份套 fork 默认，flavor 由调用方决定", () => {
      // 桌面 flavor 决定更新入口等语义，不能被身份默认值里的 ZCODE_PREVIEW_IDENTITY 污染。
      expect(resolveBuildProductIdentityForFlavor("production", {}).dataRootSuffix).toBe("-rayn");
      expect(resolveBuildProductIdentityForFlavor("preview", {}).dataRootSuffix).toBe("-rayn");
      expect(resolveBuildProductIdentityForFlavor("production", {}).flavor).toBe("production");
    });

    it("纯函数层不受 fork 默认值影响（上游官方语义保持不变）", () => {
      expect(resolveDesktopProductIdentity({ ZCODE_ENV: "production" })).toBe(
        desktopProductIdentities.production,
      );
    });
  });
});
