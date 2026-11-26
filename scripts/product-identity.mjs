// 构建期产品身份的单一来源（fork 自建默认值 + 身份解析）。
//
// 所有会把 `@zcode/*` / `@zcode/services` 源码内联进产物的构建入口都从这里取
// `dataRootSuffix` 并注入 `__ZCODE_DATA_ROOT_SUFFIX__`，产物因此必须按身份分档：
// - 桌面：`packages/desktop/tsup.config.ts`（main/host/preload）与 `vite.config.ts`（renderer）；
// - CLI bundle：`apps/zcode-cli/packages/cli/scripts/build.mjs`；
// - CLI 子包 tui：`apps/zcode-cli/packages/tui/scripts/build.mjs`
//   （它把 `@zcode/*` 依赖全量内联，其中 contracts 的 config 模块在求值期就算数据根）；
// - 本地 server：`packages/server/tsup.config.ts`（entry-http）；
// - 远端 server bundle：`packages/server/build-remote.ts`；
// - server-cli（本地 server 的安装 / supervisor，同时产远端 server-core 入口）：
//   `packages/zcode-server-cli/tsup.config.ts`。
//
// 构建入口一律调 `resolveBuildProductIdentity()`（fork 身份默认值在此套入），
// 不要直接调 `resolveDesktopProductIdentity()`——后者只解析传入 env，fork 仓库
// 裸跑构建会因 env 干净而回落官方空后缀。归档前的身份硬校验见
// `packages/zcode-server-cli/src/packaging/bundleIdentity.ts`。
//
// 为什么必须共用一份：这些产物都会脱离桌面宿主独立运行（不经宿主注入 `ZCODE_DATA_ROOT`），
// 后缀是编译期常量；任何一处自己推导或漏注入，自建构建就会回落到官方数据根 `{home}/.zcode`，
// 与官方进程互相串台。本模块原先住在 `packages/desktop/scripts/`，上移到仓库根的 `scripts/`
// 就是为了让所有构建入口共用。新增内联 `@zcode/*` 的构建入口时，必须同步补 `define`。
import { applyForkIdentityDefaults } from "./fork-build-env.mjs";

/**
 * 构建期开关：为真时安装包使用 Preview 身份，而后端环境仍由 `ZCODE_ENV` 单独决定。
 * 典型用法是 `ZCODE_ENV=production ZCODE_PREVIEW_IDENTITY=1`，得到一个连接生产后端、
 * 可与正式版并排安装的 `ZCode Preview`。
 */
export const ZCODE_PREVIEW_IDENTITY_ENV = "ZCODE_PREVIEW_IDENTITY";

const PRODUCTION_IDENTITY = Object.freeze({
  flavor: "production",
  appId: "dev.zcode.app",
  productName: "ZCode",
  dataRootSuffix: "",
  linuxExecutableName: "zcode",
  linuxPackageName: "zcode",
  cuaHelperInstallVariant: null,
});

const PREVIEW_IDENTITY = Object.freeze({
  flavor: "preview",
  appId: "dev.zcode.app.preview",
  productName: "ZCode Preview",
  dataRootSuffix: "",
  linuxExecutableName: "zcode-preview",
  linuxPackageName: "zcode-preview",
  cuaHelperInstallVariant: "preview",
});

export const desktopProductIdentities = Object.freeze({
  production: PRODUCTION_IDENTITY,
  preview: PREVIEW_IDENTITY,
});

function normalizeDesktopZCodeEnv(env) {
  return env.ZCODE_ENV?.trim().toLowerCase() === "production" ? "production" : "test";
}

/**
 * 开关只有一种开启拼写 `1`（`0` / 空 = 关闭），与 CI workflow 规则和 release 门的
 * `$ZCODE_PREVIEW_IDENTITY == "1"` 精确比较保持同一套语义。其它拼写在构建期直接失败，
 * 避免 `true` 之类在 YAML 路由层漏匹配、却在脚本层被当成开启，把 Preview 包打进生产验收目录。
 */
export function isPreviewIdentityRequested(env = process.env) {
  const value = env[ZCODE_PREVIEW_IDENTITY_ENV]?.trim() ?? "";
  if (value === "1") {
    return true;
  }
  if (value === "" || value === "0") {
    return false;
  }
  throw new Error(
    `invalid ${ZCODE_PREVIEW_IDENTITY_ENV}=${env[ZCODE_PREVIEW_IDENTITY_ENV]}; expected 1 or 0`,
  );
}

/**
 * 产品身份（flavor）与后端环境（`ZCODE_ENV`）是两个轴：
 * - `ZCODE_ENV=test` 一律是 Preview，测试后端不能顶着正式 `ZCode` 身份覆盖用户的正式安装；
 * - `ZCODE_ENV=production` 默认是正式身份，显式 `ZCODE_PREVIEW_IDENTITY=1` 时改用 Preview 身份。
 * 未知 `ZCODE_ENV` 继续按 test 处理，和共享层 normalizeZCodeEnv 的 fail-safe 默认值一致。
 */
export function resolveDesktopProductFlavor(env = process.env) {
  if (isPreviewIdentityRequested(env)) {
    return "preview";
  }
  return normalizeDesktopZCodeEnv(env) === "production" ? "production" : "preview";
}

/**
 * 下游自建客户端的产品身份覆盖开关。
 *
 * 身份表里的 `production` / `preview` 是上游两条发行通道。下游 fork 需要「自己的名字」
 * 才能与官方客户端并排共存（独立安装位、独立 Electron 数据目录、独立 AppUserModelId）。
 * 这里不给身份轴再加第三个 flavor——那会连带改变更新策略、菜单、托盘、CUA Helper 等
 * 所有按 flavor 分支的语义——只覆盖展示身份，flavor 仍按上游规则选择。
 *
 * 用法：`ZCODE_PRODUCT_NAME="ZCode Rayn" ZCODE_APP_ID="dev.zcode.app.rayn" pnpm bundle:desktop -- --win`
 */
export const ZCODE_PRODUCT_NAME_ENV = "ZCODE_PRODUCT_NAME";
export const ZCODE_APP_ID_ENV = "ZCODE_APP_ID";

function readIdentityOverride(env, name) {
  const value = env?.[name];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Linux 可执行名/包名必须是稳定的小写 slug，否则 electron-builder 会推出 `@zcoderayn` 之类的非法名。 */
function toLinuxSlug(productName) {
  const slug = productName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "zcode";
}

function applyIdentityOverrides(identity, env) {
  const productName = readIdentityOverride(env, ZCODE_PRODUCT_NAME_ENV);
  const appId = readIdentityOverride(env, ZCODE_APP_ID_ENV);
  if (!productName && !appId) {
    return identity;
  }

  const resolvedProductName = productName ?? identity.productName;
  const linuxSlug = toLinuxSlug(resolvedProductName);
  return Object.freeze({
    ...identity,
    productName: resolvedProductName,
    appId: appId ?? identity.appId,
    dataRootSuffix: resolveDataRootSuffix(productName, appId),
    linuxExecutableName: linuxSlug,
    linuxPackageName: linuxSlug,
  });
}

/**
 * 数据根后缀：并排安装的产品身份必须各自独立的数据根。
 *
 * 上游两条官方渠道保持空串，沿用历史数据根 `{dataBaseDir}/.zcode`——上游把
 * 「Preview 与正式版共享任务、配置和凭据」当成设计（见 desktopRuntimeEnv 中
 * ZCODE_CUA_HELPER_INSTALL_VARIANT 的注释），不能替它改语义。
 *
 * 下游自建客户端一旦覆盖产品名或 appId，就说明它要与官方客户端并排运行。此时若仍共用
 * `~/.zcode`，两个客户端会读写同一个会话库（cli/db/db.sqlite）、凭据和设置：会话列表互相
 * 可见，还会并发写同一个 SQLite。所以按覆盖后的身份派生独立后缀。
 */
function resolveDataRootSuffix(productNameOverride, appIdOverride) {
  // appId 末段是下游为自己客户端选定的标识（dev.zcode.app.rayn -> rayn），
  // 比产品名的 slug 短且稳定；只覆盖产品名时退回它。
  const appIdTail = appIdOverride?.split(".").filter(Boolean).pop();
  return `-${toLinuxSlug(appIdTail || productNameOverride || "client")}`;
}

export function resolveDesktopProductIdentityForFlavor(flavor, env = process.env) {
  return applyIdentityOverrides(
    desktopProductIdentities[flavor === "preview" ? "preview" : "production"],
    env,
  );
}

export function resolveDesktopProductIdentity(env = process.env) {
  return resolveDesktopProductIdentityForFlavor(resolveDesktopProductFlavor(env), env);
}

/**
 * 构建期产品身份：所有会把 `@zcode/*` 源码内联进产物的构建入口必须走这里。
 *
 * 与 `resolveDesktopProductIdentity` 的差别只在 env 缺省值：这里先套 fork 自建
 * 身份默认（`scripts/fork-build-env.mjs` 的 applyForkIdentityDefaults），因此
 * 在 fork 仓库里裸跑任何构建——bootstrap:with-remote、单包 build、
 * stage:remote-assets——都能烤进 `-rayn` 后缀，不再依赖外层恰好调过
 * applyForkBuildEnvDefaults。显式传入的 env（含身份覆盖）优先，官方风格构建
 * 用 `ZCODE_FORK_IDENTITY=0` 禁用默认值即得空后缀。
 *
 * 为什么值得单开一个入口而不是改 resolveDesktopProductIdentity 本身：后者是
 * 身份解析纯函数，被 desktopProductIdentity 等测试以显式 env 直接断言官方身份；
 * 把 fork 默认值塞进去会改掉纯函数语义。构建入口与纯函数分层，各自保持可预测。
 */
export function resolveBuildProductIdentity(env = process.env) {
  return resolveDesktopProductIdentity(applyForkIdentityDefaults({ ...env }));
}

/**
 * 构建期 flavor：与身份同源套 fork 默认值。
 *
 * flavor 决定更新链参与权，fork 默认的 ZCODE_PREVIEW_IDENTITY=1 让自建包不
 * 走官方强制更新链。桌面构建裸跑时若直接用 resolveDesktopProductFlavor，干净
 * env 会得到 production flavor——与走一键打包（先 applyForkBuildEnvDefaults）
 * 的产物不一致，属于同一类「默认值只在一处 apply」的漏洞。
 */
export function resolveBuildProductFlavor(env = process.env) {
  return resolveDesktopProductFlavor(applyForkIdentityDefaults({ ...env }));
}

/**
 * flavor 显式指定时的构建期身份。桌面构建先自行解析 flavor（还用于更新入口等
 * 渲染决策），再从这里取身份；身份内部仍套 fork 默认值。
 */
export function resolveBuildProductIdentityForFlavor(flavor, env = process.env) {
  return resolveDesktopProductIdentityForFlavor(flavor, applyForkIdentityDefaults({ ...env }));
}

/**
 * 产物文件名后缀标记的是后端环境而不是身份：`_TEST` 只出现在测试后端的安装包上。
 * 生产后端的 Preview 包靠 productName（`ZCode Preview-<version>-...`）与正式包区分。
 */
export function resolveDesktopArtifactSuffix(env = process.env) {
  return normalizeDesktopZCodeEnv(env) === "test" ? "_TEST" : "";
}

/**
 * 返回 Windows Shell 使用的 AppUserModelId。
 *
 * 打包态必须复用 electron-builder 的 appId，否则快捷方式里的 AUMID、开始菜单索引
 * 和运行中的 Electron 进程会被 Windows 视为三个不同的应用。开发态继续保留旧身份，
 * 避免本地调试快捷方式和正式/Preview 安装包互相污染。
 */
export function resolveWindowsAppUserModelIdForFlavor(
  flavor,
  runtime = { isPackaged: true },
  appIdOverride,
) {
  if (runtime.isPackaged === false) {
    return "cn.aminer.zcode";
  }
  // 打包态优先用构建期注入的 appId。下游自建客户端的 appId 覆盖只在构建期可见，
  // 运行时进程环境里没有该变量；若退回身份表，会与安装包注册的 AUMID 不一致，
  // Shell 会把快捷方式、通知和进程当成三个不同应用。
  return appIdOverride?.trim() || resolveDesktopProductIdentityForFlavor(flavor).appId;
}

export function resolveWindowsAppUserModelId(env = process.env, runtime = { isPackaged: true }) {
  return resolveWindowsAppUserModelIdForFlavor(
    resolveDesktopProductFlavor(env),
    runtime,
    resolveDesktopProductIdentity(env).appId,
  );
}
