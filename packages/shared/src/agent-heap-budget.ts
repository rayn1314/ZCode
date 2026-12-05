/**
 * Agent runtime 的 V8 堆上限预算。
 *
 * 2026-12-06 云机事故：自建实例承载全部会话的 agent worker 撞到 2096MB 堆上限后静默死亡。
 * 2096 不是 Node 的固定默认值，而是 Node 22 依据 cgroup 约束（该 unit 设了 MemoryHigh=8G）
 * 自行下调的结果：同一份二进制在无约束环境给的是 4144MB。堆上限因此取决于部署环境，
 * 运维无法从代码里看出「这台机器上的 agent 到底允许用多少内存」。本文件把它变成显式预算：
 * 缺省值写死，允许环境变量覆盖，并且不依赖任何 Node 运行时能力（浏览器侧也能安全 import）。
 *
 * 预算口径必须和进程内闸门对齐。闸门限制的是「同时在飞的活」，不是「常驻状态的堆积」：
 *   - 子代理座位闸门缺省 10 个并发（apps/zcode-cli 的 seat-gate，进程级单例）；
 *   - 常驻会话池缺省 highWater 6 / target 3，protected 会话允许超额；
 *   - 命令超时看门狗保证单条长工具不会无限期占着内存。
 * 闸门让峰值有上界，但 detached publisher、会话事件行这类残留状态不受闸门约束（事故现场
 * 126 个残留 publisher 对 10 个座位）。所以堆上限在这里只做**兜底**：残留回收由运行时的
 * 内存压力回收负责，本文件保证「真被逼到边界时，死的是一个进程，而不是毫无痕迹地越界」。
 *
 * 取值：agent worker 缺省 3072MB。同一个 unit 下可能同时跑 2 个 worker（每个 workspace 一个）
 * 加 core，而 MemoryHigh=8G：3072 × 2 + core 1024 ≈ 7.2GB，给 ArrayBuffer / sqlite / stdio
 * 这些不在老年代里的占用留余量。不要按单个 worker 拍 4096：两个 4GB 会直接顶到软上限，
 * 换来的是持续 throttle 而不是「够用」。调大座位闸门（subagents.maxConcurrent > 10）或
 * 常驻池 highWater 时，必须同步调高覆盖值，否则放开闸门后的并发会先撞堆上限。
 */

export const AGENT_HEAP_LIMIT_ENV = "ZCODE_AGENT_MAX_OLD_SPACE_MB";
export const CORE_HEAP_LIMIT_ENV = "ZCODE_CORE_MAX_OLD_SPACE_MB";
export const DEFAULT_AGENT_HEAP_LIMIT_MB = 3072;
export const DEFAULT_CORE_HEAP_LIMIT_MB = 1024;
export const MIN_HEAP_LIMIT_MB = 256;
export const MAX_HEAP_LIMIT_MB = 16384;

const HEAP_LIMIT_FLAG = "--max-old-space-size";

export type HeapBudgetEnv = Readonly<Record<string, string | undefined>>;

export type HeapLimitSource = "env" | "default";

export interface HeapLimitBudget {
  limitMb: number;
  /** env 表示运维显式配置，default 表示走本文件的缺省预算。 */
  source: HeapLimitSource;
}

export function parseHeapLimitMb(raw: string | undefined): number | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value)) {
    return null;
  }
  const limitMb = Math.trunc(value);
  if (limitMb < MIN_HEAP_LIMIT_MB || limitMb > MAX_HEAP_LIMIT_MB) {
    return null;
  }
  return limitMb;
}

export function resolveAgentHeapBudget(env: HeapBudgetEnv): HeapLimitBudget {
  const configured = parseHeapLimitMb(env[AGENT_HEAP_LIMIT_ENV]);
  return configured === null
    ? { limitMb: DEFAULT_AGENT_HEAP_LIMIT_MB, source: "default" }
    : { limitMb: configured, source: "env" };
}

export function resolveAgentHeapLimitMb(env: HeapBudgetEnv): number {
  return resolveAgentHeapBudget(env).limitMb;
}

export function resolveCoreHeapBudget(env: HeapBudgetEnv): HeapLimitBudget {
  const configured = parseHeapLimitMb(env[CORE_HEAP_LIMIT_ENV]);
  return configured === null
    ? { limitMb: DEFAULT_CORE_HEAP_LIMIT_MB, source: "default" }
    : { limitMb: configured, source: "env" };
}

export function buildHeapLimitFlag(limitMb: number): string {
  return `${HEAP_LIMIT_FLAG}=${Math.trunc(limitMb)}`;
}

/** 只用于判断「调用方是否已经自己钉过上限」；两段式写法 `--max-old-space-size 512` 也算。 */
export function hasHeapLimitFlag(tokens: readonly string[]): boolean {
  return tokens.some(
    (token) => token === HEAP_LIMIT_FLAG || token.startsWith(`${HEAP_LIMIT_FLAG}=`),
  );
}

function stripHeapLimitFlags(tokens: readonly string[]): string[] {
  const kept: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === HEAP_LIMIT_FLAG) {
      const next = tokens[index + 1];
      if (next !== undefined && !next.startsWith("-")) {
        index += 1;
      }
      continue;
    }
    if (token.startsWith(`${HEAP_LIMIT_FLAG}=`)) {
      continue;
    }
    kept.push(token);
  }
  return kept;
}

/**
 * 归一 fork 的 execArgv：去掉继承来的同名旗标再追加本进程的权威值。
 *
 * fork 缺省继承父进程的 execArgv，「继承值优先还是预算优先」如果靠 Node 的重复旗标解析顺序
 * 决定，行为就不可预测；这里直接归一，保证显式预算永远生效。
 */
export function appendHeapLimitFlag(execArgv: readonly string[], limitMb: number): string[] {
  return [...stripHeapLimitFlags(execArgv), buildHeapLimitFlag(limitMb)];
}

/**
 * Node 的 CLI 旗标必须写在入口脚本之前：`args[0]` 是脚本路径，追加在后面会被当成脚本参数
 * （SEA 二进制下更糟——严格 parseArgs 会直接报错退出）。调用方已显式配置时原样保留。
 */
export function prependHeapLimitFlag(args: readonly string[], limitMb: number): string[] {
  if (hasHeapLimitFlag(args)) {
    return [...args];
  }
  return [buildHeapLimitFlag(limitMb), ...args];
}

/**
 * 判断命令是不是 Node 运行时（含 Electron 以 ELECTRON_RUN_AS_NODE 跑纯 Node 的形态）。
 *
 * 只有 Node 命令能接受 `--max-old-space-size` 这种 CLI 旗标；原生 SEA 二进制把它当普通参数，
 * 必须走 NODE_OPTIONS。
 */
export function isNodeRuntimeCommand(command: string, currentExecPath?: string): boolean {
  if (currentExecPath && command === currentExecPath) {
    return true;
  }
  const baseName = command.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  return (
    baseName === "node" ||
    baseName === "node.exe" ||
    baseName === "nodejs" ||
    baseName === "nodejs.exe"
  );
}

/**
 * 原生二进制的堆上限只能通过 NODE_OPTIONS 传递。运维已经自己写上限时保持原样
 * （显式配置优先于缺省预算），返回 applied=false 供调用方记录实际生效的通道。
 */
export function withNodeOptionsHeapLimit(
  nodeOptions: string | undefined,
  limitMb: number,
): { nodeOptions: string; applied: boolean } {
  const tokens = (nodeOptions ?? "").split(/\s+/).filter(Boolean);
  if (hasHeapLimitFlag(tokens)) {
    return { nodeOptions: tokens.join(" "), applied: false };
  }
  return { nodeOptions: [...tokens, buildHeapLimitFlag(limitMb)].join(" "), applied: true };
}
