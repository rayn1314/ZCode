import type {
  CoordinationCandidateRow,
  CoordinationIntegrationInputRow,
  CoordinationIntegrationPlanRow,
  CoordinationLandingRow,
} from "#src/session-coordination/integration-contracts.js";
import { nowOf, parseJson } from "#src/session-coordination/repo/entities.js";
import { CoordinationExecutionWorkOrdersBase } from "#src/session-coordination/repo/execution-work-orders.js";

function mapPlan(row: Record<string, unknown>): CoordinationIntegrationPlanRow {
  return {
    planId: String(row.plan_id),
    groupId: String(row.group_id),
    version: Number(row.version),
    status: String(row.status),
    targetBranch: row.target_branch ? String(row.target_branch) : null,
    baseCommit: row.base_commit ? String(row.base_commit) : null,
    gateConfigVersion: row.gate_config_version ? String(row.gate_config_version) : null,
    failureKind: row.failure_kind ? String(row.failure_kind) : null,
    reason: row.reason ? String(row.reason) : null,
    reworkDelegationId: row.rework_delegation_id ? String(row.rework_delegation_id) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapInput(row: Record<string, unknown>): CoordinationIntegrationInputRow {
  return {
    inputId: String(row.input_id),
    planId: String(row.plan_id),
    planVersion: Number(row.plan_version),
    orderIndex: Number(row.order_index),
    sessionId: String(row.session_id),
    delegationId: row.delegation_id ? String(row.delegation_id) : null,
    commit: String(row.commit_sha),
    branchName: row.branch_name ? String(row.branch_name) : null,
    status: String(row.status),
    mergedCommit: row.merged_commit ? String(row.merged_commit) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapCandidate(row: Record<string, unknown>): CoordinationCandidateRow {
  return {
    candidateId: String(row.candidate_id),
    planId: String(row.plan_id),
    planVersion: Number(row.plan_version),
    status: String(row.status),
    baseCommit: String(row.base_commit),
    candidateCommit: row.candidate_commit ? String(row.candidate_commit) : null,
    gateConfigVersion: row.gate_config_version ? String(row.gate_config_version) : null,
    executionKey: row.execution_key ? String(row.execution_key) : null,
    inputCommits: parseJson<string[]>(
      row.input_commits_json ? String(row.input_commits_json) : null,
      [],
    ),
    conflictPaths: parseJson<string[]>(
      row.conflict_paths_json ? String(row.conflict_paths_json) : null,
      [],
    ),
    failureKind: row.failure_kind ? String(row.failure_kind) : null,
    reworkDelegationId: row.rework_delegation_id ? String(row.rework_delegation_id) : null,
    reworkAttempt: Number(row.rework_attempt ?? 0),
    failureSignature: row.failure_signature ? String(row.failure_signature) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapLanding(row: Record<string, unknown>): CoordinationLandingRow {
  return {
    landingId: String(row.landing_id),
    planId: String(row.plan_id),
    candidateId: String(row.candidate_id),
    planVersion: Number(row.plan_version),
    groupId: String(row.group_id),
    status: String(row.status),
    targetBranch: String(row.target_branch),
    authorizationJson: row.authorization_json ? String(row.authorization_json) : null,
    beforeCommit: row.before_commit ? String(row.before_commit) : null,
    afterCommit: row.after_commit ? String(row.after_commit) : null,
    blockedReason: row.blocked_reason ? String(row.blocked_reason) : null,
    resultCode: row.result_code ? String(row.result_code) : null,
    attempts: Number(row.attempts ?? 0),
    startedAt: row.started_at == null ? null : Number(row.started_at),
    finishedAt: row.finished_at == null ? null : Number(row.finished_at),
    updatedAt: Number(row.updated_at),
  };
}

export interface UpdateIntegrationPlanPatch {
  status?: string;
  targetBranch?: string | null;
  baseCommit?: string | null;
  gateConfigVersion?: string | null;
  failureKind?: string | null;
  reason?: string | null;
  reworkDelegationId?: string | null;
  updatedAt?: number;
}

export interface UpdateIntegrationInputPatch {
  status?: string;
  mergedCommit?: string | null;
  updatedAt?: number;
}

export interface UpdateLandingPatch {
  status?: string;
  authorizationJson?: string | null;
  beforeCommit?: string | null;
  afterCommit?: string | null;
  blockedReason?: string | null;
  resultCode?: string | null;
  attempts?: number;
  startedAt?: number | null;
  finishedAt?: number | null;
  updatedAt?: number;
}

export interface UpdateCandidatePatch {
  status?: string;
  candidateCommit?: string | null;
  gateConfigVersion?: string | null;
  executionKey?: string | null;
  inputCommits?: string[];
  conflictPaths?: string[];
  failureKind?: string | null;
  reworkDelegationId?: string | null;
  reworkAttempt?: number;
  failureSignature?: string | null;
  updatedAt?: number;
}

/** 集成计划/输入/候选/落地唯一 SQL 写者：全部写操作在事务内完成。 */
export class CoordinationIntegrationBase extends CoordinationExecutionWorkOrdersBase {
  async getIntegrationPlan(planId: string): Promise<CoordinationIntegrationPlanRow | null> {
    const db = await this.db();
    const row = db.prepare(`SELECT * FROM coord_integration_plans WHERE plan_id = ?`).get(planId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapPlan(row) : null;
  }

  async getLatestIntegrationPlan(groupId: string): Promise<CoordinationIntegrationPlanRow | null> {
    const db = await this.db();
    const row = db
      .prepare(
        `SELECT * FROM coord_integration_plans WHERE group_id = ?
         ORDER BY version DESC LIMIT 1`,
      )
      .get(groupId) as Record<string, unknown> | undefined;
    return row ? mapPlan(row) : null;
  }

  async listIntegrationPlans(groupId: string): Promise<CoordinationIntegrationPlanRow[]> {
    const db = await this.db();
    const rows = db
      .prepare(
        `SELECT * FROM coord_integration_plans WHERE group_id = ?
         ORDER BY version ASC`,
      )
      .all(groupId) as Array<Record<string, unknown>>;
    return rows.map(mapPlan);
  }

  async listIntegrationInputs(planId: string): Promise<CoordinationIntegrationInputRow[]> {
    const db = await this.db();
    const rows = db
      .prepare(
        `SELECT * FROM coord_integration_inputs WHERE plan_id = ?
         ORDER BY order_index ASC`,
      )
      .all(planId) as Array<Record<string, unknown>>;
    return rows.map(mapInput);
  }

  async createIntegrationPlanWithInputs(input: {
    plan: CoordinationIntegrationPlanRow;
    inputs: CoordinationIntegrationInputRow[];
  }): Promise<{
    plan: CoordinationIntegrationPlanRow;
    inputs: CoordinationIntegrationInputRow[];
  }> {
    const db = await this.db();
    return this.transaction(db, () => {
      db.prepare(
        `INSERT INTO coord_integration_plans
           (plan_id, group_id, version, status, target_branch, base_commit, gate_config_version,
            failure_kind, reason, rework_delegation_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.plan.planId,
        input.plan.groupId,
        input.plan.version,
        input.plan.status,
        input.plan.targetBranch,
        input.plan.baseCommit,
        input.plan.gateConfigVersion,
        input.plan.failureKind,
        input.plan.reason,
        input.plan.reworkDelegationId,
        input.plan.createdAt,
        input.plan.updatedAt,
      );
      const insertInput = db.prepare(
        `INSERT INTO coord_integration_inputs
           (input_id, plan_id, plan_version, order_index, session_id, delegation_id,
            commit_sha, branch_name, status, merged_commit, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const item of input.inputs) {
        insertInput.run(
          item.inputId,
          item.planId,
          item.planVersion,
          item.orderIndex,
          item.sessionId,
          item.delegationId,
          item.commit,
          item.branchName,
          item.status,
          item.mergedCommit,
          item.createdAt,
          item.updatedAt,
        );
      }
      return input;
    });
  }

  async updateIntegrationPlan(
    planId: string,
    patch: UpdateIntegrationPlanPatch,
  ): Promise<CoordinationIntegrationPlanRow | null> {
    const db = await this.db();
    return this.transaction(db, () => {
      const sets: string[] = [];
      const params: Array<string | number | null> = [];
      const columns: Array<[keyof UpdateIntegrationPlanPatch, string]> = [
        ["status", "status"],
        ["targetBranch", "target_branch"],
        ["baseCommit", "base_commit"],
        ["gateConfigVersion", "gate_config_version"],
        ["failureKind", "failure_kind"],
        ["reason", "reason"],
        ["reworkDelegationId", "rework_delegation_id"],
      ];
      for (const [key, column] of columns) {
        const value = patch[key];
        if (value !== undefined) {
          sets.push(`${column} = ?`);
          params.push(value as string | null);
        }
      }
      sets.push("updated_at = ?");
      params.push(nowOf(patch.updatedAt));
      params.push(planId);
      db.prepare(`UPDATE coord_integration_plans SET ${sets.join(", ")} WHERE plan_id = ?`).run(
        ...params,
      );
      const row = db
        .prepare(`SELECT * FROM coord_integration_plans WHERE plan_id = ?`)
        .get(planId) as Record<string, unknown> | undefined;
      return row ? mapPlan(row) : null;
    });
  }

  async updateIntegrationInput(
    inputId: string,
    patch: UpdateIntegrationInputPatch,
  ): Promise<CoordinationIntegrationInputRow | null> {
    const db = await this.db();
    return this.transaction(db, () => {
      const sets: string[] = [];
      const params: Array<string | number | null> = [];
      if (patch.status !== undefined) {
        sets.push("status = ?");
        params.push(patch.status);
      }
      if (patch.mergedCommit !== undefined) {
        sets.push("merged_commit = ?");
        params.push(patch.mergedCommit);
      }
      sets.push("updated_at = ?");
      params.push(nowOf(patch.updatedAt));
      params.push(inputId);
      db.prepare(`UPDATE coord_integration_inputs SET ${sets.join(", ")} WHERE input_id = ?`).run(
        ...params,
      );
      const row = db
        .prepare(`SELECT * FROM coord_integration_inputs WHERE input_id = ?`)
        .get(inputId) as Record<string, unknown> | undefined;
      return row ? mapInput(row) : null;
    });
  }

  async getCandidate(candidateId: string): Promise<CoordinationCandidateRow | null> {
    const db = await this.db();
    const row = db
      .prepare(`SELECT * FROM coord_candidates WHERE candidate_id = ?`)
      .get(candidateId) as Record<string, unknown> | undefined;
    return row ? mapCandidate(row) : null;
  }

  async getCandidateByExecutionKey(executionKey: string): Promise<CoordinationCandidateRow | null> {
    const db = await this.db();
    const row = db
      .prepare(`SELECT * FROM coord_candidates WHERE execution_key = ?`)
      .get(executionKey) as Record<string, unknown> | undefined;
    return row ? mapCandidate(row) : null;
  }

  async getLatestCandidateForPlan(planId: string): Promise<CoordinationCandidateRow | null> {
    const db = await this.db();
    const row = db
      .prepare(
        `SELECT * FROM coord_candidates WHERE plan_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(planId) as Record<string, unknown> | undefined;
    return row ? mapCandidate(row) : null;
  }

  async createCandidate(input: CoordinationCandidateRow): Promise<CoordinationCandidateRow> {
    const db = await this.db();
    return this.transaction(db, () => {
      db.prepare(
        `INSERT INTO coord_candidates
           (candidate_id, plan_id, plan_version, status, base_commit, candidate_commit,
            gate_config_version, execution_key, input_commits_json, conflict_paths_json,
            failure_kind, rework_delegation_id, rework_attempt, failure_signature,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.candidateId,
        input.planId,
        input.planVersion,
        input.status,
        input.baseCommit,
        input.candidateCommit,
        input.gateConfigVersion,
        input.executionKey,
        JSON.stringify(input.inputCommits),
        JSON.stringify(input.conflictPaths),
        input.failureKind,
        input.reworkDelegationId,
        input.reworkAttempt,
        input.failureSignature,
        input.createdAt,
        input.updatedAt,
      );
      return input;
    });
  }

  async updateCandidate(
    candidateId: string,
    patch: UpdateCandidatePatch,
  ): Promise<CoordinationCandidateRow | null> {
    const db = await this.db();
    return this.transaction(db, () => {
      const sets: string[] = [];
      const params: Array<string | number | null> = [];
      const columns: Array<[keyof UpdateCandidatePatch, string]> = [
        ["status", "status"],
        ["candidateCommit", "candidate_commit"],
        ["gateConfigVersion", "gate_config_version"],
        ["executionKey", "execution_key"],
        ["failureKind", "failure_kind"],
        ["reworkDelegationId", "rework_delegation_id"],
        ["reworkAttempt", "rework_attempt"],
        ["failureSignature", "failure_signature"],
      ];
      for (const [key, column] of columns) {
        const value = patch[key];
        if (value !== undefined) {
          sets.push(`${column} = ?`);
          params.push(value as string | number | null);
        }
      }
      if (patch.inputCommits !== undefined) {
        sets.push("input_commits_json = ?");
        params.push(JSON.stringify(patch.inputCommits));
      }
      if (patch.conflictPaths !== undefined) {
        sets.push("conflict_paths_json = ?");
        params.push(JSON.stringify(patch.conflictPaths));
      }
      sets.push("updated_at = ?");
      params.push(nowOf(patch.updatedAt));
      params.push(candidateId);
      db.prepare(`UPDATE coord_candidates SET ${sets.join(", ")} WHERE candidate_id = ?`).run(
        ...params,
      );
      const row = db
        .prepare(`SELECT * FROM coord_candidates WHERE candidate_id = ?`)
        .get(candidateId) as Record<string, unknown> | undefined;
      return row ? mapCandidate(row) : null;
    });
  }

  async getLatestLandingForPlan(planId: string): Promise<CoordinationLandingRow | null> {
    const db = await this.db();
    const row = db
      .prepare(
        `SELECT * FROM coord_landings WHERE plan_id = ?
         ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
      )
      .get(planId) as Record<string, unknown> | undefined;
    return row ? mapLanding(row) : null;
  }

  async listLandingsForPlan(planId: string): Promise<CoordinationLandingRow[]> {
    const db = await this.db();
    const rows = db
      .prepare(`SELECT * FROM coord_landings WHERE plan_id = ? ORDER BY updated_at ASC`)
      .all(planId) as Array<Record<string, unknown>>;
    return rows.map(mapLanding);
  }

  async getLandingByCandidate(input: {
    groupId: string;
    planVersion: number;
    candidateId: string;
  }): Promise<CoordinationLandingRow | null> {
    const db = await this.db();
    const row = db
      .prepare(
        `SELECT * FROM coord_landings
         WHERE group_id = ? AND plan_version = ? AND candidate_id = ?`,
      )
      .get(input.groupId, input.planVersion, input.candidateId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapLanding(row) : null;
  }

  /** 至多一次落地：按 (group_id, plan_version, candidate_id) 唯一键幂等创建落地记录。 */
  async ensureLanding(input: CoordinationLandingRow): Promise<CoordinationLandingRow> {
    const db = await this.db();
    return this.transaction(db, () => {
      const existing = db
        .prepare(
          `SELECT * FROM coord_landings
           WHERE group_id = ? AND plan_version = ? AND candidate_id = ?`,
        )
        .get(input.groupId, input.planVersion, input.candidateId) as
        | Record<string, unknown>
        | undefined;
      if (existing) return mapLanding(existing);
      db.prepare(
        `INSERT INTO coord_landings
           (landing_id, plan_id, candidate_id, plan_version, group_id, status, target_branch,
            authorization_json, before_commit, after_commit, blocked_reason, result_code,
            attempts, started_at, finished_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.landingId,
        input.planId,
        input.candidateId,
        input.planVersion,
        input.groupId,
        input.status,
        input.targetBranch,
        input.authorizationJson,
        input.beforeCommit,
        input.afterCommit,
        input.blockedReason,
        input.resultCode,
        input.attempts,
        input.startedAt,
        input.finishedAt,
        input.updatedAt,
      );
      return input;
    });
  }

  async updateLanding(
    landingId: string,
    patch: UpdateLandingPatch,
  ): Promise<CoordinationLandingRow | null> {
    const db = await this.db();
    return this.transaction(db, () => {
      const sets: string[] = [];
      const params: Array<string | number | null> = [];
      const columns: Array<[keyof UpdateLandingPatch, string]> = [
        ["status", "status"],
        ["authorizationJson", "authorization_json"],
        ["beforeCommit", "before_commit"],
        ["afterCommit", "after_commit"],
        ["blockedReason", "blocked_reason"],
        ["resultCode", "result_code"],
        ["attempts", "attempts"],
        ["startedAt", "started_at"],
        ["finishedAt", "finished_at"],
      ];
      for (const [key, column] of columns) {
        const value = patch[key];
        if (value !== undefined) {
          sets.push(`${column} = ?`);
          params.push(value as string | number | null);
        }
      }
      sets.push("updated_at = ?");
      params.push(nowOf(patch.updatedAt));
      params.push(landingId);
      db.prepare(`UPDATE coord_landings SET ${sets.join(", ")} WHERE landing_id = ?`).run(
        ...params,
      );
      const row = db.prepare(`SELECT * FROM coord_landings WHERE landing_id = ?`).get(landingId) as
        | Record<string, unknown>
        | undefined;
      return row ? mapLanding(row) : null;
    });
  }
}
