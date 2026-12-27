import type {
  CoordinationCheckConfigRow,
  CoordinationLeaderWorkspaceRow,
  CoordinationLeaderWorkspaceStatus,
} from "#src/session-coordination/execution-contracts.js";
import { CoordinationError } from "#src/session-coordination/errors.js";
import { nowOf } from "#src/session-coordination/repo/entities.js";
import { CoordinationIntegrationBase } from "#src/session-coordination/repo/integration.js";

export type { EnqueueWorkOrderResult } from "#src/session-coordination/repo/execution-work-orders.js";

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
    approvedGroupId: row.approved_group_id ? String(row.approved_group_id) : null,
    approvalRationale: row.approval_rationale ? String(row.approval_rationale) : null,
  };
}

/**
 * 圆桌工作台 C 阶段 SQL 写入口：受管副本与检查配置批准记录。
 * 工单/步骤/资源租约见 `execution-work-orders.ts`，公开方法经继承链汇入 `CoordinationRepo`。
 */
export class CoordinationExecutionBase extends CoordinationIntegrationBase {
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
    approvedGroupId?: string | null;
    approvalRationale?: string | null;
  }): Promise<CoordinationCheckConfigRow> {
    const db = await this.db();
    this.transaction(db, () => {
      db.prepare(
        `INSERT INTO coord_check_configs
           (workspace_key, config_path, config_version, config_json, approved_by, approved_at,
            approved_group_id, approval_rationale)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_key) DO UPDATE SET
           config_path = excluded.config_path,
           config_version = excluded.config_version,
           config_json = excluded.config_json,
           approved_by = excluded.approved_by,
           approved_at = excluded.approved_at,
           approved_group_id = excluded.approved_group_id,
           approval_rationale = excluded.approval_rationale`,
      ).run(
        input.workspaceKey,
        input.configPath,
        input.configVersion,
        input.configJson,
        input.approvedBy ?? "human",
        input.approvedAt,
        input.approvedGroupId ?? null,
        input.approvalRationale ?? null,
      );
    });
    const row = await this.getCheckConfig(input.workspaceKey);
    if (!row) throw new CoordinationError("internal_error", "检查配置批准记录写入失败");
    return row;
  }
}
