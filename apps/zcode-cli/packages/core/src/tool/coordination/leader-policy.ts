import path from "node:path";
import { realpathSync } from "node:fs";
import {
  COORD_ADVISORY_FORBIDDEN_TOOL_NAMES,
  COORD_LEADER_EXECUTION_TOOL_NAMES,
  COORD_TOOL_NAMES,
} from "./index.js";
import {
  checkCoordinationWriteTarget,
  hasSensitiveCoordinationPathPart,
  isWithinCoordinationRoot,
} from "./execution-boundary.js";
import { parseStructuredPatch } from "../patch-parser.js";

export type LeaderToolPolicyDecision = { decision: "allow" } | { decision: "deny"; reason: string };

/** C 阶段：组长隔离执行能力（来自 stateCache，由 Host 探测并下发）。 */
export interface LeaderToolExecutionPolicy {
  available: boolean;
  leaderWorkspaceRealPath?: string;
  /** D 阶段握手：Host 支持组长命令经隔离端口执行；缺省 false 时拒绝组长 Bash。 */
  leaderCommandViaHost?: boolean;
}

const READ_ONLY_PATH_TOOLS = new Set(["Read", "Grep", "Glob"]);
const WRITE_PATH_TOOLS = new Set(["Write", "Edit", "ApplyPatch"]);
const GLOB_CHARS = /[*?[]/u;

function deny(reason: string): LeaderToolPolicyDecision {
  return { decision: "deny", reason };
}

/** 去掉末尾含通配符的路径段，只对稳定前缀做 realpath。 */
function fixedPrefix(value: string): string {
  const parsed = path.parse(value);
  const root = parsed.root;
  const segments = value.slice(root.length).split(path.sep).filter(Boolean);
  while (segments.length > 0 && GLOB_CHARS.test(segments.at(-1)!)) segments.pop();
  return path.join(root, ...segments);
}

/** 从写入类工具输入提取全部目标路径；缺少路径或补丁无法解析时返回 undefined（按拒绝处理）。 */
function extractWriteTargets(toolName: string, toolInput: unknown): string[] | undefined {
  const input =
    typeof toolInput === "object" && toolInput !== null
      ? (toolInput as Record<string, unknown>)
      : {};
  if (toolName === "Write" || toolName === "Edit") {
    const target = input.file_path;
    return typeof target === "string" && target.trim().length > 0 ? [target] : undefined;
  }
  if (toolName === "ApplyPatch") {
    const patchText = input.patch_text;
    if (typeof patchText !== "string") return undefined;
    let sections: ReturnType<typeof parseStructuredPatch>;
    try {
      sections = parseStructuredPatch(patchText);
    } catch {
      return undefined;
    }
    const targets: string[] = [];
    for (const section of sections) {
      targets.push(section.path);
      if (section.type === "update" && section.movePath) targets.push(section.movePath);
    }
    return targets.length > 0 ? targets : undefined;
  }
  return undefined;
}

/**
 * 组长专责护栏纯函数：只做同步只读判定；任何异常一律 deny（fail-closed）。
 * 路径解析基准必须用调用方传入的会话 cwd，不能用 process.cwd()。
 * advisoryOnly 为 true 时额外拒绝派发/改成员类写工具（纵深防御，安全边界仍在 Host）。
 * C 阶段：execution 可用且非 advisory 时，在受管副本内开放 Bash 与 Write/Edit/ApplyPatch。
 */
export function evaluateLeaderToolPolicy(
  toolName: string,
  toolInput: unknown,
  allowedRealRoots: readonly string[],
  cwd: string,
  advisoryOnly = false,
  execution?: LeaderToolExecutionPolicy,
): LeaderToolPolicyDecision {
  try {
    if (advisoryOnly && COORD_ADVISORY_FORBIDDEN_TOOL_NAMES.has(toolName)) {
      return deny(
        "当前圆桌仅提供建议（A 阶段），不能向成员派发消息、修改成员状态或请求工单；请由用户在原会话直接操作。",
      );
    }
    if (COORD_TOOL_NAMES.has(toolName)) return { decision: "allow" };
    // 只有组长、非 advisory、Host 明确执行可用并给出受管副本真实路径时才进入下场分支。
    const executionRoot =
      !advisoryOnly &&
      execution?.available === true &&
      typeof execution.leaderWorkspaceRealPath === "string" &&
      execution.leaderWorkspaceRealPath.length > 0
        ? execution.leaderWorkspaceRealPath
        : undefined;
    if (executionRoot && COORD_LEADER_EXECUTION_TOOL_NAMES.has(toolName)) {
      if (toolName === "Bash") {
        if (execution?.leaderCommandViaHost !== true) {
          return deny(
            "当前 Host 不支持经隔离端口执行组长命令，已拒绝 Bash；请更新 Host 或改用 CoordRequestWorkOrder。",
          );
        }
        const input =
          typeof toolInput === "object" && toolInput !== null
            ? (toolInput as Record<string, unknown>)
            : {};
        if (input.run_in_background === true) {
          return deny("受管副本内组长命令一律前台执行，不支持 run_in_background。");
        }
        if (input.dangerouslyDisableSandbox === true) {
          return deny("受管副本内组长命令必须经隔离执行，不能关闭沙箱。");
        }
        return { decision: "allow" };
      }
      const targets = extractWriteTargets(toolName, toolInput);
      if (!targets) {
        return deny("写入工具缺少有效目标路径，或补丁内容无法解析。");
      }
      for (const target of targets) {
        const decision = checkCoordinationWriteTarget(target, executionRoot);
        if (!decision.allowed) return deny(decision.reason);
      }
      return { decision: "allow" };
    }
    if (toolName === "Bash") {
      return deny(
        "当前环境未开启隔离执行，组长不能使用命令行；查状态请用 CoordReadMember / CoordGetOverview，跑重任务请用 CoordRequestWorkOrder。",
      );
    }
    if (WRITE_PATH_TOOLS.has(toolName)) {
      return deny(
        "当前环境未开启隔离执行，组长不能直接修改文件；请由用户在受支持环境开启隔离执行，或改用 CoordEscalateHuman。",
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
    // 执行可用时受管副本并入允许根，其余情况维持原只读根校验。
    const readRoots = executionRoot ? [...allowedRealRoots, executionRoot] : allowedRealRoots;
    if (!readRoots.some((root) => isWithinCoordinationRoot(root, real))) {
      return deny("只读文件访问仅限本组登记的工作区目录或受管副本。");
    }
    if (hasSensitiveCoordinationPathPart(base) || hasSensitiveCoordinationPathPart(real)) {
      return deny("只读文件访问不含凭证与 .git 内部文件。");
    }
    return { decision: "allow" };
  } catch {
    return deny("只读文件访问策略解析失败。");
  }
}
