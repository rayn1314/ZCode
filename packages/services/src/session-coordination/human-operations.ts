import { randomUUID } from "node:crypto";
import { CoordinationError } from "#src/session-coordination/errors.js";
import {
  operationFailurePayload,
  parseResultJson,
} from "#src/session-coordination/human-public.js";
import type { CoordinationOperationRow, CoordinationRepo } from "#src/session-coordination/repo.js";

export interface BeginOperationResult {
  row: CoordinationOperationRow | null;
  resumed: boolean;
  replayed: boolean;
  result?: unknown;
  /** 本次执行的认领令牌；complete/fail 时校验，防止迟到执行者覆盖别人的结果。 */
  claimOwner?: string;
}

/** 认领租约：覆盖建会话 + 章程投递；超时视为执行者崩溃，可由后续重试接管。 */
const OPERATION_CLAIM_LEASE_MS = 120_000;

/**
 * 人类管理 RPC 的操作幂等账本：同编号同参数重放原结果，不同参数拒绝。
 * 并发保护：pending 行必须先认领执行权；另一个仍在执行的请求会得到 conflict（提示稍后查询结果），
 * 只有租约过期（崩溃遗留）或失败记录才允许接管，避免同一编号并发重复建组长/覆盖结果。
 */
export function createOperationLedger(repo: CoordinationRepo, now: () => number) {
  async function beginOperation(input: {
    operationId?: string;
    kind: string;
    requestHash: string;
  }): Promise<BeginOperationResult> {
    if (!input.operationId) return { row: null, resumed: false, replayed: false };
    const operationId = input.operationId;
    const claimOwner = `op_${randomUUID()}`;
    const at = now();

    const replayCompleted = (row: CoordinationOperationRow): BeginOperationResult => {
      const result = parseResultJson(row.resultJson);
      if (result === undefined) {
        throw new CoordinationError("conflict", "操作已完成但结果记录损坏，无法重放");
      }
      return { row, resumed: false, replayed: true, result };
    };

    const resume = async (row: CoordinationOperationRow): Promise<BeginOperationResult> => {
      if (row.requestHash !== input.requestHash) {
        throw new CoordinationError("conflict", "该操作编号已用于不同参数的请求，请更换操作编号");
      }
      if (row.status === "completed") return replayCompleted(row);
      const claimed = await repo.claimOperation({
        operationId,
        ownerToken: claimOwner,
        leaseMs: OPERATION_CLAIM_LEASE_MS,
        reopenFailed: row.status === "failed",
        now: at,
      });
      if (!claimed.claimed) {
        // 竞争窗口内被别的请求先完成：直接重放结果；否则说明仍在执行中。
        if (claimed.row.status === "completed") return replayCompleted(claimed.row);
        throw new CoordinationError("conflict", "该操作正在进行中，请稍后按原操作编号查询结果");
      }
      return { row: claimed.row, resumed: true, replayed: false, claimOwner };
    };

    const existing = await repo.getOperation(operationId);
    if (existing) return resume(existing);

    const created = await repo.createPendingOperation({
      operationId,
      kind: input.kind,
      requestHash: input.requestHash,
      claimOwner,
      claimExpiresAt: at + OPERATION_CLAIM_LEASE_MS,
      now: at,
    });
    if (created.created) {
      return { row: created.row, resumed: false, replayed: false, claimOwner };
    }
    // 竞争窗口：另一请求刚创建了同编号记录，按既有记录走认领/重放。
    return resume(created.row);
  }

  async function completeOperation(
    operationId: string | undefined,
    result: unknown,
    claimOwner?: string,
  ): Promise<void> {
    if (!operationId) return;
    await repo.completeOperation(operationId, result, now(), claimOwner);
  }

  async function failOperation(
    operationId: string | undefined,
    error: unknown,
    claimOwner?: string,
  ): Promise<void> {
    if (!operationId) return;
    await repo
      .failOperation(operationId, operationFailurePayload(error), now(), claimOwner)
      .catch(() => undefined);
  }

  return { beginOperation, completeOperation, failOperation };
}
