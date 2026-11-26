/**
 * 远端归档 bundle 的编译期身份校验。
 *
 * 背景（2026-11-26 云机事故）：4.0.0 release 的 server bundle 构建时 env 干净，
 * `__ZCODE_DATA_ROOT_SUFFIX__` 被烤成空串。无身份 bundle 连 `server-rayn` 远端
 * root 时数据根漂进 serverRoot 下的空目录——连接层全绿、业务数据全不可见，
 * 且零报错零日志。运行时注入（runtime/paths.ts 的 buildServerCoreLaunchEnv）
 * 兜住了数据根，但「部署无身份资产」本身仍是缺陷：资产侧根因（构建入口漏
 * fork 身份默认值）必须在此拦死，不能只靠运行时兜底。
 *
 * 为什么校验挂在归档前：stageRelease 已经在内存里持有全部三个可执行 bundle
 * 的文本（用于裸导入扫描），此处断言零 IO 成本，且是资产进入 mock-cdn /
 * descriptor（部署链入口）前的最后一道门。
 *
 * define 的产物形态（esbuild 常量替换后）：
 * - 未压缩：`var ZCODE_DATA_ROOT_SUFFIX = true ? "-rayn".trim() : "";`
 * - 压缩：  `var J_e="".trim()` / 映射表 `ZCODE_DATA_ROOT_SUFFIX:()=>J_e`
 * 漏注入时标识符 `__ZCODE_DATA_ROOT_SUFFIX__` 会原样留在产物里（esbuild 视其为
 * 运行时全局），这本身就是最可靠的漏注入证据。
 */

export interface RemoteBundleIdentitySource {
  /** 归档内的相对文件名，用于报错定位。 */
  readonly name: string;
  readonly source: string;
}

/** esbuild 把未 define 的 `__ZCODE_DATA_ROOT_SUFFIX__` 当运行时全局，原样留在产物里。 */
const UNDEFINED_DEFINE_MARKER = "__ZCODE_DATA_ROOT_SUFFIX__";

/** 非空 define 的编译痕迹：`? "-rayn".trim()`。空后缀没有这个形态。 */
const NON_EMPTY_DEFINE_PATTERN = /\?\s*"[^"]+"\.trim\(\)/u;

/**
 * 校验一组 bundle 的编译期身份与构建期身份一致。
 *
 * @param expectedSuffix 构建期身份的数据根后缀（空串 = 官方形态）。
 */
export function assertRemoteBundleIdentity(
  bundles: readonly RemoteBundleIdentitySource[],
  expectedSuffix: string,
): void {
  const expectedLiteral = JSON.stringify(expectedSuffix);
  for (const bundle of bundles) {
    if (bundle.source.includes(UNDEFINED_DEFINE_MARKER)) {
      throw new Error(
        `远端资产 ${bundle.name} 漏注入 __ZCODE_DATA_ROOT_SUFFIX__ define：` +
          `标识符原样留在产物里，运行时会因 undefined.trim() 崩溃。` +
          `构建入口必须走 scripts/product-identity.mjs 的 resolveBuildProductIdentity()。`,
      );
    }
    if (expectedSuffix) {
      // 自建身份：后缀字面量必须烤进产物。缺它 = 无身份 bundle，远端数据根会漂移。
      if (!bundle.source.includes(expectedLiteral)) {
        throw new Error(
          `远端资产 ${bundle.name} 缺少身份后缀 define（期望 ${expectedLiteral}）：` +
            `该产物会以官方空后缀运行，自建远端的数据根将漂进 serverRoot 空目录` +
            `（2026-11-26 事故形态）。检查构建进程是否走了构建期身份单点。`,
        );
      }
      continue;
    }
    // 官方形态：产物不得携带任何非空身份 define（那说明身份来源混用）。
    const leaked = bundle.source.match(NON_EMPTY_DEFINE_PATTERN);
    if (leaked) {
      throw new Error(
        `远端资产 ${bundle.name} 在官方形态构建中夹带了非空身份 define（${leaked[0]}）：` +
          `构建进程环境里存在身份覆盖，与当前构建期身份不一致。`,
      );
    }
  }
}
