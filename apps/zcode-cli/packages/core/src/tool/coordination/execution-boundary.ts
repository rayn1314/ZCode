import path from "node:path";
import { lstatSync, realpathSync } from "node:fs";
import { CoreErrorType, createCoreError } from "@zcode/contracts";

/**
 * C 阶段组长受管副本写入边界：护栏（PreToolUse）与 Write/Edit/ApplyPatch handler 共用同一套判定，
 * 避免两处规则漂移；任何解析异常都按拒绝处理（fail-closed）。
 */
export type CoordinationWriteTargetDecision =
  | { allowed: true; resolvedPath: string }
  | { allowed: false; reason: string };

const SENSITIVE_SEGMENTS = new Set([".git", ".ssh", ".gnupg"]);

function normalizeForCheck(value: string): string {
  return value.replace(/\\/gu, "/");
}

/**
 * 敏感路径段归一：统一小写（Windows/macOS 默认大小写不敏感），
 * Windows 还忽略路径段末尾的点与空格（`.git.` / `.env ` 实际等同 `.git` / `.env`）。
 */
function normalizeSensitiveSegment(segment: string): string {
  const lowered = segment.toLowerCase();
  return process.platform === "win32" ? lowered.replace(/[. ]+$/u, "") : lowered;
}

/** 词法路径与 realpath 都要检查：.git 内部与凭证文件一律拒绝（大小写变体与 Windows 尾点同样拦截）。 */
export function hasSensitiveCoordinationPathPart(value: string): boolean {
  const normalized = normalizeForCheck(value);
  const segments = normalized.split("/").filter(Boolean);
  for (const segment of segments) {
    if (SENSITIVE_SEGMENTS.has(normalizeSensitiveSegment(segment))) return true;
  }
  const base = segments.length > 0 ? normalizeSensitiveSegment(segments.at(-1)!) : "";
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (base === "provider_config.json") return true;
  return base.endsWith(".pem") || base.endsWith(".key");
}

export function isWithinCoordinationRoot(root: string, target: string): boolean {
  return (
    target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`)
  );
}

/**
 * 找最近的存在节点（含悬空符号链接）。新建文件时仍能对父目录做 realpath 越界检查；
 * 悬空符号链接会被识别为存在，随后 realpath 失败并按拒绝处理，防止借链接写到副本外。
 */
function nearestExistingNode(target: string): string | undefined {
  let current = target;
  while (true) {
    try {
      lstatSync(current);
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  }
}

/** 校验单个写入目标：相对路径以受管副本为基准，绝对路径直接解析，真实落点必须仍在副本内。 */
export function checkCoordinationWriteTarget(
  inputPath: string,
  executionRoot: string,
): CoordinationWriteTargetDecision {
  try {
    if (typeof inputPath !== "string" || inputPath.trim().length === 0) {
      return { allowed: false, reason: "写入目标缺少有效的文件路径。" };
    }
    if (inputPath.includes("\0")) {
      return { allowed: false, reason: "写入目标路径包含非法字符。" };
    }
    const root = path.resolve(executionRoot);
    const resolved = path.resolve(root, inputPath);
    if (!isWithinCoordinationRoot(root, resolved)) {
      return {
        allowed: false,
        reason: "写入目标必须位于统筹受管副本内，不能越界到主目录或外部路径。",
      };
    }
    if (hasSensitiveCoordinationPathPart(inputPath) || hasSensitiveCoordinationPathPart(resolved)) {
      return { allowed: false, reason: "写入目标不能是 .git 或凭证等敏感路径。" };
    }
    const existingNode = nearestExistingNode(resolved);
    if (!existingNode) {
      return { allowed: false, reason: "写入目标路径无法解析。" };
    }
    const realNode = realpathSync(existingNode);
    // 已存在的路径直接取 realpath；新建路径在最近存在节点的真实路径上拼回相对后缀。
    const realTarget =
      existingNode === resolved
        ? realNode
        : path.join(realNode, path.relative(existingNode, resolved));
    const realRoot = realpathSync(root);
    if (!isWithinCoordinationRoot(realRoot, realTarget)) {
      return { allowed: false, reason: "写入目标经符号链接解析后越出统筹受管副本。" };
    }
    if (hasSensitiveCoordinationPathPart(realTarget)) {
      return { allowed: false, reason: "写入目标不能是 .git 或凭证等敏感路径。" };
    }
    return { allowed: true, resolvedPath: resolved };
  } catch {
    return { allowed: false, reason: "写入目标路径校验失败。" };
  }
}

/**
 * 写入类 handler 的纵深防御：存在受管副本根时与组长护栏复用同一套边界判定，
 * 拒绝路径越界与敏感目标；护栏（PreToolUse）正常已提前拒绝，这里兜住绕过钩子的调用。
 */
export function resolveCoordinationExecutionWritePath(input: {
  inputPath: string;
  executionRoot: string;
  toolName: string;
  toolCallId: string;
}): string {
  const decision = checkCoordinationWriteTarget(input.inputPath, input.executionRoot);
  if (!decision.allowed) {
    throw createCoreError(CoreErrorType.PermissionDenied, decision.reason, {
      context: {
        toolCallId: input.toolCallId,
        toolName: input.toolName,
      },
      recoverable: true,
    });
  }
  return decision.resolvedPath;
}
