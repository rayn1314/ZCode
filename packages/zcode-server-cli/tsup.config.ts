import { readFileSync } from "node:fs";
import { defineConfig } from "tsup";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const rootPackageJson = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../../package.json"), "utf8"),
) as { version: string; zcodeCompatibility?: { minCompatibleVersion?: string } };
const minCompatibleVersion =
  rootPackageJson.zcodeCompatibility?.minCompatibleVersion ?? rootPackageJson.version;

// tsup 配置自身会被打包，构建工具需保留原始文件位置，不能被内联后重定位。
const { loadBuiltinProviderConfig } = await import(
  pathToFileURL(resolve(import.meta.dirname, "../../scripts/builtin-provider-config.mjs")).href
);
const { resolveBuildProductIdentity } = await import(
  pathToFileURL(resolve(import.meta.dirname, "../../scripts/product-identity.mjs")).href
);
// 代码内容标识：与桌面 / 本地 server / 远端 bundle 共用同一份解析，见 scripts/build-commit-id.mjs。
const { resolveBuildCommitId } = await import(
  pathToFileURL(resolve(import.meta.dirname, "../../scripts/build-commit-id.mjs")).href
);

const { content: zcodeBuiltinProviderConfigJson } = await loadBuiltinProviderConfig();

export const SERVER_CLI_DEFINES = {
  __ZCODE_VERSION__: JSON.stringify(rootPackageJson.version),
  __ZCODE_MIN_COMPATIBLE_VERSION__: JSON.stringify(minCompatibleVersion),
  __ZCODE_BUILTIN_PROVIDER_CONFIG_JSON__: JSON.stringify(zcodeBuiltinProviderConfigJson),
  // 本包内联 @zcode/services 与 @zcode/shared 的源码，而 runtime/paths.ts 的默认 server root
  // 与 baseDir 推断都按编译期后缀派生：缺这个 define，产物里后缀恒为空串，自建身份安装/管理
  // 本地 server 会落进官方根 `{home}/.zcode/server`，与远端部署（build-remote.ts 有注入）分叉。
  // server-core entry 正是远端归档里实际运行的 server bundle，身份同样从这里烤入；
  // 归档前还有 bundleIdentity.ts 按构建期身份硬校验，漏 define 到不了部署链。
  __ZCODE_DATA_ROOT_SUFFIX__: JSON.stringify(resolveBuildProductIdentity().dataRootSuffix),
  // 兼容清单的 buildId 来源：缺它时 shared 的 ZCODE_BUILD_ID 恒为空串，
  // 云机与客户端的「同号不同内容」会被误判成兼容。
  __ZCODE_COMMIT__: JSON.stringify(resolveBuildCommitId()),
};

export default defineConfig({
  entry: {
    "server-cli": "src/main.ts",
    "server-core": "src/server-core/entry.ts",
  },
  outDir: "dist",
  format: ["esm"],
  platform: "node",
  // node:sqlite 只有带前缀的内置入口；tsup 去掉 node: 会错误加载第三方 sqlite 包。
  removeNodeProtocol: false,
  target: "node22",
  sourcemap: true,
  splitting: false,
  banner: {
    js: 'import { fileURLToPath as __zcodeFileURLToPath } from "node:url"; import { dirname as __zcodeDirname } from "node:path"; const __filename = __zcodeFileURLToPath(import.meta.url); const __dirname = __zcodeDirname(__filename);',
  },
  noExternal: ["@zcode/shared", "@zcode/rpc", "@zcode/services"],
  define: SERVER_CLI_DEFINES,
  external: [
    "node-pty",
    "@napi-rs/keyring",
    "ssh2",
    "yaml",
    // Bug 原因：services 的日志归档仍间接使用 yazl；内嵌到 ESM 后 require("fs") 会在启动时崩溃。
    // 保留外置依赖，由 staging 收集生产依赖闭包，再交给 Node 按 CJS 加载。
    "yazl",
    // Bug 原因：飞书 SDK 内联进 ESM 后，其 CJS 依赖（qs → object-inspect 等）require Node 内置模块，
    // 首次长连接即抛 Dynamic require；esbuild 懒初始化只执行一次，之后重试拿到半初始化模块，
    // 远端机器人显示 "Lark.EventDispatcher is not a constructor"。与 Desktop Host 一样保持外置，
    // 由 Node 加载 CJS 实现，staging 按产物裸导入从 workspace 收集同源 SDK。
    "@larksuiteoapi/node-sdk",
    "node-forge",
    "undici",
    "axios",
    "form-data",
    "combined-stream",
    "proxy-from-env",
    "follow-redirects",
    "@lydell/node-pty-darwin-arm64",
    "@lydell/node-pty-darwin-x64",
    "@lydell/node-pty-linux-arm64",
    "@lydell/node-pty-linux-x64",
  ],
});
