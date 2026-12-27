import { execFile } from "node:child_process";
import { mkdir, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { CoordinationError } from "#src/session-coordination/errors.js";
import { isSafeRelativeWorkOrderCwd } from "#src/session-coordination/execution-contracts.js";
import {
  coordinationSha256Hex,
  type CoordinationGroupRow,
  type CoordinationLeaderWorkspaceRow,
  type CoordinationRepo,
} from "#src/session-coordination/repo.js";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 120_000;

async function runGit(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await execFileAsync("git", ["--no-pager", ...args], {
    ...(cwd ? { cwd } : {}),
    timeout: GIT_TIMEOUT_MS,
    shell: false,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "echo",
    },
  });
  return String(stdout ?? "");
}

function isPathInside(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * 受管副本根：`<root>/<groupHash>/repo`。
 * 路径由 Host 按 groupId 派生，模型没有填写入口，避免指向项目主目录或成员活跃目录。
 */
export function leaderWorkspacePathFor(
  leaderWorkspaceRoot: string,
  groupId: string,
): { groupDir: string; workspacePath: string } {
  const root = path.resolve(leaderWorkspaceRoot);
  const groupDir = path.join(root, coordinationSha256Hex(`group:${groupId}`).slice(0, 32));
  const workspacePath = path.join(groupDir, "repo");
  if (!isPathInside(root, workspacePath)) {
    throw new CoordinationError("unavailable", "受管副本路径越界，拒绝创建");
  }
  return { groupDir, workspacePath };
}

/** 校验工单 cwd 落在受管副本内；已存在路径额外做 realpath 校验，防符号链接逃逸。 */
export async function resolveCwdInsideLeaderWorkspace(
  leaderWorkspacePath: string,
  relativeCwd: string,
): Promise<string> {
  if (!isSafeRelativeWorkOrderCwd(relativeCwd)) {
    throw new CoordinationError("conflict", "cwd 必须解析在受管副本内");
  }
  const resolved = path.resolve(leaderWorkspacePath, relativeCwd);
  if (!isPathInside(leaderWorkspacePath, resolved)) {
    throw new CoordinationError("conflict", "cwd 必须解析在受管副本内");
  }
  let realRoot = path.resolve(leaderWorkspacePath);
  let realTarget = resolved;
  try {
    realRoot = await realpath(leaderWorkspacePath);
  } catch {
    // 副本根尚未创建时由 ensureLeaderWorkspace 负责报错，这里保留词法校验结果。
  }
  try {
    realTarget = await realpath(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  if (!isPathInside(realRoot, realTarget)) {
    throw new CoordinationError("conflict", "cwd 必须解析在受管副本内");
  }
  return resolved;
}

export interface CoordinationLeaderWorkspaceManagerOptions {
  repo: CoordinationRepo;
  /** 受管副本根目录；未配置时受管副本 / 工单执行均按 unavailable 返回。 */
  leaderWorkspaceRoot?: string;
  now?: () => number;
  logger?: { warn?(message: string, data?: unknown): void };
}

export interface CoordinationLeaderWorkspaceManager {
  getLeaderWorkspace(groupId: string): Promise<CoordinationLeaderWorkspaceRow | null>;
  ensureLeaderWorkspace(group: CoordinationGroupRow): Promise<CoordinationLeaderWorkspaceRow>;
  refreshLeaderWorkspace(
    group: CoordinationGroupRow,
    options?: { expectedBaseCommit?: string; force?: boolean },
  ): Promise<{ workspace: CoordinationLeaderWorkspaceRow; previousBaseCommit: string | null }>;
}

/** 每桌独立 git clone 副本的唯一创建者；同一 group 并发请求共享同一次克隆。 */
export function createLeaderWorkspaceManager(
  options: CoordinationLeaderWorkspaceManagerOptions,
): CoordinationLeaderWorkspaceManager {
  const now = options.now ?? (() => Date.now());
  const inFlight = new Map<string, Promise<unknown>>();

  function runShared<T>(groupId: string, work: () => Promise<T>): Promise<T> {
    const existingFlight = inFlight.get(groupId);
    if (existingFlight) return existingFlight as Promise<T>;
    const flight = work().finally(() => {
      if (inFlight.get(groupId) === flight) inFlight.delete(groupId);
    });
    inFlight.set(groupId, flight);
    return flight;
  }

  async function resolveSourceRepo(
    group: CoordinationGroupRow,
    expectedBaseCommit?: string,
  ): Promise<{ repoRoot: string; baseCommit: string }> {
    try {
      const inside = (
        await runGit(["-C", group.workspacePath, "rev-parse", "--is-inside-work-tree"])
      ).trim();
      if (inside !== "true") throw new Error("not a git work tree");
      const repoRoot = (
        await runGit(["-C", group.workspacePath, "rev-parse", "--show-toplevel"])
      ).trim();
      const baseCommit = expectedBaseCommit
        ? (
            await runGit([
              "-C",
              group.workspacePath,
              "rev-parse",
              "--verify",
              `${expectedBaseCommit}^{commit}`,
            ])
          ).trim()
        : (await runGit(["-C", group.workspacePath, "rev-parse", "HEAD"])).trim();
      return { repoRoot, baseCommit };
    } catch {
      throw new CoordinationError(
        "unavailable",
        "项目工作区不是可读取的 Git 仓库，不能创建受管副本",
      );
    }
  }

  async function cloneAtCommit(input: {
    group: CoordinationGroupRow;
    groupDir: string;
    workspacePath: string;
    repoRoot: string;
    baseCommit: string;
    failureMessage: string;
  }): Promise<CoordinationLeaderWorkspaceRow> {
    const { group, groupDir, workspacePath, repoRoot, baseCommit } = input;
    try {
      await mkdir(groupDir, { recursive: true });
      // 半成品目录先清理，保证失败后不留下可被误用的副本。
      await rm(workspacePath, { recursive: true, force: true });
      await runGit(["clone", "--no-hardlinks", group.workspacePath, workspacePath]);
      let head = (await runGit(["-C", workspacePath, "rev-parse", "HEAD"])).trim();
      if (head !== baseCommit) {
        try {
          await runGit([
            "-C",
            workspacePath,
            "-c",
            "advice.detachedHead=false",
            "checkout",
            "--detach",
            baseCommit,
          ]);
          head = (await runGit(["-C", workspacePath, "rev-parse", "HEAD"])).trim();
        } catch {
          // 源仓库 HEAD 可能是未挂在分支上的提交，再尝试按提交拉取一次。
          await runGit(["-C", workspacePath, "fetch", "origin", baseCommit]);
          await runGit([
            "-C",
            workspacePath,
            "-c",
            "advice.detachedHead=false",
            "checkout",
            "--detach",
            "FETCH_HEAD",
          ]);
          head = (await runGit(["-C", workspacePath, "rev-parse", "HEAD"])).trim();
        }
      }
      if (head !== baseCommit) throw new Error("base commit mismatch");
      return await options.repo.upsertLeaderWorkspace({
        groupId: group.groupId,
        workspaceKey: group.workspaceKey,
        workspacePath: group.workspacePath,
        repoRoot,
        leaderWorkspacePath: workspacePath,
        baseCommit,
        status: "ready",
        now: now(),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      options.logger?.warn?.("统筹：创建受管副本失败", { groupId: group.groupId, reason });
      try {
        await rm(workspacePath, { recursive: true, force: true });
      } catch {
        // 清理残留失败不覆盖原始错误。
      }
      throw new CoordinationError("unavailable", input.failureMessage);
    }
  }

  async function ensureInternal(
    group: CoordinationGroupRow,
  ): Promise<CoordinationLeaderWorkspaceRow> {
    const root = options.leaderWorkspaceRoot?.trim();
    if (!root) {
      throw new CoordinationError("unavailable", "当前环境未开启隔离执行，只能协调");
    }
    const { groupDir, workspacePath } = leaderWorkspacePathFor(root, group.groupId);
    const existing = await options.repo.getLeaderWorkspace(group.groupId);
    const directoryExists = await pathExists(workspacePath);
    if (
      existing &&
      existing.status === "ready" &&
      existing.leaderWorkspacePath === workspacePath &&
      directoryExists
    ) {
      return existing;
    }
    if (existing && !directoryExists) {
      await options.repo.setLeaderWorkspaceStatus(group.groupId, "missing", now());
    }
    const { repoRoot, baseCommit } = await resolveSourceRepo(group);
    return cloneAtCommit({
      group,
      groupDir,
      workspacePath,
      repoRoot,
      baseCommit,
      failureMessage: "创建受管副本失败，请检查项目仓库状态后重试",
    });
  }

  async function refreshInternal(
    group: CoordinationGroupRow,
    refreshOptions?: { expectedBaseCommit?: string; force?: boolean },
  ): Promise<{ workspace: CoordinationLeaderWorkspaceRow; previousBaseCommit: string | null }> {
    const root = options.leaderWorkspaceRoot?.trim();
    if (!root) {
      throw new CoordinationError("unavailable", "当前环境未开启隔离执行，只能协调");
    }
    const { groupDir, workspacePath } = leaderWorkspacePathFor(root, group.groupId);
    const { repoRoot, baseCommit } = await resolveSourceRepo(
      group,
      refreshOptions?.expectedBaseCommit,
    );
    const existing = await options.repo.getLeaderWorkspace(group.groupId);
    const previousBaseCommit = existing?.baseCommit ?? null;
    if (
      !refreshOptions?.force &&
      existing &&
      existing.status === "ready" &&
      existing.leaderWorkspacePath === workspacePath &&
      existing.baseCommit === baseCommit &&
      (await pathExists(workspacePath))
    ) {
      return { workspace: existing, previousBaseCommit };
    }
    // 失败时 upsert 不会执行，旧记录保持原样；半成品目录由 cloneAtCommit 清理。
    const workspace = await cloneAtCommit({
      group,
      groupDir,
      workspacePath,
      repoRoot,
      baseCommit,
      failureMessage: "刷新受管副本失败，请检查项目仓库状态后重试",
    });
    return { workspace, previousBaseCommit };
  }

  return {
    getLeaderWorkspace(groupId) {
      return options.repo.getLeaderWorkspace(groupId);
    },
    ensureLeaderWorkspace(group) {
      return runShared(group.groupId, () => ensureInternal(group));
    },
    refreshLeaderWorkspace(group, refreshOptions) {
      return runShared(group.groupId, () => refreshInternal(group, refreshOptions));
    },
  };
}
