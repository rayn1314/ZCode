import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ZCodeTaskMeta } from "@zcode/shared";
import {
  isTerminalSessionPhase,
  type SessionPhase,
  type SessionSummary,
} from "@zcode/shared/zcode-protocol-v4";
import { TaskIndexRepo } from "#src/session/taskIndexRepo.js";
import { createTaskFacts } from "#src/task-facts/index.js";
import type { CliTaskFacts, TaskFactChange } from "#src/task-facts/contract.js";
import { sealDataRoot, type SealedDataRoot } from "./helpers/sealedDataRoot.js";

// 覆盖 spec `packages/services/spec/task-index-terminal-status-reconcile.md` 的验收项。
// 核心场景：进程异常退出后 `lastOutcome` 永久为 NULL、`task_status` 停在 running，
// 只有 phase 的终态事实能把它收敛回来。

interface RawDatabase {
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): unknown;
  };
}

function rawDatabase(repo: TaskIndexRepo): RawDatabase {
  return (
    repo as unknown as {
      getDatabase(): RawDatabase;
    }
  ).getDatabase();
}

function taskStatusOf(repo: TaskIndexRepo, taskId: string): string | null {
  const row = rawDatabase(repo)
    .prepare("SELECT task_status FROM tasks WHERE task_id = ?")
    .get(taskId) as { task_status: string | null } | undefined;
  return row?.task_status ?? null;
}

function cliLastOutcomeOf(repo: TaskIndexRepo, taskId: string): string | null {
  const row = rawDatabase(repo)
    .prepare("SELECT cli_last_outcome FROM tasks WHERE task_id = ?")
    .get(taskId) as { cli_last_outcome: string | null } | undefined;
  return row?.cli_last_outcome ?? null;
}

/** meta_json 里也有一份 status 副本，远端 alias 合并优先读它，必须与列值同步收敛。 */
function metaJsonStatusOf(repo: TaskIndexRepo, taskId: string): string | null {
  const row = rawDatabase(repo)
    .prepare("SELECT json_extract(meta_json,'$.status') AS status FROM tasks WHERE task_id = ?")
    .get(taskId) as { status: string | null } | undefined;
  return row?.status ?? null;
}

function taskMeta(taskId: string): ZCodeTaskMeta {
  return {
    taskId,
    traceId: `trace-${taskId}`,
    title: taskId,
    workspacePath: "/workspace/project",
    createdAt: 10,
    updatedAt: 20,
    mode: "default",
    provider: "glm",
  };
}

/** 复现崩溃遗留形态：上一进程写好过 running，随后进程死亡，lastOutcome 从未落盘。 */
async function seedCrashedRunningTask(repo: TaskIndexRepo, taskId: string): Promise<void> {
  await repo.applyCliFacts({
    meta: taskMeta(taskId),
    titleSource: "default",
    lastOutcome: "completed",
  });
  rawDatabase(repo)
    .prepare("UPDATE tasks SET task_status = 'running', cli_last_outcome = NULL WHERE task_id = ?")
    .run(taskId);
}

let repo: TaskIndexRepo;
let sealed: SealedDataRoot;

beforeEach(async () => {
  // 必须用 sealDataRoot：setDataBaseDir 压不过宿主带来的 ZCODE_DATA_ROOT，
  // 只设 base dir 会让测试直接写真实用户数据根（见 helpers/sealedDataRoot.ts）。
  sealed = await sealDataRoot("zcode-task-terminal-status-");
  repo = new TaskIndexRepo();
});

afterEach(async () => {
  repo?.close();
  await sealed?.[Symbol.asyncDispose]();
});

describe("任务索引的终态收敛（applyCliFacts）", () => {
  it("A1 lastOutcome 缺席 + phase 终态 → running 行收敛为 completed", async () => {
    const meta = taskMeta("crashed-success");
    await seedCrashedRunningTask(repo, meta.taskId);
    expect(taskStatusOf(repo, meta.taskId)).toBe("running");

    await repo.applyCliFacts({ meta: { ...meta, status: "completed" }, titleSource: "default" });

    expect(taskStatusOf(repo, meta.taskId)).toBe("completed");
    // 收敛只改展示状态，不伪造 CLI 的 lastOutcome 事实。
    expect(cliLastOutcomeOf(repo, meta.taskId)).toBeNull();
    // meta_json 副本同步收敛，否则 alias 合并会把 running 投影回列。
    expect(metaJsonStatusOf(repo, meta.taskId)).toBe("completed");
  });

  it("A2 lastOutcome 缺席 + phase error → running 行收敛为 error", async () => {
    const meta = taskMeta("crashed-error");
    await seedCrashedRunningTask(repo, meta.taskId);

    await repo.applyCliFacts({ meta: { ...meta, status: "error" }, titleSource: "default" });

    expect(taskStatusOf(repo, meta.taskId)).toBe("error");
    expect(metaJsonStatusOf(repo, meta.taskId)).toBe("error");
  });

  it("A3 lastOutcome 缺席且没有终态 status → 保留索引原值", async () => {
    const meta = taskMeta("still-running");
    await seedCrashedRunningTask(repo, meta.taskId);

    await repo.applyCliFacts({ meta, titleSource: "default" });

    expect(taskStatusOf(repo, meta.taskId)).toBe("running");
    expect(metaJsonStatusOf(repo, meta.taskId)).toBeNull();
  });

  it("A4 lastOutcome=interrupted → 原样落库（历史口径不回归）", async () => {
    const meta = taskMeta("interrupted");
    await seedCrashedRunningTask(repo, meta.taskId);

    await repo.applyCliFacts({ meta, titleSource: "default", lastOutcome: "interrupted" });

    // 收敛只补 lastOutcome 缺席的缺口；有 lastOutcome 时仍原样写列，读取侧再映射成 completed。
    expect(taskStatusOf(repo, meta.taskId)).toBe("interrupted");
    expect(cliLastOutcomeOf(repo, meta.taskId)).toBe("interrupted");
    // interrupted 不在 meta_json 的 status 枚举内，这条路径不写副本。
    expect(metaJsonStatusOf(repo, meta.taskId)).toBeNull();
  });

  it("A5 lastOutcome=error → error（既有映射不回归）", async () => {
    const meta = taskMeta("outcome-error");
    await seedCrashedRunningTask(repo, meta.taskId);

    await repo.applyCliFacts({ meta, titleSource: "default", lastOutcome: "error" });

    expect(taskStatusOf(repo, meta.taskId)).toBe("error");
  });
});

describe("任务索引的终态收敛（task-facts ingest）", () => {
  function createFacts() {
    const applied: CliTaskFacts[] = [];
    const changes: TaskFactChange[] = [];
    const facts = createTaskFacts({
      store: {
        async applyCliFacts(args) {
          applied.push(args);
          return args.meta;
        },
        async applyCliDeletion() {},
        async markCliOrphan() {},
        async listReconciliationRows() {
          return [];
        },
        async getTaskMeta() {
          return null;
        },
      },
      source: {
        async reconcile() {
          return { sessions: [] };
        },
        async execute() {},
      },
      changed: (change) => changes.push(change),
    });
    return { applied, changes, facts };
  }

  function summary(params: {
    phase: SessionPhase;
    lastOutcome?: SessionSummary["lastOutcome"];
  }): SessionSummary {
    return {
      sessionId: `sess-${params.phase}`,
      workspaceId: "/workspace/project",
      title: "title",
      phase: params.phase,
      sessionEnded: true,
      hasBackgroundWork: false,
      lastActivityAt: 30,
      createdAt: 10,
      ...(params.lastOutcome ? { lastOutcome: params.lastOutcome } : {}),
    };
  }

  it("终态 phase 在 lastOutcome 缺席时给出 status 兜底", async () => {
    const { applied, facts } = createFacts();
    const target = { workspacePath: "/workspace/project" };

    await facts.ingest(target, summary({ phase: "completedSuccess" }));
    await facts.ingest(target, summary({ phase: "completedInterrupted" }));
    await facts.ingest(target, summary({ phase: "error" }));

    expect(applied.map((item) => item.meta.status)).toEqual(["completed", "completed", "error"]);
  });

  it("非终态 phase 不写 status，避免把正在跑的会话钉成完成", async () => {
    const { applied, facts } = createFacts();
    const target = { workspacePath: "/workspace/project" };

    for (const phase of ["draft", "prewarming", "running"] as const) {
      await facts.ingest(target, summary({ phase }));
    }

    expect(applied.map((item) => item.meta.status)).toEqual([undefined, undefined, undefined]);
  });

  it("lastOutcome 仍优先于 phase", async () => {
    const { applied, facts } = createFacts();
    const target = { workspacePath: "/workspace/project" };

    await facts.ingest(target, summary({ phase: "running", lastOutcome: "error" }));
    await facts.ingest(target, summary({ phase: "error", lastOutcome: "completed" }));

    expect(applied.map((item) => item.meta.status)).toEqual(["error", "completed"]);
  });

  it("A6 ingest 不产生列表广播（历史收敛不制造未读/整刷）", async () => {
    const { changes, facts } = createFacts();

    await facts.ingest(
      { workspacePath: "/workspace/project" },
      summary({ phase: "completedSuccess" }),
    );

    expect(changes).toHaveLength(0);
  });
});

describe("A7 终态判据的单一实现", () => {
  it("六种 phase 的判定与历史私有实现逐项一致", () => {
    const phases: SessionPhase[] = [
      "draft",
      "prewarming",
      "running",
      "completedSuccess",
      "completedInterrupted",
      "error",
    ];
    expect(phases.map((phase) => isTerminalSessionPhase(phase))).toEqual([
      false,
      false,
      false,
      true,
      true,
      true,
    ]);
  });
});
