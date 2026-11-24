// 构建期代码内容标识的**单一来源**。
//
// 为什么需要它：`@zcode/shared` 的兼容清单用 `buildId` 判定「客户端与远端 server 是不是同一份代码」。
// 桌面、本地 server（tsup）、远端 server bundle（build-remote）、server-cli 都会内联 shared 源码，
// 每处都得注入同一个 `__ZCODE_COMMIT__`，否则 `ZCODE_BUILD_ID` 在其中一处恒为空串，
// 门禁退化成 semver 判定——正是 2026-11-24「同号不同内容」事故的盲区。
//
// 只取 commit 不取构建时间：时间每次构建都变，同源的 desktop 与 server 会被判成不同内容，
// 门禁会退化成永远提示升级。commit 恰好表达「代码内容是不是同一份」。
//
// 与 `product-identity.mjs` 同属「会内联 @zcode/* 的构建入口必须共用」的那类单一来源。
// 新增此类构建入口时，必须同步从这里取 `__ZCODE_COMMIT__`。

import { execSync } from "node:child_process";

/**
 * 解析当前构建的代码内容标识。取不到时返回 `""`，让 `ZCODE_BUILD_ID` 退化为空、
 * 兼容判定退回 semver 语义（而不是编造一个值让两端误判相等）。
 */
export function resolveBuildCommitId(cwd = process.cwd()) {
  const fromEnv = process.env.ZCODE_COMMIT?.trim();
  if (fromEnv) return fromEnv;
  try {
    return execSync("git rev-parse --short=8 HEAD", {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
  } catch {
    return "";
  }
}
