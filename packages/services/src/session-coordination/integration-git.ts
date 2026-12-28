import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { CoordinationError } from "#src/session-coordination/errors.js";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 120_000;

interface GitCommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

async function git(args: string[], cwd?: string): Promise<GitCommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", ["--no-pager", ...args], {
      ...(cwd ? { cwd } : {}),
      timeout: GIT_TIMEOUT_MS,
      shell: false,
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "echo",
      },
    });
    return { ok: true, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  } catch (error) {
    const detail = error as { stdout?: unknown; stderr?: unknown };
    return {
      ok: false,
      stdout: String(detail.stdout ?? ""),
      stderr: String(detail.stderr ?? ""),
    };
  }
}

export interface IntegrationGitSourceInfo {
  repoRoot: string;
  targetBranch: string;
  baseCommit: string;
}

/** 读取目标仓库当前分支与基线提交；非 Git 工作区返回 null。 */
export async function resolveIntegrationGitSource(
  workspacePath: string,
): Promise<IntegrationGitSourceInfo | null> {
  const inside = await git(["-C", workspacePath, "rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout.trim() !== "true") return null;
  const [root, branch, head] = await Promise.all([
    git(["-C", workspacePath, "rev-parse", "--show-toplevel"]),
    git(["-C", workspacePath, "rev-parse", "--abbrev-ref", "HEAD"]),
    git(["-C", workspacePath, "rev-parse", "HEAD"]),
  ]);
  if (!root.ok || !branch.ok || !head.ok) return null;
  const baseCommit = head.stdout.trim();
  if (!baseCommit) return null;
  return {
    repoRoot: root.stdout.trim(),
    targetBranch: branch.stdout.trim() || "HEAD",
    baseCommit,
  };
}

export async function resolveGitCommit(cwd: string, ref: string): Promise<string | null> {
  const result = await git(["-C", cwd, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (!result.ok) return null;
  const commit = result.stdout.trim();
  return commit || null;
}

async function commitExistsInRepo(cwd: string, commit: string): Promise<boolean> {
  const result = await git(["-C", cwd, "cat-file", "-e", `${commit}^{commit}`]);
  return result.ok;
}

function isDefinedPath(value: string | null | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * 解析成员交付提交：优先成员 worktree 的 HEAD，其次登记分支；缺失时只按登记的
 * worktree/分支执行 `git fetch --no-tags`，仍取不到返回 null，不猜分支也不回退旧提交。
 */
export async function resolveMemberDeliveryCommit(input: {
  sourceRepoPath: string;
  branchName: string | null;
  worktreePath: string | null;
}): Promise<{ commit: string | null; branchName: string | null }> {
  const { sourceRepoPath, branchName, worktreePath } = input;
  let candidate: string | null = null;
  if (isDefinedPath(worktreePath)) {
    candidate = await resolveGitCommit(worktreePath, "HEAD");
  }
  if (!candidate && isDefinedPath(branchName)) {
    candidate =
      (await resolveGitCommit(sourceRepoPath, `refs/heads/${branchName}`)) ??
      (await resolveGitCommit(sourceRepoPath, branchName));
  }
  if (candidate && (await commitExistsInRepo(sourceRepoPath, candidate))) {
    return { commit: candidate, branchName: branchName ?? null };
  }

  if (isDefinedPath(worktreePath)) {
    const ref = isDefinedPath(branchName) ? `refs/heads/${branchName}` : "HEAD";
    const fetched = await git(["-C", sourceRepoPath, "fetch", "--no-tags", worktreePath, ref]);
    if (fetched.ok) {
      const fetchedCommit = await resolveGitCommit(sourceRepoPath, "FETCH_HEAD");
      if (fetchedCommit && (await commitExistsInRepo(sourceRepoPath, fetchedCommit))) {
        return { commit: fetchedCommit, branchName: branchName ?? null };
      }
    }
  }
  if (isDefinedPath(branchName)) {
    const ref = `refs/heads/${branchName}`;
    const fetched = await git(["-C", sourceRepoPath, "fetch", "--no-tags", "origin", ref]);
    if (fetched.ok) {
      const fetchedCommit =
        (await resolveGitCommit(sourceRepoPath, ref)) ??
        (await resolveGitCommit(sourceRepoPath, "FETCH_HEAD"));
      if (fetchedCommit && (await commitExistsInRepo(sourceRepoPath, fetchedCommit))) {
        return { commit: fetchedCommit, branchName };
      }
    }
  }
  return { commit: null, branchName: branchName ?? null };
}

export interface IntegrationConflictScene {
  conflictPaths: string[];
  mergeHead: boolean;
}

/** 读取受管副本当前冲突现场：未合并路径与 MERGE_HEAD 是否存在。 */
export async function inspectIntegrationConflict(
  workspacePath: string,
): Promise<IntegrationConflictScene> {
  const diff = await git(["-C", workspacePath, "diff", "--name-only", "--diff-filter=U"]);
  const conflictPaths = diff.ok
    ? [
        ...new Set(
          diff.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0),
        ),
      ].sort()
    : [];
  const mergeHead = await git(["-C", workspacePath, "rev-parse", "-q", "--verify", "MERGE_HEAD"]);
  return { conflictPaths, mergeHead: mergeHead.ok && mergeHead.stdout.trim().length > 0 };
}

export async function isGitAncestor(
  workspacePath: string,
  ancestor: string,
  descendant = "HEAD",
): Promise<boolean> {
  const result = await git([
    "-C",
    workspacePath,
    "merge-base",
    "--is-ancestor",
    ancestor,
    descendant,
  ]);
  return result.ok;
}

/** 候选验证前把受管副本重置到候选提交；保留被忽略文件（如 .zcode 门禁配置）。 */
export async function resetIntegrationWorkspaceToCandidate(
  workspacePath: string,
  candidateCommit: string,
): Promise<void> {
  if (!(await resolveGitCommit(workspacePath, candidateCommit))) {
    throw new CoordinationError("conflict", "候选提交在受管副本中不可解析");
  }
  const reset = await git(["-C", workspacePath, "reset", "--hard", candidateCommit]);
  if (!reset.ok) {
    throw new CoordinationError("conflict", "受管副本重置到候选提交失败");
  }
  const clean = await git(["-C", workspacePath, "clean", "-fd"]);
  if (!clean.ok) {
    throw new CoordinationError("conflict", "清理受管副本未跟踪文件失败");
  }
  const head = await resolveGitCommit(workspacePath, "HEAD");
  if (head !== candidateCommit) {
    throw new CoordinationError("conflict", "受管副本未切换到候选提交");
  }
}

/** 列出单个提交改动的文件（仓库相对路径，正斜杠，已排序去重）。 */
export async function listCommitChangedFiles(
  workspacePath: string,
  commit: string,
): Promise<string[]> {
  const result = await git([
    "-C",
    workspacePath,
    "diff-tree",
    "--no-commit-id",
    "--name-only",
    "-r",
    "--root",
    commit,
  ]);
  if (!result.ok) return [];
  return [
    ...new Set(
      result.stdout
        .split(/\r?\n/)
        .map((line) => line.trim().replace(/\\/g, "/"))
        .filter((line) => line.length > 0),
    ),
  ].sort();
}

async function ensureManagedGitIdentity(workspacePath: string): Promise<void> {
  const name = await git(["-C", workspacePath, "config", "--get", "user.name"]);
  if (!name.ok || !name.stdout.trim()) {
    await git(["-C", workspacePath, "config", "user.name", "ZCode Roundtable"]);
  }
  const email = await git(["-C", workspacePath, "config", "--get", "user.email"]);
  if (!email.ok || !email.stdout.trim()) {
    await git(["-C", workspacePath, "config", "user.email", "roundtable@zcode.local"]);
  }
}

export async function ensureManagedWorkspaceIdentity(workspacePath: string): Promise<void> {
  await ensureManagedGitIdentity(workspacePath);
}

// ── D3 落地前置条件与目标仓库回读 ──

export type LandingTargetFailureReason =
  | "not_git"
  | "target_branch_missing"
  | "target_busy"
  | "dirty_worktree"
  | "untracked_conflict"
  | "ignored_conflict"
  | "baseline_changed"
  | "non_fast_forward"
  | "commit_missing"
  | "isolation_unavailable";

export interface LandingTargetInspection {
  ok: boolean;
  reason?: LandingTargetFailureReason;
  summary?: string;
  repoRoot?: string;
  changedFiles?: string[];
}

export async function readGitBranchName(repoRoot: string): Promise<string | null> {
  const result = await git(["-C", repoRoot, "rev-parse", "--abbrev-ref", "HEAD"]);
  if (!result.ok) return null;
  const branch = result.stdout.trim();
  return branch || null;
}

async function fsPathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function gitDirOf(repoRoot: string): Promise<string | null> {
  const result = await git(["-C", repoRoot, "rev-parse", "--git-dir"]);
  if (!result.ok) return null;
  const raw = result.stdout.trim();
  if (!raw) return null;
  return path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
}

/** 目标仓库状态快照：分支、HEAD、未提交改动、锁文件、候选改动文件相对基线的祖先关系。 */
export async function inspectLandingTarget(input: {
  repoRoot: string;
  targetBranch: string;
  expectedBaseCommit: string;
  candidateCommit: string;
  leaderWorkspacePath: string;
}): Promise<LandingTargetInspection> {
  const { repoRoot, expectedBaseCommit, candidateCommit, leaderWorkspacePath } = input;
  const branch = await readGitBranchName(repoRoot);
  if (!branch || (input.targetBranch !== "HEAD" && branch !== input.targetBranch)) {
    return { ok: false, reason: "target_branch_missing", summary: "目标分支与计划记录不一致" };
  }
  const gitDir = await gitDirOf(repoRoot);
  if (!gitDir) return { ok: false, reason: "not_git", summary: "无法读取目标仓库 Git 目录" };
  for (const lock of ["index.lock", "HEAD.lock"]) {
    if (await fsPathExists(path.join(gitDir, lock))) {
      return { ok: false, reason: "target_busy", summary: `目标仓库存在 ${lock}，暂不能落地` };
    }
  }
  const head = await resolveGitCommit(repoRoot, "HEAD");
  if (!head) return { ok: false, reason: "not_git", summary: "目标仓库没有可读取的 HEAD" };
  if (head !== expectedBaseCommit) {
    return {
      ok: false,
      reason: "baseline_changed",
      summary: "目标分支基线已前移，旧授权与候选不能继续落地",
    };
  }
  const status = await git(["-C", repoRoot, "status", "--porcelain", "--untracked-files=no"]);
  if (!status.ok) {
    return { ok: false, reason: "not_git", summary: "无法读取目标工作树状态" };
  }
  if (status.stdout.trim().length > 0) {
    return { ok: false, reason: "dirty_worktree", summary: "目标工作树存在未提交改动，不能落地" };
  }
  if (!(await resolveGitCommit(leaderWorkspacePath, candidateCommit))) {
    return { ok: false, reason: "commit_missing", summary: "候选提交在受管副本中不可解析" };
  }
  if (!(await isGitAncestor(leaderWorkspacePath, expectedBaseCommit, candidateCommit))) {
    return {
      ok: false,
      reason: "non_fast_forward",
      summary: "目标基线不是候选提交的祖先，无法快进落地",
    };
  }
  const diff = await git([
    "-C",
    leaderWorkspacePath,
    "diff",
    "--name-only",
    "--no-renames",
    expectedBaseCommit,
    candidateCommit,
  ]);
  if (!diff.ok) {
    return { ok: false, reason: "isolation_unavailable", summary: "无法计算候选改动文件集合" };
  }
  const changedFiles = diff.stdout
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\\/g, "/"))
    .filter((line) => line.length > 0)
    .sort();
  for (const file of changedFiles) {
    const tracked = await git(["-C", repoRoot, "ls-files", "--error-unmatch", "--", file]);
    if (tracked.ok) continue;
    if (!(await fsPathExists(path.join(repoRoot, file)))) continue;
    const ignored = await git(["-C", repoRoot, "check-ignore", "-q", "--", file]);
    if (ignored.ok) {
      return {
        ok: false,
        reason: "ignored_conflict",
        summary: `候选新增文件 ${file} 与目标仓库被忽略文件同名`,
      };
    }
    return {
      ok: false,
      reason: "untracked_conflict",
      summary: `候选新增文件 ${file} 与目标仓库未跟踪文件同名`,
    };
  }
  return { ok: true, repoRoot, changedFiles };
}

/** 把候选提交取到目标仓库（只取对象，不改目标分支引用）。 */
export async function ensureCommitAvailableInTarget(input: {
  targetRepoRoot: string;
  sourceRepoPath: string;
  commit: string;
}): Promise<boolean> {
  const { targetRepoRoot, sourceRepoPath, commit } = input;
  if (await commitExistsInRepo(targetRepoRoot, commit)) return true;
  await git(["-C", targetRepoRoot, "fetch", "--no-tags", sourceRepoPath, "HEAD"]);
  if (await commitExistsInRepo(targetRepoRoot, commit)) return true;
  await git(["-C", targetRepoRoot, "fetch", "--no-tags", sourceRepoPath, commit]);
  return commitExistsInRepo(targetRepoRoot, commit);
}

/** 复核并收口受管副本内的冲突处理：无未合并路径、必要时提交 merge，确认输入提交已进入 HEAD。 */
export async function concludeIntegrationConflictResolution(input: {
  workspacePath: string;
  inputCommit: string;
}): Promise<string> {
  const { workspacePath, inputCommit } = input;
  const scene = await inspectIntegrationConflict(workspacePath);
  if (scene.conflictPaths.length > 0) {
    throw new CoordinationError("conflict", `仍存在未合并文件：${scene.conflictPaths.join(", ")}`);
  }
  if (scene.mergeHead) {
    await ensureManagedGitIdentity(workspacePath);
    const added = await git(["-C", workspacePath, "add", "-A"]);
    if (!added.ok) {
      throw new CoordinationError("conflict", "暂存冲突处理结果失败");
    }
    const committed = await git([
      "-C",
      workspacePath,
      "-c",
      "core.editor=true",
      "commit",
      "--no-edit",
    ]);
    if (!committed.ok) {
      throw new CoordinationError("conflict", "提交冲突处理结果失败，请检查工作树后重试");
    }
  } else {
    const status = await git(["-C", workspacePath, "status", "--porcelain"]);
    if (!status.ok) {
      throw new CoordinationError("conflict", "无法读取受管副本状态");
    }
    if (status.stdout.trim().length > 0) {
      throw new CoordinationError("conflict", "受管副本存在未提交改动，请先提交后再复核");
    }
  }
  const included = await isGitAncestor(workspacePath, inputCommit, "HEAD");
  if (!included) {
    throw new CoordinationError("conflict", "合并结果尚未包含该输入提交");
  }
  const head = await resolveGitCommit(workspacePath, "HEAD");
  if (!head) throw new CoordinationError("conflict", "无法读取合并后的提交");
  return head;
}
