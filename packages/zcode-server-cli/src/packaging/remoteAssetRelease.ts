import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  access,
  copyFile,
  link,
  mkdir,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  SOURCE_SERVER_RELEASE_DESCRIPTOR_FILE_NAME,
  SOURCE_SERVER_RELEASE_TARGETS,
  sourceServerReleaseDescriptorSchema,
  type SourceServerReleaseTarget,
} from "@zcode/shared";

export { SOURCE_SERVER_RELEASE_DESCRIPTOR_FILE_NAME };
export const SOURCE_SERVER_REMOTE_RELEASE_TARGETS = SOURCE_SERVER_RELEASE_TARGETS;

/** staging 目录名前缀：与正式目录同级（同一文件系统），保证切换是同目录内的原子 rename。 */
const STAGING_DIR_PREFIX = ".staging-";
/** 旧代际备份目录名前缀：切换失败时用于把正式目录改回原名。 */
const PREVIOUS_DIR_SUFFIX = ".previous";

/**
 * staging 目录路径：正式目录的同级兄弟，命名带 pid 与 uuid。
 *
 * 必须唯一：两个 staging 并发时（E2E 的 onPrepare 与本地打包同时跑）若共用固定目录名，
 * 后一个会把前一个的产物删掉。带 pid+uuid 后互不干扰，残留也能被单独识别清理。
 */
export function resolveSourceServerRemoteReleaseStagingDir(versionReleaseDir: string): string {
  return join(
    dirname(versionReleaseDir),
    `${STAGING_DIR_PREFIX}${basename(versionReleaseDir)}-${process.pid}-${randomUUID()}`,
  );
}

/**
 * 清理上一次被强杀（SIGKILL / 任务管理器结束）留下的 staging 残留目录。
 *
 * 残留不影响消费者（它们只读正式目录），但会持续占用磁盘——每个残留目录含约 90MB 起步的
 * 归档副本。清理只针对同版本的 staging 前缀目录，不碰正式目录与其它版本。
 */
export async function cleanupSourceServerRemoteReleaseStagingDirs(
  versionReleaseDir: string,
): Promise<void> {
  const parent = dirname(versionReleaseDir);
  const prefix = `${STAGING_DIR_PREFIX}${basename(versionReleaseDir)}-`;
  let entries: string[];
  try {
    entries = await readdir(parent);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    await rm(join(parent, entry), { force: true, recursive: true }).catch(() => undefined);
  }
}

/**
 * 准备 staging 目录：返回本轮产物的写入位置，**不触碰已发布的资产目录**。
 *
 * Bug 原因（旧行为）：本函数过去在开始时删除已发布 descriptor，等于「先撤销发布凭证、
 * 后重建」。staging 中途失败（磁盘满、tar 中断、进程被杀）时 descriptor 永远不会被写回，
 * 已能用的远端资产被一次失败的构建打成残废，桌面侧直接失去远端连接能力且无自愈路径。
 * 现场实证（2026-12-16）：releases/4.2.0/ 下四个归档齐全且校验通过，descriptor 缺失。
 *
 * 现在改为：本轮产物全部写进 staging 目录，全部就绪后由 publishSourceServerRemoteRelease
 * 一次性原子切换。失败时已发布资产原封不动。
 */
export async function beginSourceServerRemoteReleaseGeneration(options: {
  versionReleaseDir: string;
}): Promise<string> {
  await cleanupSourceServerRemoteReleaseStagingDirs(options.versionReleaseDir);
  const stagingDir = resolveSourceServerRemoteReleaseStagingDir(options.versionReleaseDir);
  await rm(stagingDir, { force: true, recursive: true });
  await mkdir(stagingDir, { recursive: true });
  return stagingDir;
}

/**
 * 把 staging 目录原子切换为正式发布目录。
 *
 * 切换是目录级替换，读者只会看到完整的一代：
 * 1. 正式目录改名让位（`正式目录` → `正式目录.previous-<pid>`）；
 * 2. staging 目录 rename 为正式目录（同目录内的原子操作）；
 * 3. 删除让位出来的旧目录。
 *
 * 失败语义：第 1 步或第 2 步失败时，把 `.previous-<pid>` 改回正式名，
 * 正式目录内容仍是上一代；staging 目录保留给调用方清理。
 */
export async function publishSourceServerRemoteRelease(options: {
  versionReleaseDir: string;
  stagingDir: string;
}): Promise<void> {
  const { versionReleaseDir, stagingDir } = options;
  const previousDir = `${versionReleaseDir}${PREVIOUS_DIR_SUFFIX}-${process.pid}`;
  await rm(previousDir, { force: true, recursive: true });
  const hadPrevious = await pathExists(versionReleaseDir);
  if (hadPrevious) {
    await rename(versionReleaseDir, previousDir);
  }
  try {
    await rename(stagingDir, versionReleaseDir);
  } catch (error) {
    // 切换失败：把旧目录改回正式名，保证消费者看到的仍是完整的上一代。
    if (hadPrevious) {
      await rename(previousDir, versionReleaseDir).catch(() => undefined);
    }
    throw error;
  }
  await rm(previousDir, { force: true, recursive: true });
}

async function pathExists(path: string): Promise<boolean> {
  return await access(path).then(
    () => true,
    () => false,
  );
}

async function copyFileAtomic(source: string, destination: string): Promise<void> {
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await copyFile(source, temporary);
    // 目标位于 staging 目录（每次 generation 都是全新目录），不会有同名旧文件；
    // 仍以单次 rename 发布完整临时文件，避免读者看到半个归档。
    await rm(destination, { force: true });
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

/**
 * 把源归档物化到 staging：优先硬链接（同卷零数据拷贝，与 dist-release 共享同一 inode），
 * 跨卷/文件系统不支持时回退为原子复制。归档发布后按不可变处理：后续 staging 用临时文件 +
 * rename 替换 dist-release 目录项，不原地改写共享 inode，已发布代际不受影响。
 */
async function materializeStagingArchive(source: string, destination: string): Promise<void> {
  try {
    await link(source, destination);
  } catch {
    await copyFileAtomic(source, destination);
  }
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export async function collectSourceServerRemoteReleaseArchives(options: {
  distReleaseDir: string;
  versionReleaseDir: string;
  version: string;
  targets?: readonly SourceServerReleaseTarget[];
  stagingDir?: string;
}): Promise<string[]> {
  // stagingDir 未显式给出时，自行开一个新的 staging 目录（此时不发布正式目录）。
  const stagingDir =
    options.stagingDir ??
    (await beginSourceServerRemoteReleaseGeneration({
      versionReleaseDir: options.versionReleaseDir,
    }));
  const sources = (options.targets ?? SOURCE_SERVER_REMOTE_RELEASE_TARGETS).map(
    (target: SourceServerReleaseTarget) => ({
      target,
      fileName: `zcode-server-${target}.tar.gz`,
      path: join(options.distReleaseDir, `zcode-server-${target}.tar.gz`),
    }),
  );
  for (const source of sources) {
    try {
      await access(source.path);
    } catch {
      throw new Error(
        `Missing Source Server remote release archive for ${source.target}: ${source.path}`,
      );
    }
  }
  const collected: string[] = [];
  const archives = [];
  for (const source of sources) {
    const destination = join(stagingDir, source.fileName);
    await materializeStagingArchive(source.path, destination);
    collected.push(destination);
    const [sha256, fileStat] = await Promise.all([sha256File(destination), stat(destination)]);
    archives.push({
      target: source.target,
      version: options.version,
      fileName: source.fileName,
      sha256,
      sizeBytes: fileStat.size,
      urls: [source.fileName],
    });
  }
  const descriptor = sourceServerReleaseDescriptorSchema.parse({
    schemaVersion: 1,
    version: options.version,
    archives,
  });
  // Bug 原因：只按 version/fileName 发布 archive 时，同版本多次构建无法区分内容，
  // Desktop cache 与远端直下都可能静默复用旧包。独立 descriptor 固定本轮内容身份。
  const descriptorPath = join(stagingDir, SOURCE_SERVER_RELEASE_DESCRIPTOR_FILE_NAME);
  const temporaryDescriptorPath = `${descriptorPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryDescriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`, "utf8");
    await rename(temporaryDescriptorPath, descriptorPath);
  } finally {
    await rm(temporaryDescriptorPath, { force: true }).catch(() => undefined);
  }
  return collected;
}
