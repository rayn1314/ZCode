import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildRemoteHostWorkspaceIdentity } from "@zcode/shared";
import { AutomationRepo, CLAIM_LEASE_MS } from "../src/session/automationRepo.js";
import { sealDataRoot, type SealedDataRoot } from "./helpers/sealedDataRoot.js";

const NOW = 1_700_000_000_000;
const WORKSPACE_PATH = "/work/demo";

interface ClaimState {
  running: number;
  claimed_at: number | null;
  claim_owner: string | null;
  claim_heartbeat_at: number | null;
}

/**
 * 认领互斥靠「持有者 + 心跳租约」，不再靠时间窗口：同一库文件上的两个实例只有先到者拿到行；
 * 持有者崩溃（心跳停止）一个租约周期后才可被回收，活着持续续租则永不被抢。
 */
describe("automation 认领租约", () => {
  const sealedRoots: SealedDataRoot[] = [];
  const repos: AutomationRepo[] = [];

  afterEach(async () => {
    for (const repo of repos.splice(0).reverse()) repo.close();
    for (const sealed of sealedRoots.splice(0).reverse()) {
      await sealed[Symbol.asyncDispose]();
    }
  });

  async function openPair() {
    const sealed = await sealDataRoot("zcode-automation-claim-lease-");
    sealedRoots.push(sealed);
    const dbPath = join(sealed.baseDir, "tasks-index.sqlite");
    const a = new AutomationRepo(dbPath, 5000, "claimer-a");
    const b = new AutomationRepo(dbPath, 5000, "claimer-b");
    repos.push(a, b);
    return { dbPath, a, b };
  }

  async function createDue(
    repo: AutomationRepo,
    overrides: Partial<Parameters<AutomationRepo["create"]>[0]> = {},
  ) {
    return repo.create(
      {
        title: "构建巡检",
        cronExpr: "0 9 * * *",
        prompt: "检查构建结果",
        workspacePath: WORKSPACE_PATH,
        recurring: true,
        ...overrides,
      },
      { nextRunAt: NOW - 60_000 },
    );
  }

  function readClaim(dbPath: string, automationId: string): ClaimState {
    const db = new DatabaseSync(dbPath);
    try {
      return db
        .prepare(
          `SELECT running, claimed_at, claim_owner, claim_heartbeat_at
          FROM automations WHERE automation_id = ?`,
        )
        .get(automationId) as unknown as ClaimState;
    } finally {
      db.close();
    }
  }

  /** 模拟迁移前写入的行：只有 claimed_at，没有持有者与心跳。 */
  function markLegacyClaim(dbPath: string, automationId: string, claimedAt: number): void {
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(
        `UPDATE automations
        SET running = 1, claimed_at = ?, claim_owner = NULL, claim_heartbeat_at = NULL
        WHERE automation_id = ?`,
      ).run(claimedAt, automationId);
    } finally {
      db.close();
    }
  }

  it("同一行同一时刻只有一个 claimer 能认领（single-flight 仍成立）", async () => {
    const { dbPath, a, b } = await openPair();
    const created = await createDue(a);

    const claimedByA = await a.claimDue(NOW);
    expect(claimedByA.map((row) => row.automationId)).toEqual([created.automationId]);
    expect(await b.claimDue(NOW)).toEqual([]);
    expect(readClaim(dbPath, created.automationId)).toMatchObject({
      running: 1,
      claim_owner: "claimer-a",
      claim_heartbeat_at: NOW,
    });
  });

  it("持有者持续续租时，别的实例在租约窗口外也不能回收", async () => {
    const { dbPath, a, b } = await openPair();
    const created = await createDue(a);
    await a.claimDue(NOW);

    // 轮询间隔 20 秒远小于租约，持有者每轮 tick 先续租自己的行。
    const renewedAt = NOW + CLAIM_LEASE_MS / 2;
    await a.claimDue(renewedAt);
    expect(await b.claimDue(NOW + CLAIM_LEASE_MS + 1_000)).toEqual([]);
    expect(readClaim(dbPath, created.automationId)).toMatchObject({
      running: 1,
      claim_owner: "claimer-a",
      claim_heartbeat_at: renewedAt,
    });
  });

  it("持有者心跳停止一个租约周期后由别的实例回收并重新认领", async () => {
    const { dbPath, a, b } = await openPair();
    const created = await createDue(a);
    await a.claimDue(NOW);

    const reclaimedAt = NOW + CLAIM_LEASE_MS + 1_000;
    const claimedByB = await b.claimDue(reclaimedAt);
    expect(claimedByB.map((row) => row.automationId)).toEqual([created.automationId]);
    expect(readClaim(dbPath, created.automationId)).toMatchObject({
      running: 1,
      claim_owner: "claimer-b",
      claim_heartbeat_at: reclaimedAt,
    });
  });

  it("releaseClaim 只释放自己持有的认领", async () => {
    const { dbPath, a, b } = await openPair();
    const created = await createDue(a);
    await a.claimDue(NOW);

    await b.releaseClaim(created.automationId);
    expect(readClaim(dbPath, created.automationId)).toMatchObject({
      running: 1,
      claim_owner: "claimer-a",
    });

    await a.releaseClaim(created.automationId);
    expect(readClaim(dbPath, created.automationId)).toMatchObject({
      running: 0,
      claimed_at: null,
      claim_owner: null,
      claim_heartbeat_at: null,
    });
  });

  it("manual claim 写入持有者，但续租与释放保持跨实例语义", async () => {
    const { dbPath, a, b } = await openPair();
    const created = await createDue(a);

    expect(await a.runNow(created.automationId, { now: NOW })).not.toBeNull();
    expect(readClaim(dbPath, created.automationId)).toMatchObject({
      running: 1,
      claim_owner: "claimer-a",
      claim_heartbeat_at: NOW,
    });
    // 持有者活着时，另一个实例的 manual 认领扫描不能抢走同一行。
    expect(await b.claimManualRuns(NOW)).toEqual([]);

    // desktop host 与 scheduler 是不同进程：manual claim 允许跨实例续租与释放。
    await b.touchManualClaim(created.automationId, created.workspaceKey);
    expect(readClaim(dbPath, created.automationId).claim_heartbeat_at).toBeGreaterThanOrEqual(NOW);
    await b.releaseManualClaim(created.automationId, created.workspaceKey);
    expect(readClaim(dbPath, created.automationId)).toMatchObject({
      running: 0,
      claimed_at: null,
      claim_owner: null,
      claim_heartbeat_at: null,
    });
  });

  it("迁移前的无主行仍按 claimed_at 在租约到期后回收", async () => {
    const { dbPath, a, b } = await openPair();
    const created = await createDue(a);
    await a.claimDue(NOW);
    markLegacyClaim(dbPath, created.automationId, NOW - CLAIM_LEASE_MS - 1_000);

    const claimedByB = await b.claimDue(NOW);
    expect(claimedByB.map((row) => row.automationId)).toEqual([created.automationId]);
    expect(readClaim(dbPath, created.automationId)).toMatchObject({
      running: 1,
      claim_owner: "claimer-b",
      claim_heartbeat_at: NOW,
    });
  });

  it("locationKind 按目标 workspaceIdentity 推导", async () => {
    const { a } = await openPair();
    const local = await createDue(a, { title: "本机巡检", prompt: "检查本机构建" });
    const remoteIdentity = buildRemoteHostWorkspaceIdentity(
      "remote:ssh:host-1.example:22:zcode",
      "/srv/app",
    );
    const remote = await createDue(a, {
      title: "远端巡检",
      prompt: "检查远端构建",
      workspacePath: "/srv/app",
      workspaceIdentity: remoteIdentity,
      projectId: "remote-project",
      hostId: "remote:ssh:host-1.example:22:zcode",
    });

    expect(local.locationKind).toBe("local");
    expect(remote.locationKind).toBe("remote");
  });

  it("每个实例构造期固定一份独立的认领者身份", async () => {
    const sealed = await sealDataRoot("zcode-automation-claimer-id-");
    sealedRoots.push(sealed);
    const dbPath = join(sealed.baseDir, "tasks-index.sqlite");
    const first = new AutomationRepo(dbPath);
    const second = new AutomationRepo(dbPath);
    repos.push(first, second);

    expect(first.claimerId).not.toBe(second.claimerId);
    expect(first.claimerId).toMatch(/:\d+:[0-9a-f]{8}$/);
  });
});
