import type { DatabaseSync } from "node:sqlite";
import type {
  CoordinationResourceAcquireResult,
  CoordinationResourceLeaseRef,
} from "@zcode/shared";
import { CoordinationError } from "#src/session-coordination/errors.js";
import { isTerminalWorkOrderStatus } from "#src/session-coordination/execution-contracts.js";
import type {
  AcquireResourceLeaseInput,
  CoordinationCheckConfigRow,
  CoordinationLeaderWorkspaceRow,
  CoordinationLeaderWorkspaceStatus,
  CoordinationWorkOrderRunRow,
  EnqueueWorkOrderInput,
  ReclaimExpiredLeasesInput,
  WorkOrderStepCompletion,
} from "#src/session-coordination/execution-contracts.js";
import {
  mapWorkOrder,
  nowOf,
  type CoordinationWorkOrderRow,
} from "#src/session-coordination/repo/entities.js";
import { CoordinationDelegationsBase } from "#src/session-coordination/repo/delegations.js";

export interface EnqueueWorkOrderResult {
  created: boolean;
  row: CoordinationWorkOrderRow;
  runs: CoordinationWorkOrderRunRow[];
}

function mapLeaderWorkspace(row: Record<string, unknown>): CoordinationLeaderWorkspaceRow {
  return {
    groupId: String(row.group_id),
    workspaceKey: String(row.workspace_key),
    workspacePath: String(row.workspace_path),
    repoRoot: String(row.repo_root),
    leaderWorkspacePath: String(row.leader_workspace_path),
    baseCommit: row.base_commit ? String(row.base_commit) : null,
    status: String(row.status),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapCheckConfig(row: Record<string, unknown>): CoordinationCheckConfigRow {
  return {
    workspaceKey: String(row.workspace_key),
    configPath: String(row.config_path),
    configVersion: String(row.config_version),
    configJson: String(row.config_json),
    approvedBy: String(row.approved_by ?? "human"),
    approvedAt: Number(row.approved_at),
  };
}

function mapRun(row: Record<string, unknown>): CoordinationWorkOrderRunRow {
  return {
    runId: String(row.run_id),
    workOrderId: String(row.work_order_id),
    stepIndex: Number(row.step_index ?? 0),
    label: String(row.label ?? ""),
    sessionId: row.session_id ? String(row.session_id) : null,
    cwd: row.cwd ? String(row.cwd) : null,
    argvJson: String(row.argv_json ?? "[]"),
    ownerToken: row.owner_token ? String(row.owner_token) : null,
    pid: row.pid == null ? null : Number(row.pid),
    pgid: row.pgid == null ? null : Number(row.pgid),
    logPath: row.log_path ? String(row.log_path) : null,
    status: String(row.status),
    exitCode: row.exit_code == null ? null : Number(row.exit_code),
    summaryJson: row.summary_json ? String(row.summary_json) : null,
    startedAt: row.started_at == null ? null : Number(row.started_at),
    finishedAt: row.finished_at == null ? null : Number(row.finished_at),
    poolSlot: row.pool_slot ? String(row.pool_slot) : null,
    fencingToken: row.fencing_token == null ? null : Number(row.fencing_token),
    logBytes: row.log_bytes == null ? null : Number(row.log_bytes),
    resultCode: row.result_code ? String(row.result_code) : null,
  };
}

/** 稳定键序 JSON，用于幂等工单的语义载荷比较（忽略 check 步骤快照等运行期字段）。 */
function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item));
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    if (record[key] !== undefined) sorted[key] = canonicalizeValue(record[key]);
  }
  return sorted;
}

function semanticPayload(kind: string, paramsJson: string): string {
  let parsed: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(paramsJson) as unknown;
    if (raw && typeof raw === "object") parsed = raw as Record<string, unknown>;
  } catch {
    // 损坏载荷按空对象比较，交给后续校验拒绝。
  }
  const picked =
    kind === "command"
      ? {
          argv: parsed.argv ?? null,
          cwd: parsed.cwd ?? null,
          timeoutMs: parsed.timeoutMs ?? null,
        }
      : {
          checkId: parsed.checkId ?? null,
          timeoutMs: parsed.timeoutMs ?? null,
        };
  return JSON.stringify(canonicalizeValue(picked));
}

/**
 * 圆桌工作台 C 阶段 SQL 写入口：受管副本、检查配置、工单/步骤与资源租约。
 * 所有并发敏感状态迁移都在 BEGIN IMMEDIATE 事务里带条件更新。
 */
export class CoordinationExecutionBase extends CoordinationDelegationsBase {
  // ── 受管副本 ──

  async getLeaderWorkspace(groupId: string): Promise<CoordinationLeaderWorkspaceRow | null> {
    const db = await this.db();
    const row = db
      .prepare(`SELECT * FROM coord_leader_workspaces WHERE group_id = ?`)
      .get(groupId) as Record<string, unknown> | undefined;
    return row ? mapLeaderWorkspace(row) : null;
  }

  async upsertLeaderWorkspace(input: {
    groupId: string;
    workspaceKey: string;
    workspacePath: string;
    repoRoot: string;
    leaderWorkspacePath: string;
    baseCommit: string | null;
    status: CoordinationLeaderWorkspaceStatus;
    now?: number;
  }): Promise<CoordinationLeaderWorkspaceRow> {
    const db = await this.db();
    const at = nowOf(input.now);
    db.prepare(
      `INSERT INTO coord_leader_workspaces
         (group_id, workspace_key, workspace_path, repo_root, leader_workspace_path,
          base_commit, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(group_id) DO UPDATE SET
         workspace_key = excluded.workspace_key,
         workspace_path = excluded.workspace_path,
         repo_root = excluded.repo_root,
         leader_workspace_path = excluded.leader_workspace_path,
         base_commit = excluded.base_commit,
         status = excluded.status,
         updated_at = excluded.updated_at`,
    ).run(
      input.groupId,
      input.workspaceKey,
      input.workspacePath,
      input.repoRoot,
      input.leaderWorkspacePath,
      input.baseCommit,
      input.status,
      at,
      at,
    );
    const row = await this.getLeaderWorkspace(input.groupId);
    if (!row) throw new CoordinationError("internal_error", "受管副本记录写入失败");
    return row;
  }

  async setLeaderWorkspaceStatus(
    groupId: string,
    status: CoordinationLeaderWorkspaceStatus,
    now?: number,
  ): Promise<CoordinationLeaderWorkspaceRow | null> {
    const db = await this.db();
    db.prepare(
      `UPDATE coord_leader_workspaces SET status = ?, updated_at = ? WHERE group_id = ?`,
    ).run(status, nowOf(now), groupId);
    return this.getLeaderWorkspace(groupId);
  }

  // ── 检查配置批准记录 ──

  async getCheckConfig(workspaceKey: string): Promise<CoordinationCheckConfigRow | null> {
    const db = await this.db();
    const row = db
      .prepare(`SELECT * FROM coord_check_configs WHERE workspace_key = ?`)
      .get(workspaceKey) as Record<string, unknown> | undefined;
    return row ? mapCheckConfig(row) : null;
  }

  async upsertCheckConfig(input: {
    workspaceKey: string;
    configPath: string;
    configVersion: string;
    configJson: string;
    approvedBy?: string;
    approvedAt: number;
  }): Promise<CoordinationCheckConfigRow> {
    const db = await this.db();
    this.transaction(db, () => {
      db.prepare(
        `INSERT INTO coord_check_configs
           (workspace_key, config_path, config_version, config_json, approved_by, approved_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_key) DO UPDATE SET
           config_path = excluded.config_path,
           config_version = excluded.config_version,
           config_json = excluded.config_json,
           approved_by = excluded.approved_by,
           approved_at = excluded.approved_at`,
      ).run(
        input.workspaceKey,
        input.configPath,
        input.configVersion,
        input.configJson,
        input.approvedBy ?? "human",
        input.approvedAt,
      );
    });
    const row = await this.getCheckConfig(input.workspaceKey);
    if (!row) throw new CoordinationError("internal_error", "检查配置批准记录写入失败");
    return row;
  }

  // ── 工单与步骤 ──

  async getWorkOrder(workOrderId: string): Promise<CoordinationWorkOrderRow | null> {
    const db = await this.db();
    const row = db
      .prepare(`SELECT * FROM coord_work_orders WHERE work_order_id = ?`)
      .get(workOrderId) as Record<string, unknown> | undefined;
    return row ? mapWorkOrder(row) : null;
  }

  async getWorkOrderByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<CoordinationWorkOrderRow | null> {
    const db = await this.db();
    const row = db
      .prepare(`SELECT * FROM coord_work_orders WHERE idempotency_key = ?`)
      .get(idempotencyKey) as Record<string, unknown> | undefined;
    return row ? mapWorkOrder(row) : null;
  }

  async listWorkOrders(groupId: string, limit = 10): Promise<CoordinationWorkOrderRow[]> {
    const db = await this.db();
    const rows = db
      .prepare(
        `SELECT * FROM coord_work_orders WHERE group_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(groupId, Math.min(Math.max(limit, 1), 50)) as Array<Record<string, unknown>>;
    return rows.map(mapWorkOrder);
  }

  /** 执行器 tick 用：按入队顺序返回尚未终态的工单。 */
  async listWorkOrdersForExecution(groupId: string): Promise<CoordinationWorkOrderRow[]> {
    const db = await this.db();
    const rows = db
      .prepare(
        `SELECT * FROM coord_work_orders
         WHERE group_id = ? AND status IN ('queued','waiting_resource','running')
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(groupId) as Array<Record<string, unknown>>;
    return rows.map(mapWorkOrder);
  }

  async listWorkOrderRuns(workOrderId: string): Promise<CoordinationWorkOrderRunRow[]> {
    const db = await this.db();
    const rows = db
      .prepare(
        `SELECT * FROM coord_work_order_runs WHERE work_order_id = ? ORDER BY step_index ASC`,
      )
      .all(workOrderId) as Array<Record<string, unknown>>;
    return rows.map(mapRun);
  }

  async listWorkOrderRunsForOrders(
    workOrderIds: string[],
  ): Promise<Map<string, CoordinationWorkOrderRunRow[]>> {
    const result = new Map<string, CoordinationWorkOrderRunRow[]>();
    if (workOrderIds.length === 0) return result;
    for (const workOrderId of workOrderIds) {
      result.set(workOrderId, await this.listWorkOrderRuns(workOrderId));
    }
    return result;
  }

  async enqueueWorkOrder(input: EnqueueWorkOrderInput): Promise<EnqueueWorkOrderResult> {
    const db = await this.db();
    return this.transaction(db, () => {
      const existingRaw = db
        .prepare(`SELECT * FROM coord_work_orders WHERE idempotency_key = ?`)
        .get(input.idempotencyKey) as Record<string, unknown> | undefined;
      if (existingRaw) {
        const existing = mapWorkOrder(existingRaw);
        if (
          existing.groupId !== input.groupId ||
          existing.kind !== input.kind ||
          semanticPayload(existing.kind, existing.paramsJson) !==
            semanticPayload(input.kind, input.paramsJson)
        ) {
          throw new CoordinationError("conflict", "相同幂等键的工单载荷不一致");
        }
        const runs = (
          db
            .prepare(
              `SELECT * FROM coord_work_order_runs WHERE work_order_id = ? ORDER BY step_index ASC`,
            )
            .all(existing.workOrderId) as Array<Record<string, unknown>>
        ).map(mapRun);
        return { created: false, row: existing, runs };
      }

      const groupRaw = db
        .prepare(`SELECT * FROM coord_groups WHERE group_id = ?`)
        .get(input.groupId) as Record<string, unknown> | undefined;
      if (!groupRaw) throw new CoordinationError("not_found", "组不存在");
      if (Number(groupRaw.enabled ?? 0) !== 1 || String(groupRaw.status ?? "active") !== "active") {
        throw new CoordinationError("disabled", "圆桌已结束或已停用，不能请求工单");
      }
      if (String(groupRaw.mode ?? "delegated") === "advisory") {
        throw new CoordinationError("forbidden", "当前圆桌仅提供建议，不能请求工单");
      }
      if (groupRaw.paused_at != null) {
        throw new CoordinationError("conflict", "圆桌已暂停调度，不能请求工单");
      }
      if (String(groupRaw.leader_session_id ?? "") !== input.requestedBySessionId) {
        throw new CoordinationError("forbidden", "调用会话不是本桌当前组长");
      }

      db.prepare(
        `INSERT INTO coord_work_orders
           (work_order_id, group_id, kind, title, recipe_id, status, idempotency_key,
            params_json, rationale, requested_by_session_id, resource_pool, waiting_reason,
            attempt_count, log_root, created_at)
         VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, NULL, 0, ?, ?)`,
      ).run(
        input.workOrderId,
        input.groupId,
        input.kind,
        input.title,
        input.recipeId,
        input.idempotencyKey,
        input.paramsJson,
        input.rationale,
        input.requestedBySessionId,
        input.resourcePool,
        input.logRoot,
        input.createdAt,
      );
      const insertRun = db.prepare(
        `INSERT INTO coord_work_order_runs
           (run_id, work_order_id, step_index, label, cwd, argv_json, status)
         VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
      );
      for (const step of input.steps) {
        insertRun.run(
          step.runId,
          input.workOrderId,
          step.stepIndex,
          step.label,
          step.cwd,
          step.argvJson,
        );
      }
      const row = mapWorkOrder(
        db
          .prepare(`SELECT * FROM coord_work_orders WHERE work_order_id = ?`)
          .get(input.workOrderId) as Record<string, unknown>,
      );
      const runs = (
        db
          .prepare(
            `SELECT * FROM coord_work_order_runs WHERE work_order_id = ? ORDER BY step_index ASC`,
          )
          .all(input.workOrderId) as Array<Record<string, unknown>>
      ).map(mapRun);
      return { created: true, row, runs };
    });
  }

  async startWorkOrderStep(input: {
    workOrderId: string;
    runId: string;
    lease: CoordinationResourceLeaseRef;
    at: number;
  }): Promise<CoordinationWorkOrderRow | null> {
    const db = await this.db();
    return this.transaction(db, () => {
      const rowRaw = db
        .prepare(`SELECT * FROM coord_work_orders WHERE work_order_id = ?`)
        .get(input.workOrderId) as Record<string, unknown> | undefined;
      if (!rowRaw) return null;
      const row = mapWorkOrder(rowRaw);
      if (
        row.status !== "queued" &&
        row.status !== "waiting_resource" &&
        row.status !== "running"
      ) {
        return null;
      }
      if (row.status === "queued" || row.status === "waiting_resource") {
        db.prepare(
          `UPDATE coord_work_orders
           SET status = 'running', started_at = COALESCE(started_at, ?),
               attempt_count = attempt_count + 1, waiting_reason = NULL, result_json = NULL
           WHERE work_order_id = ?`,
        ).run(input.at, input.workOrderId);
      }
      db.prepare(
        `UPDATE coord_work_order_runs
         SET status = 'running', started_at = ?, finished_at = NULL, exit_code = NULL,
             result_code = NULL, summary_json = NULL, log_path = NULL, log_bytes = NULL,
             pool_slot = ?, fencing_token = ?
         WHERE run_id = ? AND work_order_id = ?`,
      ).run(input.at, input.lease.slot, input.lease.fencingToken, input.runId, input.workOrderId);
      const updated = db
        .prepare(`SELECT * FROM coord_work_orders WHERE work_order_id = ?`)
        .get(input.workOrderId) as Record<string, unknown>;
      return mapWorkOrder(updated);
    });
  }

  async completeWorkOrderStep(input: WorkOrderStepCompletion): Promise<{
    /** 本次结算是否真正套用；工单/步骤已终态、租约被回收或 fencing 失配时为 false。 */
    applied: boolean;
    workOrder: CoordinationWorkOrderRow | null;
  }> {
    const db = await this.db();
    return this.transaction(
      db,
      (): { applied: boolean; workOrder: CoordinationWorkOrderRow | null } => {
        const workOrderRaw = db
          .prepare(`SELECT * FROM coord_work_orders WHERE work_order_id = ?`)
          .get(input.workOrderId) as Record<string, unknown> | undefined;
        if (!workOrderRaw) return { applied: false, workOrder: null };
        const currentOrder = mapWorkOrder(workOrderRaw);
        // 终态工单不再接受步骤结算：租约过期回收会把工单与步骤标成 needs_review，
        // 旧执行器迟到的 succeeded/failed/cancelled 必须整体丢弃，不能覆盖 waiting_reason 或终态。
        if (isTerminalWorkOrderStatus(currentOrder.status)) {
          return { applied: false, workOrder: currentOrder };
        }
        const runRaw = db
          .prepare(`SELECT * FROM coord_work_order_runs WHERE run_id = ? AND work_order_id = ?`)
          .get(input.runId, input.workOrderId) as Record<string, unknown> | undefined;
        if (!runRaw) return { applied: false, workOrder: currentOrder };
        // 结算条件写进 UPDATE 本身：带 fencing 的步骤只能在 run 仍 running 且 token 未变时落终态；
        // 无 fencing 的收口（取消间隙/环境失败）只允许改 pending/waiting_resource 步骤，
        // 绝不覆盖 succeeded 或已被租约回收的步骤状态。
        const runUpdate =
          input.fencingToken !== undefined
            ? db
                .prepare(
                  `UPDATE coord_work_order_runs
                 SET status = ?, finished_at = ?, exit_code = ?, result_code = ?,
                     log_path = ?, log_bytes = ?, summary_json = ?
                 WHERE run_id = ? AND work_order_id = ?
                   AND status = 'running' AND fencing_token = ?`,
                )
                .run(
                  input.status,
                  input.at,
                  input.exitCode,
                  input.resultCode,
                  input.logPath,
                  input.logBytes,
                  input.summaryJson,
                  input.runId,
                  input.workOrderId,
                  input.fencingToken,
                )
            : db
                .prepare(
                  `UPDATE coord_work_order_runs
                 SET status = ?, finished_at = ?, exit_code = ?, result_code = ?,
                     log_path = ?, log_bytes = ?, summary_json = ?
                 WHERE run_id = ? AND work_order_id = ?
                   AND status IN ('pending','waiting_resource')`,
                )
                .run(
                  input.status,
                  input.at,
                  input.exitCode,
                  input.resultCode,
                  input.logPath,
                  input.logBytes,
                  input.summaryJson,
                  input.runId,
                  input.workOrderId,
                );
        if (Number(runUpdate.changes) === 0) {
          return { applied: false, workOrder: currentOrder };
        }
        if (input.workOrder) {
          const sets: string[] = ["status = ?"];
          const params: Array<string | number | null> = [input.workOrder.status];
          if (input.workOrder.waitingReason !== undefined) {
            sets.push("waiting_reason = ?");
            params.push(input.workOrder.waitingReason);
          }
          if (input.workOrder.resultJson !== undefined) {
            sets.push("result_json = ?");
            params.push(input.workOrder.resultJson);
          }
          if (input.workOrder.finishedAt !== undefined) {
            sets.push("finished_at = ?");
            params.push(input.workOrder.finishedAt);
          }
          params.push(input.workOrderId);
          db.prepare(
            `UPDATE coord_work_orders SET ${sets.join(", ")}
           WHERE work_order_id = ? AND status IN ('queued','running','waiting_resource')`,
          ).run(...params);
        }
        const rowRaw = db
          .prepare(`SELECT * FROM coord_work_orders WHERE work_order_id = ?`)
          .get(input.workOrderId) as Record<string, unknown> | undefined;
        return { applied: true, workOrder: rowRaw ? mapWorkOrder(rowRaw) : null };
      },
    );
  }

  /** 不改步骤终态的状态迁移（如预算拒绝进入 waiting_resource：不写步骤失败）。 */
  async setWorkOrderStatus(input: {
    workOrderId: string;
    status: string;
    waitingReason: string | null;
    resultCode: string | null;
    /** 显式指定 result_json（如全部步骤已成功时补写 evidenceKind）；未提供时按 resultCode 生成。 */
    resultJson?: string | null;
    finishedAt?: number | null;
  }): Promise<CoordinationWorkOrderRow | null> {
    const db = await this.db();
    return this.transaction(db, () => {
      const resultJson =
        input.resultJson !== undefined
          ? input.resultJson
          : input.resultCode
            ? JSON.stringify({ resultCode: input.resultCode })
            : null;
      const sets = ["status = ?", "waiting_reason = ?", "result_json = ?"];
      const params: Array<string | number | null> = [input.status, input.waitingReason, resultJson];
      if (input.finishedAt !== undefined) {
        sets.push("finished_at = ?");
        params.push(input.finishedAt);
      }
      params.push(input.workOrderId);
      db.prepare(
        `UPDATE coord_work_orders SET ${sets.join(", ")}
         WHERE work_order_id = ?
           AND status NOT IN ('succeeded','failed','needs_review','cancelled')`,
      ).run(...params);
      const rowRaw = db
        .prepare(`SELECT * FROM coord_work_orders WHERE work_order_id = ?`)
        .get(input.workOrderId) as Record<string, unknown> | undefined;
      return rowRaw ? mapWorkOrder(rowRaw) : null;
    });
  }

  /** 取消未开始工单：只改 queued/waiting_resource（running 通过 abort signal 收口）。 */
  async cancelPendingWorkOrders(input: {
    groupId: string;
    at: number;
    workOrderId?: string;
  }): Promise<CoordinationWorkOrderRow[]> {
    const db = await this.db();
    return this.transaction(db, () => {
      const params: Array<string | number> = [input.groupId];
      let sql = `SELECT * FROM coord_work_orders
        WHERE group_id = ? AND status IN ('queued','waiting_resource')`;
      if (input.workOrderId) {
        sql += ` AND work_order_id = ?`;
        params.push(input.workOrderId);
      }
      const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
      const cancelled: CoordinationWorkOrderRow[] = [];
      for (const raw of rows) {
        const workOrderId = String(raw.work_order_id);
        db.prepare(
          `UPDATE coord_work_orders
           SET status = 'cancelled', waiting_reason = NULL, result_json = ?, finished_at = ?
           WHERE work_order_id = ?`,
        ).run(JSON.stringify({ resultCode: "cancelled" }), input.at, workOrderId);
        db.prepare(
          `UPDATE coord_work_order_runs
           SET status = 'cancelled', result_code = 'cancelled', finished_at = ?
           WHERE work_order_id = ? AND status IN ('pending','waiting_resource')`,
        ).run(input.at, workOrderId);
        const updated = db
          .prepare(`SELECT * FROM coord_work_orders WHERE work_order_id = ?`)
          .get(workOrderId) as Record<string, unknown>;
        cancelled.push(mapWorkOrder(updated));
      }
      return cancelled;
    });
  }

  async listRunningWorkOrders(
    groupId: string,
    workOrderId?: string,
  ): Promise<CoordinationWorkOrderRow[]> {
    const db = await this.db();
    const params: Array<string> = [groupId];
    let sql = `SELECT * FROM coord_work_orders WHERE group_id = ? AND status = 'running'`;
    if (workOrderId) {
      sql += ` AND work_order_id = ?`;
      params.push(workOrderId);
    }
    const rows = db.prepare(`${sql} ORDER BY created_at ASC, rowid ASC`).all(...params) as Array<
      Record<string, unknown>
    >;
    return rows.map(mapWorkOrder);
  }

  private markRunningNeedsReviewTx(
    db: DatabaseSync,
    workOrderId: string,
    at: number,
    waitingReason: string,
    resultCode: string | null,
    summary: string | null,
    lease?: CoordinationResourceLeaseRef,
  ): boolean {
    if (lease) {
      // 带 fencing 的收口（如租约过期回收）：只标记仍 running 且 pool_slot + fencing_token
      // 与过期租约精确匹配的那一步；命中不到说明步骤已结算或工单已推进到新租约的后续步骤，
      // 必须整体丢弃，不能按 work_order_id 误标后续步骤或新工单状态。
      const runUpdate = db
        .prepare(
          `UPDATE coord_work_order_runs
           SET status = 'needs_review', finished_at = ?,
               result_code = COALESCE(?, result_code),
               summary_json = COALESCE(?, summary_json)
           WHERE work_order_id = ? AND status = 'running'
             AND pool_slot = ? AND fencing_token = ?`,
        )
        .run(
          at,
          resultCode,
          summary ? JSON.stringify({ summary }) : null,
          workOrderId,
          lease.slot,
          lease.fencingToken,
        );
      if (Number(runUpdate.changes) === 0) return false;
      db.prepare(
        `UPDATE coord_work_orders
         SET status = 'needs_review', waiting_reason = ?, result_json = ?, finished_at = ?
         WHERE work_order_id = ? AND status = 'running'`,
      ).run(waitingReason, resultCode ? JSON.stringify({ resultCode }) : null, at, workOrderId);
      return true;
    }
    // 无 fencing 的收口（取消/撤权/执行器失联等）：按 running 状态收口。
    db.prepare(
      `UPDATE coord_work_orders
       SET status = 'needs_review', waiting_reason = ?, result_json = ?, finished_at = ?
       WHERE work_order_id = ? AND status = 'running'`,
    ).run(waitingReason, resultCode ? JSON.stringify({ resultCode }) : null, at, workOrderId);
    db.prepare(
      `UPDATE coord_work_order_runs
       SET status = 'needs_review', finished_at = ?,
           result_code = COALESCE(?, result_code),
           summary_json = COALESCE(?, summary_json)
       WHERE work_order_id = ? AND status = 'running'`,
    ).run(at, resultCode, summary ? JSON.stringify({ summary }) : null, workOrderId);
    return true;
  }

  async markWorkOrderNeedsReview(input: {
    workOrderId: string;
    at: number;
    waitingReason: string;
    resultCode?: string | null;
    summary?: string | null;
    /** 调用方仍持有该步骤租约时传入：仅当步骤的 slot + fencing_token 仍匹配才收口。 */
    lease?: CoordinationResourceLeaseRef;
  }): Promise<CoordinationWorkOrderRow | null> {
    const db = await this.db();
    return this.transaction(db, () => {
      this.markRunningNeedsReviewTx(
        db,
        input.workOrderId,
        input.at,
        input.waitingReason,
        input.resultCode ?? null,
        input.summary ?? null,
        input.lease,
      );
      const row = db
        .prepare(`SELECT * FROM coord_work_orders WHERE work_order_id = ?`)
        .get(input.workOrderId) as Record<string, unknown> | undefined;
      return row ? mapWorkOrder(row) : null;
    });
  }

  // ── 资源租约（coord_resources 唯一写入口） ──

  private reclaimExpiredTx(db: DatabaseSync, now: number, ttlMs: number, groupId?: string): void {
    const cutoff = now - ttlMs;
    const params: Array<number | string> = [cutoff];
    let sql = `SELECT * FROM coord_resources WHERE heartbeat_at < ?`;
    if (groupId) {
      sql += ` AND group_id = ?`;
      params.push(groupId);
    }
    const expired = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    for (const raw of expired) {
      const resourceKey = String(raw.resource_key);
      const fencingToken = Number(raw.fencing_token ?? 0);
      const workOrderId = raw.work_order_id ? String(raw.work_order_id) : null;
      if (workOrderId) {
        this.markRunningNeedsReviewTx(
          db,
          workOrderId,
          now,
          "lease_expired",
          null,
          "租约过期，执行结果待核实",
          { slot: resourceKey, fencingToken },
        );
      }
      db.prepare(`DELETE FROM coord_resources WHERE resource_key = ? AND fencing_token = ?`).run(
        resourceKey,
        fencingToken,
      );
    }
  }

  async reclaimExpiredResourceLeases(input: ReclaimExpiredLeasesInput): Promise<void> {
    const db = await this.db();
    this.transaction(db, () => {
      this.reclaimExpiredTx(db, input.now, input.ttlMs, input.groupId);
    });
  }

  async acquireResourceLease(
    input: AcquireResourceLeaseInput,
  ): Promise<CoordinationResourceAcquireResult> {
    const db = await this.db();
    return this.transaction(db, (): CoordinationResourceAcquireResult => {
      // 先清理过期行：对应 running 工单标 needs_review（不自动重跑）并释放槽位。
      this.reclaimExpiredTx(db, input.now, input.ttlMs);
      if (input.capacity <= 0) {
        return { granted: false, reason: "rejected", retryable: false };
      }
      const rows = db
        .prepare(`SELECT resource_key, fencing_token FROM coord_resources`)
        .all() as Array<Record<string, unknown>>;
      const prefix = `${input.pool}:`;
      const occupied = new Set<number>();
      let maxFencing = 0;
      for (const row of rows) {
        const key = String(row.resource_key);
        maxFencing = Math.max(maxFencing, Number(row.fencing_token ?? 0));
        if (!key.startsWith(prefix)) continue;
        const suffix = key.slice(prefix.length);
        if (/^\d+$/.test(suffix)) occupied.add(Number(suffix));
      }
      let slotIndex = -1;
      for (let index = 0; index < input.capacity; index += 1) {
        if (!occupied.has(index)) {
          slotIndex = index;
          break;
        }
      }
      if (slotIndex < 0) {
        return { granted: false, reason: "budget_exhausted", retryable: true };
      }
      const fencingToken = Math.max(maxFencing + 1, input.fencingTokenHint, 1);
      const slot = `${input.pool}:${slotIndex}`;
      db.prepare(
        `INSERT INTO coord_resources
           (resource_key, owner_token, work_order_id, group_id, fencing_token, acquired_at, heartbeat_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        slot,
        input.ownerToken,
        input.workOrderId,
        input.groupId,
        fencingToken,
        input.now,
        input.now,
      );
      return { granted: true, slot, fencingToken };
    });
  }

  async releaseResourceLease(input: CoordinationResourceLeaseRef): Promise<void> {
    const db = await this.db();
    db.prepare(`DELETE FROM coord_resources WHERE resource_key = ? AND fencing_token = ?`).run(
      input.slot,
      input.fencingToken,
    );
  }

  async heartbeatResourceLease(input: CoordinationResourceLeaseRef, now?: number): Promise<void> {
    const db = await this.db();
    db.prepare(
      `UPDATE coord_resources SET heartbeat_at = ?
       WHERE resource_key = ? AND fencing_token = ?`,
    ).run(nowOf(now), input.slot, input.fencingToken);
  }
}
