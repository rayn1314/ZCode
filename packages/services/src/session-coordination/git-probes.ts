import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const GIT_PROBE_TIMEOUT_MS = 5_000;
export const GIT_PROBE_MAX_LINES = 30;
export const GIT_CHANGES_MAX_FILES = 500;

export interface CoordinationGitProbeResult {
  git?: { statusShort: string; diffStat: string };
  probeSkipped: boolean;
}

export interface CoordinationWorktreeChangeFile {
  path: string;
  status: string;
  added?: number;
  removed?: number;
}

export type CoordinationWorktreeUnavailableReason = "not_git" | "read_failed";

export interface CoordinationWorktreeChangesProbeResult {
  available: boolean;
  unavailableReason?: CoordinationWorktreeUnavailableReason;
  files: CoordinationWorktreeChangeFile[];
}

/** 固定安全 argv：不走 shell，禁用 fsmonitor/pager/外部 diff/textconv。 */
export function buildGitProbeArgv(worktreePath: string, probe: "status" | "diff"): string[] {
  const base = [
    "--no-pager",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.pager=cat",
    "-C",
    worktreePath,
  ];
  if (probe === "status") return [...base, "status", "--short"];
  return [...base, "diff", "--no-ext-diff", "--no-textconv", "--stat"];
}

function firstLines(text: string, maxLines = GIT_PROBE_MAX_LINES): string {
  return text.split(/\r?\n/u).slice(0, maxLines).join("\n").trimEnd();
}

async function runProbe(
  worktreePath: string,
  probe: "status" | "diff",
  timeoutMs: number,
): Promise<string> {
  const { stdout } = await execFileAsync("git", buildGitProbeArgv(worktreePath, probe), {
    timeout: timeoutMs,
    shell: false,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
    encoding: "utf8",
  });
  return String(stdout ?? "");
}

/** 文件变更探针的固定安全 argv：同样不走 shell，禁用外部 diff/textconv 与重命名歧义。 */
export function buildGitChangesArgv(
  worktreePath: string,
  probe: "status" | "diff" | "diffCached",
): string[] {
  const base = [
    "--no-pager",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.pager=cat",
    "-c",
    "core.quotePath=false",
    "-C",
    worktreePath,
  ];
  if (probe === "status") return [...base, "status", "--porcelain=v1"];
  const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat"];
  if (probe === "diffCached") args.push("--cached");
  return [...base, ...args];
}

function gitErrorText(error: unknown): string {
  if (error && typeof error === "object") {
    const record = error as { stderr?: unknown; stdout?: unknown; message?: unknown };
    return [
      typeof record.stderr === "string" ? record.stderr : "",
      typeof record.stdout === "string" ? record.stdout : "",
      typeof record.message === "string" ? record.message : "",
    ].join("\n");
  }
  return String(error ?? "");
}

function isNotGitRepositoryError(error: unknown): boolean {
  const text = gitErrorText(error).toLowerCase();
  return text.includes("not a git repository") || text.includes("not a git dir");
}

async function runChangesProbe(
  worktreePath: string,
  probe: "status" | "diff" | "diffCached",
  timeoutMs: number,
): Promise<string> {
  const { stdout } = await execFileAsync("git", buildGitChangesArgv(worktreePath, probe), {
    timeout: timeoutMs,
    shell: false,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
    encoding: "utf8",
  });
  return String(stdout ?? "");
}

function parsePorcelainStatus(stdout: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    if (entries.size >= GIT_CHANGES_MAX_FILES) break;
    const status = line.slice(0, 2).trim() || "M";
    let filePath = line.slice(3);
    const renameIndex = filePath.indexOf(" -> ");
    if (renameIndex >= 0) filePath = filePath.slice(renameIndex + 4);
    if (!filePath) continue;
    entries.set(filePath, status);
  }
  return entries;
}

function parseNumstat(stdout: string): Map<string, { added?: number; removed?: number }> {
  const stats = new Map<string, { added?: number; removed?: number }>();
  for (const line of stdout.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const path = parts.slice(2).join("\t");
    if (!path) continue;
    const addedRaw = parts[0];
    const removedRaw = parts[1];
    const added = addedRaw === "-" ? undefined : Number(addedRaw);
    const removed = removedRaw === "-" ? undefined : Number(removedRaw);
    stats.set(path, {
      ...(added !== undefined && Number.isFinite(added) ? { added } : {}),
      ...(removed !== undefined && Number.isFinite(removed) ? { removed } : {}),
    });
  }
  return stats;
}

function mergeNumstat(
  target: Map<string, { added?: number; removed?: number }>,
  source: Map<string, { added?: number; removed?: number }>,
): void {
  for (const [path, next] of source) {
    const existing = target.get(path);
    if (!existing) {
      target.set(path, { ...next });
      continue;
    }
    const added =
      existing.added === undefined && next.added === undefined
        ? undefined
        : (existing.added ?? 0) + (next.added ?? 0);
    const removed =
      existing.removed === undefined && next.removed === undefined
        ? undefined
        : (existing.removed ?? 0) + (next.removed ?? 0);
    target.set(path, {
      ...(added !== undefined ? { added } : {}),
      ...(removed !== undefined ? { removed } : {}),
    });
  }
}

/**
 * 圆桌快照的文件变更探针：返回真实工作树里的已改动文件与增删行数。
 * 非 git 目录明确返回 not_git；路径不存在/超时/大输出/命令失败返回 read_failed，
 * 绝不把读取失败伪装成「零变更」。
 */
export async function probeWorktreeChanges(
  worktreePath: string,
  options?: { timeoutMs?: number },
): Promise<CoordinationWorktreeChangesProbeResult> {
  const trimmed = worktreePath?.trim();
  if (!trimmed) {
    return { available: false, unavailableReason: "read_failed", files: [] };
  }
  const timeoutMs = options?.timeoutMs ?? GIT_PROBE_TIMEOUT_MS;
  let statusOutput: string;
  try {
    statusOutput = await runChangesProbe(trimmed, "status", timeoutMs);
  } catch (error) {
    return {
      available: false,
      unavailableReason: isNotGitRepositoryError(error) ? "not_git" : "read_failed",
      files: [],
    };
  }

  let unstagedOutput: string;
  let stagedOutput: string;
  try {
    [unstagedOutput, stagedOutput] = await Promise.all([
      runChangesProbe(trimmed, "diff", timeoutMs),
      runChangesProbe(trimmed, "diffCached", timeoutMs),
    ]);
  } catch {
    return { available: false, unavailableReason: "read_failed", files: [] };
  }

  const statusEntries = parsePorcelainStatus(statusOutput);
  const numstat = new Map<string, { added?: number; removed?: number }>();
  mergeNumstat(numstat, parseNumstat(unstagedOutput));
  mergeNumstat(numstat, parseNumstat(stagedOutput));

  const files: CoordinationWorktreeChangeFile[] = [];
  for (const [path, status] of statusEntries) {
    const stat = numstat.get(path);
    files.push({
      path,
      status,
      ...(stat?.added !== undefined ? { added: stat.added } : {}),
      ...(stat?.removed !== undefined ? { removed: stat.removed } : {}),
    });
  }
  return { available: true, files };
}

/**
 * CoordReadMember 的只读环境探针；失败/超时只返回 probeSkipped:true，绝不把整个诊断打挂。
 */
export async function probeMemberWorktree(options: {
  worktreePath?: string | null;
  timeoutMs?: number;
}): Promise<CoordinationGitProbeResult> {
  const worktreePath = options.worktreePath?.trim();
  if (!worktreePath) return { probeSkipped: true };
  const timeoutMs = options.timeoutMs ?? GIT_PROBE_TIMEOUT_MS;
  try {
    const [statusShort, diffStat] = await Promise.all([
      runProbe(worktreePath, "status", timeoutMs),
      runProbe(worktreePath, "diff", timeoutMs),
    ]);
    return {
      git: {
        statusShort: firstLines(statusShort),
        diffStat: firstLines(diffStat),
      },
      probeSkipped: false,
    };
  } catch {
    return { probeSkipped: true };
  }
}
