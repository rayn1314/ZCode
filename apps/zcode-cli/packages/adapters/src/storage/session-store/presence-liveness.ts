import { readFileSync } from "node:fs";

/**
 * `session_runtime_presence` 的判活判据（启动清扫与删除预检共用）。
 *
 * 背景：旧实现只用 `process.kill(pid, 0)` 判活。主机重启或云机重建后 pid 会被无关
 * 进程复用，陈旧行因此永远「活着」，在线表变成坟场，外部看护据此误判会话仍在跑。
 *
 * 判据分两层（与 `packages/zcode-server-cli/src/runtime/lock.ts` 的持有者判据同一思路，
 * 提交 58cd3367；那份实现是 server-cli 的模块私有函数，adapters 不能反向依赖它）：
 * - boot_id：Linux `/proc/sys/kernel/random/boot_id`，每次开机唯一。与记录不一致 ⇒ 跨开机陈旧。
 * - pid_start_time：Linux `/proc/<pid>/stat` 字段 22。同一次开机内 pid 被复用 ⇒ 与记录不一致。
 *
 * 平台退化：非 Linux 或读不到证据时，只能确认「跨 boot_id 不匹配」的行陈旧；剩余情况
 * 退回 `kill(pid, 0)`。这是近似判据，pid 被复用时无法识别，注释与 spec 都写明。
 */

export interface PresenceIdentity {
  /** 当前开机标识；非 Linux 或读取失败为 undefined。 */
  bootId: string | undefined;
  /** 当前进程的启动时刻（/proc/<pid>/stat 字段 22）；非 Linux 或读取失败为 undefined。 */
  pidStartTime: string | undefined;
}

export interface PresenceRowFacts {
  owner_id: string;
  process_id: number;
  boot_id?: string | null;
  pid_start_time?: string | null;
}

const START_TIME_INDEX_AFTER_COMM = 19;

function readLinuxBootId(): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return bootId.length > 0 ? bootId : undefined;
  } catch {
    return undefined;
  }
}

interface LinuxProcessStat {
  state: string | undefined;
  startTime: string | undefined;
}

/**
 * 读 `/proc/<pid>/stat`。comm（第 2 列）允许包含空格和括号，只能从最后一个 ')' 之后
 * 切分；该子串首列是 state（第 3 列），所以 starttime（第 22 列）落在下标 19。
 */
function readLinuxProcessStat(pid: number): LinuxProcessStat | undefined {
  if (process.platform !== "linux") return undefined;
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined;
  }
  const closing = stat.lastIndexOf(")");
  if (closing < 0) return undefined;
  const fields = stat
    .slice(closing + 1)
    .trim()
    .split(/\s+/);
  if (fields.length <= START_TIME_INDEX_AFTER_COMM) return undefined;
  const startTime = fields[START_TIME_INDEX_AFTER_COMM];
  return {
    state: fields[0],
    startTime: startTime && /^\d+$/.test(startTime) ? startTime : undefined,
  };
}

function readPidStartTime(pid: number): string | undefined {
  return readLinuxProcessStat(pid)?.startTime;
}

/** 本进程的判活身份：boot_id 与自身 starttime。进程存活期间不变，调用方应缓存。 */
export function readPresenceIdentity(): PresenceIdentity {
  return {
    bootId: readLinuxBootId(),
    pidStartTime: readPidStartTime(process.pid),
  };
}

/**
 * 某一行 online presence 是否仍代表一个活着的 runtime owner。
 *
 * 判定顺序刻意把「确定的陈旧证据」放前面，避免为了保守而漏删：
 * 1. boot_id 两边都可读且不一致 ⇒ 一定跨开机，删。
 * 2. Linux 上进程槽位不存在，或处于僵尸/已退出状态 ⇒ 删（kill(pid,0) 对僵尸同样成功）。
 * 3. 记录了 pid_start_time 且读得到当前值 ⇒ 以它为准（不一致即 pid 复用）。
 * 4. 证据不足（旧行没有 pid_start_time、非 Linux）⇒ 只在 boot_id 不一致时删；其余退回
 *    kill(pid, 0)。pid 复用识别不了，这是明确的降级边界，不是「只按 pid 判活」。
 */
export function isPresenceRowLive(row: PresenceRowFacts, current: PresenceIdentity): boolean {
  if (row.boot_id && current.bootId && row.boot_id !== current.bootId) return false;

  if (process.platform === "linux") {
    const stat = readLinuxProcessStat(row.process_id);
    if (!stat || stat.state === "Z" || stat.state === "X") return false;
    if (row.pid_start_time && stat.startTime) {
      return stat.startTime === row.pid_start_time;
    }
    // 旧行没有 starttime：同一 boot 内无法排除 pid 复用，保守视为存活，留给后续迁移清理。
    return true;
  }

  return isProcessAliveBySignal(row.process_id);
}

function isProcessAliveBySignal(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH 表示进程不存在；EPERM 表示存在但无权限，保守视为存活。
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "EPERM"
    );
  }
}
