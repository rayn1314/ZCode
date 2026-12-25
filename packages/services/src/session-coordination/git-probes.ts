import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const GIT_PROBE_TIMEOUT_MS = 5_000;
export const GIT_PROBE_MAX_LINES = 30;

export interface CoordinationGitProbeResult {
  git?: { statusShort: string; diffStat: string };
  probeSkipped: boolean;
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
