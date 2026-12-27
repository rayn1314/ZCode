import type {
  CoordinationResourceAcquireInput,
  CoordinationResourceAcquireResult,
  CoordinationResourceAdmissionPort,
  CoordinationResourceLeaseRef,
  CoordinationResourceProbeResult,
} from "@zcode/shared";
import {
  DEFAULT_COORDINATION_POLICY,
  resolveCoordinationPolicy,
} from "#src/session-coordination/policy.js";
import type { CoordinationRepo } from "#src/session-coordination/repo.js";

const DEFAULT_LEASE_TTL_MS = 60_000;

export interface LocalResourceAdmissionPortOptions {
  repo: CoordinationRepo;
  now?: () => number;
  /** 租约过期阈值；与执行器默认 60s 对齐。 */
  leaseTtlMs?: number;
  /** 探测展示用的池容量；缺省取默认策略。 */
  pools?: Record<string, number>;
}

// 进程内单调递增的 fencing 种子：即使槽位被释放删除，旧租约 token 也不可能复现。
let fencingFloor = 0;
function nextFencingHint(at: number): number {
  fencingFloor = Math.max(fencingFloor + 1, at, 1);
  return fencingFloor;
}

/**
 * 本地资源准入端口：直接使用 coord_resources 事务（由 CoordinationRepo/execution 唯一写）。
 * 槽位为 `<pool>:<slotIndex>`，容量来自所属组策略 resourcePools。
 */
export function createLocalResourceAdmissionPort(
  options: LocalResourceAdmissionPortOptions,
): CoordinationResourceAdmissionPort {
  const now = options.now ?? (() => Date.now());
  const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const pools = options.pools ?? { ...DEFAULT_COORDINATION_POLICY.resourcePools };

  return {
    async probe(input): Promise<CoordinationResourceProbeResult> {
      if (input?.groupId) {
        const group = await options.repo.getGroup(input.groupId);
        const policy = resolveCoordinationPolicy(group ? JSON.stringify(group.policy) : null);
        return { available: true, pools: { ...(policy.resourcePools as Record<string, number>) } };
      }
      return { available: true, pools: { ...pools } };
    },

    async acquire(
      input: CoordinationResourceAcquireInput,
    ): Promise<CoordinationResourceAcquireResult> {
      const group = await options.repo.getGroup(input.groupId);
      const policy = resolveCoordinationPolicy(group ? JSON.stringify(group.policy) : null);
      const poolsMap = policy.resourcePools as Record<string, number>;
      const capacity = poolsMap[input.pool] ?? 0;
      if (capacity <= 0) {
        return { granted: false, reason: "rejected", retryable: false };
      }
      const at = now();
      return options.repo.acquireResourceLease({
        pool: input.pool,
        capacity,
        ownerToken: input.ownerToken,
        workOrderId: input.workOrderId,
        groupId: input.groupId,
        ttlMs: leaseTtlMs,
        now: at,
        fencingTokenHint: nextFencingHint(at),
      });
    },

    async release(input: CoordinationResourceLeaseRef): Promise<void> {
      await options.repo.releaseResourceLease(input);
    },

    async heartbeat(input: CoordinationResourceLeaseRef): Promise<void> {
      await options.repo.heartbeatResourceLease(input, now());
    },
  };
}
