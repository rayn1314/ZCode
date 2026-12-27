import type { DatabaseSync } from "node:sqlite";
import { CoordinationError } from "#src/session-coordination/errors.js";
import {
  CoordinationEntitiesBase,
  mapOperation,
  nowOf,
  type CoordinationOperationRow,
} from "#src/session-coordination/repo/entities.js";

function stringifyOperationResult(result: unknown): string {
  try {
    return JSON.stringify(result ?? {});
  } catch {
    return "{}";
  }
}

/** 人类操作幂等账本：同一 operationId 只落一行，重试时读取/认领/补齐而不是重复执行。 */
export class CoordinationOperationsBase extends CoordinationEntitiesBase {
  private getOperationInTx(db: DatabaseSync, operationId: string): CoordinationOperationRow | null {
    const row = db
      .prepare(`SELECT * FROM coord_operations WHERE operation_id = ?`)
      .get(operationId) as Record<string, unknown> | undefined;
    return row ? mapOperation(row) : null;
  }

  async getOperation(operationId: string): Promise<CoordinationOperationRow | null> {
    const db = await this.db();
    return this.getOperationInTx(db, operationId);
  }

  async createPendingOperation(input: {
    operationId: string;
    kind: string;
    requestHash: string;
    groupId?: string | null;
    leaderSessionId?: string | null;
    claimOwner?: string | null;
    claimExpiresAt?: number | null;
    now?: number;
  }): Promise<{ created: boolean; row: CoordinationOperationRow }> {
    const db = await this.db();
    const at = nowOf(input.now);
    return this.transaction(db, () => {
      const existing = this.getOperationInTx(db, input.operationId);
      if (existing) return { created: false, row: existing };
      db.prepare(
        `INSERT INTO coord_operations(operation_id, group_id, leader_session_id, kind, request_hash,
           status, result_json, claim_owner, claim_expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', NULL, ?, ?, ?, ?)`,
      ).run(
        input.operationId,
        input.groupId ?? null,
        input.leaderSessionId ?? null,
        input.kind,
        input.requestHash,
        input.claimOwner ?? null,
        input.claimExpiresAt ?? null,
        at,
        at,
      );
      return { created: true, row: this.getOperationInTx(db, input.operationId)! };
    });
  }

  /**
   * 认领执行权：同一 operationId 同一时刻只允许一个调用方推进（单进程并发与多窗口共享同库都生效）。
   * - completed：不可认领，返回当前行供调用方重放结果；
   * - failed：reopenFailed=true 时重置 pending 并认领，否则不可认领；
   * - pending：无认领或租约已过期（上次执行视为崩溃）才可接管；未过期且非本人则拒绝。
   */
  async claimOperation(input: {
    operationId: string;
    ownerToken: string;
    leaseMs: number;
    reopenFailed?: boolean;
    now?: number;
  }): Promise<{ claimed: boolean; row: CoordinationOperationRow }> {
    const db = await this.db();
    const at = nowOf(input.now);
    return this.transaction(db, () => {
      const existing = this.getOperationInTx(db, input.operationId);
      if (!existing) throw new CoordinationError("not_found", "操作记录不存在");
      if (existing.status === "completed") return { claimed: false, row: existing };
      if (existing.status === "failed" && !input.reopenFailed) {
        return { claimed: false, row: existing };
      }
      const activeClaim =
        existing.status === "pending" &&
        existing.claimOwner !== null &&
        existing.claimOwner !== input.ownerToken &&
        existing.claimExpiresAt !== null &&
        existing.claimExpiresAt > at;
      if (activeClaim) return { claimed: false, row: existing };
      db.prepare(
        `UPDATE coord_operations
         SET status = 'pending', result_json = NULL, claim_owner = ?, claim_expires_at = ?, updated_at = ?
         WHERE operation_id = ?`,
      ).run(input.ownerToken, at + input.leaseMs, at, input.operationId);
      return { claimed: true, row: this.getOperationInTx(db, input.operationId)! };
    });
  }

  async attachOperationLeader(
    operationId: string,
    patch: { groupId?: string; leaderSessionId?: string },
    now?: number,
    claimOwner?: string,
  ): Promise<CoordinationOperationRow> {
    const db = await this.db();
    const at = nowOf(now);
    return this.transaction(db, () => {
      const existing = this.getOperationInTx(db, operationId);
      if (!existing) throw new CoordinationError("not_found", "操作记录不存在");
      // 认领过期被接管后，旧执行者不能再改写操作绑定，避免产生孤儿组长/组记录。
      if (claimOwner !== undefined && existing.claimOwner !== claimOwner) {
        throw new CoordinationError("conflict", "操作认领已失效，不能继续写入");
      }
      db.prepare(
        `UPDATE coord_operations SET group_id = ?, leader_session_id = ?, updated_at = ?
         WHERE operation_id = ?`,
      ).run(
        patch.groupId !== undefined ? patch.groupId : existing.groupId,
        patch.leaderSessionId !== undefined ? patch.leaderSessionId : existing.leaderSessionId,
        at,
        operationId,
      );
      return this.getOperationInTx(db, operationId)!;
    });
  }

  /**
   * 完成操作：已完成结果不可被迟到/重复回调覆盖；认领人不匹配的旧执行者也不能改写。
   * 返回当前行（可能是被别的执行者先完成的结果），由调用方决定如何返回。
   */
  async completeOperation(
    operationId: string,
    result: unknown,
    now?: number,
    claimOwner?: string,
  ): Promise<CoordinationOperationRow> {
    const db = await this.db();
    const at = nowOf(now);
    return this.transaction(db, () => {
      const existing = this.getOperationInTx(db, operationId);
      if (!existing) throw new CoordinationError("not_found", "操作记录不存在");
      if (existing.status === "completed") return existing;
      // 显式传入认领人时严格要求匹配（claim_owner 为 NULL 视为不匹配），
      // 防止失败清空认领后，旧执行者迟到的 complete 把 failed 覆盖成 completed。
      if (claimOwner !== undefined && existing.claimOwner !== claimOwner) {
        return existing;
      }
      db.prepare(
        `UPDATE coord_operations
         SET status = 'completed', result_json = ?, claim_owner = NULL, claim_expires_at = NULL, updated_at = ?
         WHERE operation_id = ?`,
      ).run(stringifyOperationResult(result), at, operationId);
      return this.getOperationInTx(db, operationId)!;
    });
  }

  /** 失败操作：只在仍为 pending 且认领人匹配时落 failed；不得覆盖已完成结果。 */
  async failOperation(
    operationId: string,
    result: unknown,
    now?: number,
    claimOwner?: string,
  ): Promise<CoordinationOperationRow> {
    const db = await this.db();
    const at = nowOf(now);
    return this.transaction(db, () => {
      const existing = this.getOperationInTx(db, operationId);
      if (!existing) throw new CoordinationError("not_found", "操作记录不存在");
      if (existing.status === "completed" || existing.status === "failed") return existing;
      if (claimOwner !== undefined && existing.claimOwner !== claimOwner) {
        return existing;
      }
      db.prepare(
        `UPDATE coord_operations
         SET status = 'failed', result_json = ?, claim_owner = NULL, claim_expires_at = NULL, updated_at = ?
         WHERE operation_id = ?`,
      ).run(stringifyOperationResult(result), at, operationId);
      return this.getOperationInTx(db, operationId)!;
    });
  }
}
