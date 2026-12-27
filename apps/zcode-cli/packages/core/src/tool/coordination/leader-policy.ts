import path from "node:path";
import { realpathSync } from "node:fs";
import { COORD_ADVISORY_FORBIDDEN_TOOL_NAMES, COORD_TOOL_NAMES } from "./index.js";

export type LeaderToolPolicyDecision = { decision: "allow" } | { decision: "deny"; reason: string };

const READ_ONLY_PATH_TOOLS = new Set(["Read", "Grep", "Glob"]);
const SENSITIVE_SEGMENTS = new Set([".git", ".ssh", ".gnupg"]);
const GLOB_CHARS = /[*?[]/u;

function deny(reason: string): LeaderToolPolicyDecision {
  return { decision: "deny", reason };
}

function normalizeForCheck(value: string): string {
  return value.replace(/\\/gu, "/");
}

function hasSensitivePart(value: string): boolean {
  const normalized = normalizeForCheck(value);
  const segments = normalized.split("/").filter(Boolean);
  for (const segment of segments) {
    if (SENSITIVE_SEGMENTS.has(segment)) return true;
  }
  const base = segments.at(-1) ?? "";
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (base === "provider_config.json") return true;
  if (base.endsWith(".pem") || base.endsWith(".key")) return true;
  return false;
}

/** 去掉末尾含通配符的路径段，只对稳定前缀做 realpath。 */
function fixedPrefix(value: string): string {
  const parsed = path.parse(value);
  const root = parsed.root;
  const segments = value.slice(root.length).split(path.sep).filter(Boolean);
  while (segments.length > 0 && GLOB_CHARS.test(segments.at(-1)!)) segments.pop();
  return path.join(root, ...segments);
}

function isWithin(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
}

/**
 * 组长专责护栏纯函数：只做同步只读判定；任何异常一律 deny（fail-closed）。
 * 路径解析基准必须用调用方传入的会话 cwd，不能用 process.cwd()。
 * advisoryOnly 为 true 时额外拒绝派发/改成员类写工具（纵深防御，安全边界仍在 Host）。
 */
export function evaluateLeaderToolPolicy(
  toolName: string,
  toolInput: unknown,
  allowedRealRoots: readonly string[],
  cwd: string,
  advisoryOnly = false,
): LeaderToolPolicyDecision {
  try {
    if (advisoryOnly && COORD_ADVISORY_FORBIDDEN_TOOL_NAMES.has(toolName)) {
      return deny(
        "当前圆桌仅提供建议（A 阶段），不能向成员派发消息或修改成员状态；请由用户在原会话直接操作。",
      );
    }
    if (COORD_TOOL_NAMES.has(toolName)) return { decision: "allow" };
    if (toolName === "Bash") {
      return deny(
        "组长专责协调不使用命令行；跑测试/合并请用协调按钮，查状态请用 CoordReadMember / CoordGetOverview。",
      );
    }
    if (!READ_ONLY_PATH_TOOLS.has(toolName)) {
      return deny(
        "该工具不在组长专责白名单内；跨会话协调请用 Coord* 按钮，需人类操作请用 CoordEscalateHuman。",
      );
    }
    if (!cwd || !path.isAbsolute(cwd)) {
      return deny("只读文件访问缺少可信的会话工作目录。");
    }
    const input =
      typeof toolInput === "object" && toolInput !== null
        ? (toolInput as Record<string, unknown>)
        : {};
    let rawPath: unknown;
    if (toolName === "Read") rawPath = input.file_path;
    else rawPath = input.path === undefined ? "." : input.path;
    if (toolName === "Read" && (typeof rawPath !== "string" || rawPath.length === 0)) {
      return deny("只读文件访问需要有效的 file_path。");
    }
    if (toolName !== "Read" && typeof rawPath !== "string") {
      return deny("只读文件访问的 path 必须是字符串。");
    }
    const base = path.resolve(cwd, rawPath as string);
    const prefix = fixedPrefix(base);
    if (!prefix) return deny("只读文件访问路径无法解析。");
    let real: string;
    try {
      real = realpathSync(prefix);
    } catch {
      return deny("只读文件访问路径不存在或不可解析。");
    }
    if (!allowedRealRoots.some((root) => isWithin(root, real))) {
      return deny("只读文件访问仅限本组登记的工作区目录。");
    }
    if (hasSensitivePart(base) || hasSensitivePart(real)) {
      return deny("只读文件访问不含凭证与 .git 内部文件。");
    }
    return { decision: "allow" };
  } catch {
    return deny("只读文件访问策略解析失败。");
  }
}
