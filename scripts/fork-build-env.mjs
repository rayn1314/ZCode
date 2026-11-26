// Fork 自建版构建的固有环境默认值（env 可覆盖，不影响上游风格构建）。
//
// 身份三键由 applyForkIdentityDefaults 提供，构建期身份单点
// （scripts/product-identity.mjs 的 resolveBuildProductIdentity 系列）在每个会烤
// __ZCODE_DATA_ROOT_SUFFIX__ 的构建入口内部调用它，fork 仓库裸跑任何构建都带身份。
// 本模块的 applyForkBuildEnvDefaults 在此之上追加打包工具链默认值（后端环境、
// 签名、镜像、编译器），由一键打包脚本（scripts/package-desktop.mjs）调用——
// 身份不再依赖它，工具链默认值仍只在这一处 apply。
import process from "node:process";

/**
 * 身份三键的默认值：产品名 / AppId / preview 开关。
 *
 * 单独导出给 scripts/product-identity.mjs 的构建期身份单点使用——那边只解析
 * 身份，不关心打包工具链默认值，不能把 CSC / 镜像 / 编译器这些键夹带进身份解析。
 *
 * 逃生阀 `ZCODE_FORK_IDENTITY=0`：完全不套默认值，用于构建官方形态产物（对比
 * 验收等）。语义与 ZCODE_PREVIEW_IDENTITY 的 1/0 精确比较一致。注意直接传官方
 * appId（dev.zcode.app）得不到空后缀——上游 resolveDataRootSuffix 对任何身份
 * 覆盖都派生后缀（末段 app → `-app`），禁用默认值才是官方形态的正路。
 */
export function applyForkIdentityDefaults(env = process.env) {
  if (env.ZCODE_FORK_IDENTITY?.trim() === "0") return env;
  // 独立产品名/AppId 换来独立安装位与 Electron 数据目录，与官方客户端并排共存；
  env.ZCODE_PRODUCT_NAME ||= "ZCode Rayn";
  env.ZCODE_APP_ID ||= "dev.zcode.app.rayn";
  // preview 身份让自建包不参与官方的强制更新链路，不会被官方包覆盖回去；
  env.ZCODE_PREVIEW_IDENTITY ||= "1";
  return env;
}

export function applyForkBuildEnvDefaults(env = process.env) {
  applyForkIdentityDefaults(env);
  // production 后端连同一套线上服务，不需要自建后端；
  env.ZCODE_ENV ||= "production";
  // 本机没有代码签名证书，关掉自动探测，避免 electron-builder 去找证书；
  env.CSC_IDENTITY_AUTO_DISCOVERY ||= "false";
  env.ELECTRON_MIRROR ||= "https://npmmirror.com/mirrors/electron/";
  // 本机 CMake 3.29 最高只认 "Visual Studio 17 2022" generator，而 VS 2022 未装
  // C++ 工具集（只有 Build Tools 2026，CMake 3.29 不认识 VS 18）。runtime host
  // 改走 Ninja + MinGW g++（PATH 上的 Strawberry Perl 自带 13.2.0，CMakeLists
  // 已有非 MSVC 分支，上游交叉编译同为 MinGW 路线）；未设置时脚本回落 VS 17 2022。
  env.ZCODE_WINDOWS_CXX ||= "g++";
  return env;
}
