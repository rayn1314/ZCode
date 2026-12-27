import { spawn, execFile, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { access } from "node:fs/promises";
import { promisify } from "node:util";
import type {
  CoordinationExecutionIsolationPort,
  CoordinationIsolationProbe,
  CoordinationIsolationRunInput,
} from "@zcode/shared";
import { captureProcessGroupSnapshot } from "#src/process/processTreeSnapshot.js";
import { terminateProcessTreeAndWait } from "#src/process/processTreeTerminator.js";

const execFileAsync = promisify(execFile);
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;

export interface PlatformIsolationPortOptions {
  /** 测试可覆盖平台探测；生产按 process.platform 分支。 */
  platform?: NodeJS.Platform | string;
  /** 输出截断上限（字节），默认 1MB。 */
  maxOutputBytes?: number;
  now?: () => number;
  logger?: { warn?(message: string, data?: unknown): void };
  /** 测试可注入进程树存活/归属/终止实现；生产使用 POSIX 探测与 terminateProcessTreeAndWait。 */
  isGroupAlive?: (pgid: number) => boolean;
  processTreeDeps?: FinalizeExitedProcessTreeDeps;
}

function uniqueRoots(roots: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const root of roots) {
    if (!root || seen.has(root)) continue;
    seen.add(root);
    result.push(root);
  }
  return result;
}

/** Linux bwrap 参数：只读根 + 仅 allowedRoots 可写 + 去 pid/net 命名空间 + 跟随父进程退出。 */
export function buildBwrapArgs(input: CoordinationIsolationRunInput): string[] {
  const args = ["--ro-bind", "/", "/"];
  for (const root of uniqueRoots(input.allowedRoots)) {
    args.push("--bind", root, root);
  }
  if (input.denyNetwork) args.push("--unshare-net");
  args.push("--unshare-pid", "--die-with-parent", "--chdir", input.cwd, "--", ...input.argv);
  return args;
}

/** macOS sandbox-exec profile：默认放行执行，禁网，仅 allowedRoots 内可写。 */
export function buildSandboxExecProfile(input: CoordinationIsolationRunInput): string {
  const lines = ["(version 1)", "(allow default)"];
  if (input.denyNetwork) lines.push("(deny network*)");
  lines.push("(deny file-write*)");
  for (const root of uniqueRoots(input.allowedRoots)) {
    lines.push(`(allow file-write* (subpath ${JSON.stringify(root)}))`);
  }
  return lines.join("\n");
}

async function probeLinuxBwrap(): Promise<CoordinationIsolationProbe> {
  try {
    await execFileAsync("bwrap", ["--version"], {
      timeout: 3_000,
      shell: false,
      windowsHide: true,
    });
    return { available: true, kind: "bwrap" };
  } catch {
    return { available: false, reason: "bwrap_unavailable" };
  }
}

async function probeMacSandboxExec(): Promise<CoordinationIsolationProbe> {
  try {
    await access("/usr/bin/sandbox-exec");
    return { available: true, kind: "sandbox-exec" };
  } catch {
    return { available: false, reason: "sandbox_exec_unavailable" };
  }
}

function platformKind(platform: NodeJS.Platform | string): "bwrap" | "sandbox-exec" | null {
  if (platform === "linux") return "bwrap";
  if (platform === "darwin") return "sandbox-exec";
  return null;
}

/** POSIX 进程组存活探测：发 0 号信号；EPERM 说明进程存在但无权限，仍按存活处理。 */
export function isPosixProcessGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

/** 进程组归属判定：owned=仍属本次执行，reused=PGID 已被复用（原组已空），unknown=无法判定。 */
export type ProcessGroupOwnership = "owned" | "reused" | "unknown";

export interface ProcessGroupMemberCreation {
  pid: number;
  /**
   * 成员创建时间下界（epoch ms）；无法读取时为 undefined。
   * 读取与换算必须保证它是真实创建时间的下界（宁可偏早、不可偏晚），
   * 否则会把仍存活的旧成员误判成退出后才出现的新进程。
   */
  createdAtMs?: number;
  /**
   * 创建时间下界与真实创建时间之间的最大不确定窗口（毫秒），真实创建时间落在
   * `[createdAtMs, createdAtMs + precisionMs]`。窗口右端不晚于退出时间才算明确早于退出；
   * 判定 PID 复用时也要扣掉该容差，留出时钟误差的安全边际。
   */
  precisionMs?: number;
}

/**
 * 按创建时间判定仍存活的进程组是否属于已退出的子进程：
 * - 任一成员明确早于退出（窗口右端 <= 退出时间）→ owned：组里仍有本次执行的旧成员，
 *   即使同时混入新进程也属于真实残留，不能判复用放过；
 * - 只有全部成员都明确晚于退出（下界扣掉容差后仍晚于退出）且无不可读/跨窗成员 → reused；
 * - 其余（不可读、跨窗等）→ unknown（保守不终止）。
 */
export function evaluateProcessGroupOwnership(
  members: readonly ProcessGroupMemberCreation[],
  exitedAtMs: number,
): ProcessGroupOwnership {
  if (members.length === 0) return "unknown";
  let allClearlyLater = true;
  for (const member of members) {
    if (member.createdAtMs === undefined) {
      allClearlyLater = false;
      continue;
    }
    const toleranceMs = Math.max(0, member.precisionMs ?? 0);
    // 窗口右端 <= 退出时间：该成员明确早于子进程退出，组必属于本次执行。
    if (member.createdAtMs + toleranceMs <= exitedAtMs) return "owned";
    // 下界扣除容差后仍晚于退出时间：该成员明确是退出后才出现的进程（只可能来自 PID 复用）。
    if (member.createdAtMs - toleranceMs > exitedAtMs) continue;
    // 窗口跨过退出时间或落在容差内：不能当作复用的证据。
    allClearlyLater = false;
  }
  return allClearlyLater ? "reused" : "unknown";
}

/** Linux /proc/<pid>/stat 的 starttime 单位是 USER_HZ（固定 100），换算成毫秒。 */
const LINUX_CLOCK_TICKS_PER_SECOND = 100;
/** /proc/uptime 只有 0.01s 精度，给创建时间下界与实际创建时间之间留 50ms 的不确定窗口。 */
const LINUX_START_TIME_PRECISION_MS = 50;
/** Darwin 的 ps lstart 只有秒级精度。 */
const DARWIN_START_TIME_PRECISION_MS = 1_000;

function readLinuxBootEpochMs(): number | undefined {
  try {
    // 修复原因：必须先读墙钟、再读 /proc/uptime。读 uptime 晚于墙钟读取时，
    // `wallNow - uptime` 反推的 boot 只可能偏早（真实 boot = 读 uptime 时刻 - uptime），
    // 从而保证 boot + starttime 是真实创建时间的下界；反过来先读 uptime 会得到偏晚的上界，
    // 把退出前就存在的成员误判为退出后创建（PID 复用）。相比 /proc/stat btime 也避免秒级误差。
    const wallNowMs = Date.now();
    const uptime = readFileSync("/proc/uptime", "utf8").trim().split(/\s+/)[0];
    const uptimeSeconds = Number(uptime);
    if (!Number.isFinite(uptimeSeconds) || uptimeSeconds < 0) return undefined;
    return wallNowMs - uptimeSeconds * 1_000;
  } catch {
    return undefined;
  }
}

function listLinuxProcessGroupMembers(pgid: number): ProcessGroupMemberCreation[] | undefined {
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return undefined;
  }
  const bootEpochMs = readLinuxBootEpochMs();
  const members: ProcessGroupMemberCreation[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${entry}/stat`, "utf8");
    } catch {
      // 进程在读 /proc 期间退出属于正常竞态，跳过即可。
      continue;
    }
    const commandEnd = stat.lastIndexOf(")");
    if (commandEnd < 0) continue;
    const fields = stat
      .slice(commandEnd + 2)
      .trim()
      .split(/\s+/);
    // fields[0]=state，fields[2]=pgrp，fields[19]=starttime（field 22）。
    if (Number(fields[2]) !== pgid) continue;
    const startTicks = Number(fields[19]);
    const pid = Number(entry);
    const createdAtMs =
      bootEpochMs !== undefined && Number.isFinite(startTicks) && startTicks >= 0
        ? bootEpochMs + (startTicks * 1_000) / LINUX_CLOCK_TICKS_PER_SECOND
        : undefined;
    members.push({ pid, createdAtMs, precisionMs: LINUX_START_TIME_PRECISION_MS });
  }
  return members;
}

function listDarwinProcessGroupMembers(
  pgid: number,
  logger?: PlatformIsolationPortOptions["logger"],
): ProcessGroupMemberCreation[] | undefined {
  const snapshot = captureProcessGroupSnapshot(pgid, {
    log: {
      warn: (_traceId, ...args) => {
        logger?.warn?.("统筹：查询隔离执行进程组成员失败", args);
      },
    },
  });
  if (!snapshot) return undefined;
  return snapshot.identities.map((identity) => {
    const startTime = identity.startTime;
    const lstart = startTime ? startTime.split("|command:")[0] : undefined;
    const parsed = lstart ? Date.parse(lstart) : Number.NaN;
    return {
      pid: identity.pid,
      createdAtMs: Number.isFinite(parsed) ? parsed : undefined,
      precisionMs: DARWIN_START_TIME_PRECISION_MS,
    };
  });
}

function resolveProcessGroupOwnership(
  pgid: number,
  exitedAtMs: number,
  platform: NodeJS.Platform | string,
  logger?: PlatformIsolationPortOptions["logger"],
): ProcessGroupOwnership {
  const members =
    platform === "linux"
      ? listLinuxProcessGroupMembers(pgid)
      : platform === "darwin"
        ? listDarwinProcessGroupMembers(pgid, logger)
        : undefined;
  if (!members) return "unknown";
  return evaluateProcessGroupOwnership(members, exitedAtMs);
}

export interface FinalizeExitedProcessTreeDeps {
  /** 测试可注入进程组存活探测；生产使用 process.kill(-pgid, 0)。 */
  isGroupAlive?: (pgid: number) => boolean;
  /** 测试可注入进程树终止实现；生产使用 terminateProcessTreeAndWait。 */
  terminateTree?: typeof terminateProcessTreeAndWait;
  /**
   * 测试可注入进程组归属校验；生产按成员创建时间判断 PGID 是否已被复用。
   * 只有明确 owned 才允许终止，reused 视为原进程组已退出，unknown 保守不终止。
   */
  resolveGroupOwnership?: (pgid: number, exitedAtMs: number) => ProcessGroupOwnership;
  /** 测试可注入时钟；默认 Date.now。 */
  now?: () => number;
}

/**
 * 子进程退出后的进程树收口：macOS sandbox-exec 没有 PID namespace，根进程退出时组内后代可能仍存活。
 * 认领进程组前必须先做创建时间归属校验（避免 PID 被回收复用后误杀无关进程组）：
 * - 组已不存在或被判定复用 → 原进程组已结束，直接返回 true；
 * - 归属无法判定 → 不终止也不报成功，返回 false；
 * - 明确归本次执行 → 终止并复查，确认无残留才返回 true。
 */
export async function finalizeExitedProcessTree(
  input: {
    platform: NodeJS.Platform | string;
    child: ChildProcess;
    logger?: PlatformIsolationPortOptions["logger"];
    /** 子进程退出被观察到的时间（epoch ms），用于识别 PGID 复用；缺省按当前时间。 */
    exitedAtMs?: number;
  },
  deps: FinalizeExitedProcessTreeDeps = {},
): Promise<boolean> {
  if (input.platform === "win32" || !input.child.pid) return true;
  const pgid = input.child.pid;
  const exitedAtMs = input.exitedAtMs ?? (deps.now ?? (() => Date.now()))();
  const isGroupAlive = deps.isGroupAlive ?? isPosixProcessGroupAlive;
  const terminateTree = deps.terminateTree ?? terminateProcessTreeAndWait;
  const resolveOwnership =
    deps.resolveGroupOwnership ??
    ((groupPid: number, exitedAt: number) =>
      resolveProcessGroupOwnership(groupPid, exitedAt, input.platform, input.logger));

  const inspectGroup = (): "gone" | "owned" | "unknown" => {
    if (!isGroupAlive(pgid)) return "gone";
    const ownership = resolveOwnership(pgid, exitedAtMs);
    if (ownership === "owned") return "owned";
    if (ownership === "reused") {
      input.logger?.warn?.("统筹：隔离执行退出后进程组已被 PID 复用，跳过终止", {
        pgid,
        exitedAtMs,
      });
      // 原进程组成员已全部退出，PGID 才可能被复用；新组与本子树无关。
      return "gone";
    }
    // 修复原因：归属无法判定时先复测存活。成员枚举为空（存活探测与枚举之间进程刚好退出）
    // 等竞态会得到 unknown，但此时进程组其实已经消失，直接判 unknown 会误报 processTreeExited=false。
    if (!isGroupAlive(pgid)) return "gone";
    input.logger?.warn?.("统筹：无法确认隔离执行残留进程组归属，跳过终止", { pgid, exitedAtMs });
    return "unknown";
  };

  const initial = inspectGroup();
  if (initial === "gone") return true;
  if (initial === "unknown") return false;
  try {
    const termination = await terminateTree(input.child, {
      ownedProcessGroupId: pgid,
      forceAfterMs: 1_000,
      log: {
        warn: (_traceId, ...args) => {
          input.logger?.warn?.("统筹：隔离执行退出后进程树清理告警", args);
        },
      },
    });
    return termination.remainingPids.length === 0 && inspectGroup() === "gone";
  } catch (error) {
    input.logger?.warn?.("统筹：隔离执行退出后终止残留进程树失败", error);
    return inspectGroup() === "gone";
  }
}

/**
 * 默认平台隔离端口：Linux bwrap / macOS sandbox-exec，其余平台（含 Windows）明确不可用。
 * argv 数组直接传给 spawn（不经 shell），等待整棵进程树结束后才 resolve。
 */
export function createPlatformIsolationPort(
  options: PlatformIsolationPortOptions = {},
): CoordinationExecutionIsolationPort {
  const platform = options.platform ?? process.platform;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const now = options.now ?? (() => Date.now());
  const isGroupAlive = options.isGroupAlive ?? isPosixProcessGroupAlive;
  const resolveOwnership =
    options.processTreeDeps?.resolveGroupOwnership ??
    ((pgid: number, exitedAtMs: number) =>
      resolveProcessGroupOwnership(pgid, exitedAtMs, platform, options.logger));
  // processTreeExited=false 的执行登记，供 reconcile 事后复查进程组；确认结束或判定复用后移除。
  const unexitedRuns = new Map<string, { pgid: number; exitedAtMs?: number }>();

  return {
    async probe() {
      if (platform === "linux") return probeLinuxBwrap();
      if (platform === "darwin") return probeMacSandboxExec();
      return { available: false, reason: "no_platform_isolation" };
    },

    async reconcile(input) {
      const entry = unexitedRuns.get(input.runToken);
      if (!entry) return "unknown";
      if (platform === "win32" || !isGroupAlive(entry.pgid)) {
        unexitedRuns.delete(input.runToken);
        return "exited";
      }
      if (entry.exitedAtMs === undefined) return "unknown";
      const ownership = resolveOwnership(entry.pgid, entry.exitedAtMs);
      if (ownership === "owned") return "still_running";
      if (ownership === "reused") {
        unexitedRuns.delete(input.runToken);
        return "exited";
      }
      return "unknown";
    },

    async run(input) {
      const startedAt = now();
      const runToken = randomUUID();
      const kind = platformKind(platform);
      if (!kind) {
        return {
          status: "spawn_failed",
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: "no_platform_isolation",
          processTreeExited: true,
          startedAt,
          finishedAt: now(),
          runToken,
        };
      }
      if (input.signal?.aborted) {
        return {
          status: "cancelled",
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: "",
          processTreeExited: true,
          startedAt,
          finishedAt: now(),
          runToken,
        };
      }

      const command = kind === "bwrap" ? "bwrap" : "sandbox-exec";
      const args =
        kind === "bwrap"
          ? buildBwrapArgs(input)
          : ["-p", buildSandboxExecProfile(input), ...input.argv];
      const env = input.env ? { ...process.env, ...input.env } : process.env;
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(command, args, {
          cwd: input.cwd,
          env,
          shell: false,
          detached: platform !== "win32",
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        return {
          status: "spawn_failed",
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: error instanceof Error ? error.message : String(error),
          processTreeExited: true,
          startedAt,
          finishedAt: now(),
          runToken,
        };
      }

      let stdout = "";
      let stderr = "";
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const appendChunk = (current: string, bytes: number, chunk: Buffer): [string, number] => {
        if (bytes >= maxOutputBytes) return [current, bytes];
        const remaining = maxOutputBytes - bytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        return [current + slice.toString("utf8"), bytes + slice.length];
      };
      child.stdout?.on("data", (chunk: Buffer) => {
        [stdout, stdoutBytes] = appendChunk(stdout, stdoutBytes, chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        [stderr, stderrBytes] = appendChunk(stderr, stderrBytes, chunk);
      });

      // 记录子进程退出被观察到的时刻：进程组复用校验以它为界，晚于它创建的成员一定不属于本次执行。
      let exitObservedAtMs: number | undefined;
      child.once("exit", () => {
        exitObservedAtMs ??= now();
      });
      const spawnDone = new Promise<
        | { kind: "close"; code: number | null; signal: string | null }
        | { kind: "error"; error: Error }
      >((resolve) => {
        let settled = false;
        child.once("close", (code, signal) => {
          if (settled) return;
          settled = true;
          exitObservedAtMs ??= now();
          resolve({ kind: "close", code, signal: signal ?? null });
        });
        child.once("error", (error) => {
          if (settled) return;
          settled = true;
          resolve({ kind: "error", error });
        });
      });

      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let abortHandler: (() => void) | null = null;
      const controlPromise = new Promise<"timeout" | "cancelled">((resolve) => {
        timeoutHandle = setTimeout(() => resolve("timeout"), Math.max(1, input.timeoutMs));
        abortHandler = () => resolve("cancelled");
        input.signal?.addEventListener("abort", abortHandler, { once: true });
      });

      const first = await Promise.race([spawnDone, controlPromise]);
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (abortHandler) input.signal?.removeEventListener("abort", abortHandler);

      if (first === "timeout" || first === "cancelled") {
        if (child.pid && exitObservedAtMs === undefined) {
          // 子进程仍存活（PID 尚未释放，进程组必然属于本次执行）：先终止整棵树。
          // 若子进程在超时/取消前已退出，则跳过这一步，直接走下方带创建时间校验的统一复查，
          // 避免对可能已被复用的裸 PGID 发起终止。
          try {
            await terminateProcessTreeAndWait(child, {
              ...(platform !== "win32" ? { ownedProcessGroupId: child.pid } : {}),
              forceAfterMs: 1_000,
              log: {
                warn: (_traceId, ...args) => {
                  options.logger?.warn?.("统筹：隔离执行进程树清理告警", args);
                },
              },
            });
          } catch (error) {
            options.logger?.warn?.("统筹：终止隔离执行进程树失败", error);
          }
        }
        // 终止完成后再等 close 收敛输出；已关闭时 spawnDone 立即在微任务返回。
        await Promise.race([
          spawnDone,
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 1_000);
            timer.unref?.();
          }),
        ]);
        // 统一进程组复查：与正常退出路径共用同一套归属校验与终止后复查。
        // 缺少可靠退出时间时只做只读探测（不认领、不终止），宁可报未确认也不误杀复用组。
        let processTreeExited = true;
        if (child.pid && platform !== "win32") {
          if (exitObservedAtMs === undefined) {
            processTreeExited = !(options.isGroupAlive ?? isPosixProcessGroupAlive)(child.pid);
          } else {
            processTreeExited = await finalizeExitedProcessTree(
              {
                platform,
                child,
                exitedAtMs: exitObservedAtMs,
                ...(options.logger ? { logger: options.logger } : {}),
              },
              options.processTreeDeps,
            );
          }
        }
        if (!processTreeExited && child.pid && platform !== "win32") {
          unexitedRuns.set(runToken, { pgid: child.pid, exitedAtMs: exitObservedAtMs });
        }
        return {
          status: first === "timeout" ? "timed_out" : "cancelled",
          exitCode: child.exitCode ?? null,
          signal: child.signalCode ?? null,
          stdout,
          stderr,
          processTreeExited,
          startedAt,
          finishedAt: now(),
          runToken,
        };
      }

      if (first.kind === "error") {
        return {
          status: "spawn_failed",
          exitCode: null,
          signal: null,
          stdout,
          stderr: stderr || first.error.message,
          processTreeExited: true,
          startedAt,
          finishedAt: now(),
          runToken,
        };
      }

      // 正常退出也要探测进程组是否仍有残留：sandbox-exec 等无 PID namespace 的场景
      // 根进程退出不代表整棵进程树结束，仍存活则先校验归属再终止并复查决定 processTreeExited。
      const exitedAtMs = exitObservedAtMs ?? now();
      const processTreeExited = await finalizeExitedProcessTree(
        {
          platform,
          child,
          exitedAtMs,
          ...(options.logger ? { logger: options.logger } : {}),
        },
        options.processTreeDeps,
      );
      if (!processTreeExited && child.pid && platform !== "win32") {
        unexitedRuns.set(runToken, { pgid: child.pid, exitedAtMs });
      }
      return {
        status: "exited",
        exitCode: first.code,
        signal: first.signal,
        stdout,
        stderr,
        processTreeExited,
        startedAt,
        finishedAt: now(),
        runToken,
      };
    },
  };
}
