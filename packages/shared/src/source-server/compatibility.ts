import { z } from "zod";
import { ZCODE_COMMIT, ZCODE_VERSION } from "../version.js";

declare const __ZCODE_MIN_COMPATIBLE_VERSION__: string;

export const ZCODE_MIN_COMPATIBLE_VERSION =
  typeof __ZCODE_MIN_COMPATIBLE_VERSION__ !== "undefined"
    ? __ZCODE_MIN_COMPATIBLE_VERSION__
    : ZCODE_VERSION;

/**
 * 远端服务支持设备卡停止 / 重启合同（`zcode stop --wait` 等，RDLC-01）的首个版本，桌面端据此做版本门禁。
 * 取首个包含本合同的正式版 3.17.0。不提升最低兼容版本。
 *
 * Bug 原因：曾先后取 3.16.2（根版本占位）和 3.16.3（假设下一次发版包含本合同）。实际 v3.16.3 从 release 分支发布、
 * 不含本合同，两次都等于已发布、不支持本合同的版本：旧 CLI 把 `stop --wait` 当成 ack 型 stop、把 `restart` 当成只换 Core，
 * 桌面端收不到最终状态而报失败，但远端已执行停止或换 Core。
 * 只看版本号区分不开开发中与已发布的同号版本，因此取实际首发版本；根版本升到 3.17.0 前开发构建也会显示禁用。
 */
export const SOURCE_SERVER_LIFECYCLE_CONTROL_MIN_VERSION = "3.17.0";

/**
 * 构建内容的身份标识：只取 commit，不取构建时间。
 *
 * Bug 原因（2026-11-24）：客户端与云机 server 是两个独立产物，`productVersion` 同为 3.18.2 时
 * 实际命令集可以完全不同（客户端含 `setSubagentModelOverride`，云机产物里没有）。兼容门禁只比
 * semver 会恒判兼容，客户端发旧 server 不认识的命令后只弹出通用的「保存失败」。
 *
 * 只用 commit 而不是「commit + 构建时间」：时间每次构建都变，desktop 与 server 即便同源也会被判
 * 不一致，门禁会变成永远提示升级。commit 恰好表达「代码内容是不是同一份」。
 */
export const ZCODE_BUILD_ID: string =
  ZCODE_COMMIT && ZCODE_COMMIT !== "unknown" ? ZCODE_COMMIT : "";

export const compatibilityManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    productVersion: z.string().trim().min(1),
    minCompatibleVersion: z.string().trim().min(1),
    // 可选：旧端没有该字段时退化为 semver 判定，不能被判成不兼容。
    buildId: z.string().trim().min(1).optional(),
  })
  .strict();

export type CompatibilityManifest = z.infer<typeof compatibilityManifestSchema>;

export function createCompatibilityManifest(
  productVersion = ZCODE_VERSION,
  minCompatibleVersion = ZCODE_MIN_COMPATIBLE_VERSION,
  buildId = ZCODE_BUILD_ID,
): CompatibilityManifest {
  return compatibilityManifestSchema.parse({
    schemaVersion: 1,
    productVersion,
    minCompatibleVersion,
    ...(buildId ? { buildId } : {}),
  });
}

export const ZCODE_COMPATIBILITY_MANIFEST = Object.freeze(createCompatibilityManifest());

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseVersion(value: string): ParsedVersion {
  const match = value
    .trim()
    .match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u);
  if (!match) throw new Error(`Invalid compatibility version: ${value}`);
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4]?.split(".") ?? [],
  };
}

function compareIdentifier(left: string, right: string): number {
  const leftNumeric = /^\d+$/u.test(left);
  const rightNumeric = /^\d+$/u.test(right);
  if (leftNumeric && rightNumeric) return Number(left) - Number(right);
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  return left.localeCompare(right);
}

export function compareCompatibilityVersions(left: string, right: string): number {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (const key of ["major", "minor", "patch"] as const) {
    if (a[key] !== b[key]) return a[key] - b[key];
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length === 0 ? 1 : -1;
  }
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const leftIdentifier = a.prerelease[index];
    const rightIdentifier = b.prerelease[index];
    if (leftIdentifier === undefined || rightIdentifier === undefined) {
      return leftIdentifier === rightIdentifier ? 0 : leftIdentifier === undefined ? -1 : 1;
    }
    const comparison = compareIdentifier(leftIdentifier, rightIdentifier);
    if (comparison !== 0) return comparison;
  }
  return 0;
}

export interface SourceServerCompatibilityResult {
  compatible: boolean;
  updateAvailable: boolean;
  newerEndpoint: "controller" | "server" | "equal";
  upgradeTarget?: "controller" | "server";
  newerVersion: string;
  olderVersion: string;
  requiredMinimumVersion: string;
  /**
   * 内容身份判定结果。`mismatch` 表示两端是同号但内容不同的构建，必须更新；
   * `unknown` 表示至少一端是旧产物、没有 buildId，只能退回 semver 判定。
   */
  contentIdentity: "match" | "mismatch" | "unknown";
}

export function evaluateSourceServerCompatibility(
  controller: CompatibilityManifest,
  server: CompatibilityManifest,
): SourceServerCompatibilityResult {
  const comparison = compareCompatibilityVersions(controller.productVersion, server.productVersion);
  const newerEndpoint = comparison > 0 ? "controller" : comparison < 0 ? "server" : "equal";
  const newer = comparison >= 0 ? controller : server;
  const older = comparison >= 0 ? server : controller;

  // 内容身份优先：同号不同内容时 semver 判定会说「兼容」，正是这个盲区让客户端发新命令给旧产物。
  // 两端都有 buildId 才比较；旧端缺字段时保持原 semver 语义，不把旧版本一律判死。
  const bothHaveBuildId = Boolean(controller.buildId && server.buildId);
  const contentIdentity: SourceServerCompatibilityResult["contentIdentity"] = bothHaveBuildId
    ? controller.buildId === server.buildId
      ? "match"
      : "mismatch"
    : "unknown";

  if (contentIdentity === "mismatch") {
    // 方向按 semver：controller 更新就升级 server，反之升级 controller。
    // semver 相同时（comparison === 0）默认指向 server：它是后部署的一方，客户端通常已经是最新构建。
    const upgradeTarget: "controller" | "server" =
      comparison > 0 ? "server" : comparison < 0 ? "controller" : "server";
    return {
      compatible: false,
      updateAvailable: true,
      newerEndpoint,
      upgradeTarget,
      newerVersion: newer.productVersion,
      olderVersion: older.productVersion,
      requiredMinimumVersion: newer.minCompatibleVersion,
      contentIdentity,
    };
  }

  const compatible =
    compareCompatibilityVersions(older.productVersion, newer.minCompatibleVersion) >= 0;
  return {
    compatible,
    updateAvailable: comparison !== 0,
    newerEndpoint,
    ...(!compatible
      ? { upgradeTarget: comparison >= 0 ? ("server" as const) : ("controller" as const) }
      : {}),
    newerVersion: newer.productVersion,
    olderVersion: older.productVersion,
    requiredMinimumVersion: newer.minCompatibleVersion,
    contentIdentity,
  };
}
