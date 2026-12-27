import type { CoordinationWorkOrderPublic } from "@zcode/shared";
import { computeCoordinationCapabilities } from "#src/session-coordination/capabilities.js";
import {
  getCapabilitiesInputSchema,
  getCheckConfigStatusInputSchema,
  getRoundtableSnapshotInputSchema,
  type CoordinationCapabilities,
  type CoordinationRoundtableSnapshot,
} from "#src/session-coordination/contract.js";
import { CoordinationError } from "#src/session-coordination/errors.js";
import {
  approveCheckConfigInputSchema,
  cancelWorkOrderInputSchema,
  listWorkOrdersInputSchema,
  parseInput,
  type CoordinationCheckConfigStatus,
} from "#src/session-coordination/execution-contracts.js";
import { buildRoundtableSnapshot } from "#src/session-coordination/human-projection.js";
import type { HumanCoordinationServiceDeps } from "#src/session-coordination/human-public.js";
import type { CoordinationRepo } from "#src/session-coordination/repo.js";
import { CoordinationWorkOrderEngine } from "#src/session-coordination/work-order-engine.js";

export interface HumanWorkOrderControlContext {
  deps: HumanCoordinationServiceDeps;
  repo: CoordinationRepo;
  now: () => number;
  isRuntimeAvailable: () => boolean;
  audit: (input: {
    groupId: string;
    toolName: string;
    args: unknown;
    rationale?: string;
    resultCode: string;
    resultSummary: string;
  }) => Promise<void>;
}

/**
 * C 阶段人类管理面：执行能力探测、检查配置状态/批准、工单列表与取消、快照装配。
 * 独立成文件与 human-control.ts 同样保持 human-service.ts 行数受控。
 */
export function createHumanWorkOrders(ctx: HumanWorkOrderControlContext) {
  const { deps, repo, now, isRuntimeAvailable, audit } = ctx;
  // 工单引擎与人类控制面/快照/工具共享同一实例；未注入隔离端口时按不可执行降级。
  const engine =
    deps.workOrderEngine ??
    new CoordinationWorkOrderEngine({
      repo,
      coordinationEnabled: () => deps.coordinationEnabled,
      ...(deps.logger ? { logger: deps.logger } : {}),
      now,
    });

  return {
    engine,

    async getCapabilities(rawInput: unknown): Promise<CoordinationCapabilities> {
      parseInput(getCapabilitiesInputSchema, rawInput);
      const probe = await engine.probeExecution();
      const executionAvailable = computeCoordinationCapabilities({
        coordinationEnabled: deps.coordinationEnabled,
        probe,
      }).baseExecutionAvailable;
      return {
        protocolVersion: 1,
        coordinationEnabled: deps.coordinationEnabled,
        runtimeAvailable: isRuntimeAvailable(),
        // B 阶段：新桌默认 delegated，Host 支持自主建员/委派/依赖/停止。
        advisoryOnly: false,
        delegationAvailable: true,
        // C 阶段：执行能力按探针与总开关探测；检查配置读取与复核不依赖隔离。
        executionAvailable,
        workOrdersAvailable: executionAvailable,
        checkConfigAvailable: true,
        leaderWorkspaceAvailable: executionAvailable,
        integrationAvailable: executionAvailable,
      } satisfies CoordinationCapabilities;
    },

    async getRoundtableSnapshot(rawInput: unknown): Promise<CoordinationRoundtableSnapshot> {
      const input = parseInput(getRoundtableSnapshotInputSchema, rawInput);
      const group = await repo.getGroup(input.groupId);
      if (!group) throw new CoordinationError("not_found", "组不存在");
      return buildRoundtableSnapshot({ repo, deps, group, workOrderEngine: engine });
    },

    async getCheckConfigStatus(
      rawInput: unknown,
    ): Promise<{ status: CoordinationCheckConfigStatus }> {
      const input = parseInput(getCheckConfigStatusInputSchema, rawInput);
      const group = await repo.getGroup(input.groupId);
      if (!group) throw new CoordinationError("not_found", "组不存在");
      const status = await engine.getCheckConfigStatusForGroup(group);
      return { status };
    },

    async approveCheckConfig(
      rawInput: unknown,
    ): Promise<{ status: CoordinationCheckConfigStatus }> {
      const input = parseInput(approveCheckConfigInputSchema, rawInput);
      const group = await repo.getGroup(input.groupId);
      if (!group) throw new CoordinationError("not_found", "组不存在");
      const status = await engine.approveCheckConfig(group, input.version, input.rationale);
      await audit({
        groupId: group.groupId,
        toolName: "approveCheckConfig",
        args: { groupId: group.groupId, workspaceKey: group.workspaceKey, version: input.version },
        rationale: input.rationale,
        resultCode: "ok",
        resultSummary: `批准检查配置版本 ${status.currentVersion ?? input.version}`,
      });
      return { status };
    },

    async listWorkOrders(
      rawInput: unknown,
    ): Promise<{ workOrders: CoordinationWorkOrderPublic[] }> {
      const input = parseInput(listWorkOrdersInputSchema, rawInput);
      const group = await repo.getGroup(input.groupId);
      if (!group) throw new CoordinationError("not_found", "组不存在");
      const workOrders = await engine.listWorkOrdersPublic(group.groupId, input.limit ?? 10);
      return { workOrders };
    },

    async cancelWorkOrder(rawInput: unknown): Promise<{ workOrder: CoordinationWorkOrderPublic }> {
      const input = parseInput(cancelWorkOrderInputSchema, rawInput);
      const group = await repo.getGroup(input.groupId);
      if (!group) throw new CoordinationError("not_found", "组不存在");
      const workOrder = await engine.cancelWorkOrder({
        groupId: group.groupId,
        workOrderId: input.workOrderId,
      });
      await audit({
        groupId: group.groupId,
        toolName: "cancelWorkOrder",
        args: { workOrderId: input.workOrderId },
        rationale: input.rationale,
        resultCode: workOrder.status,
        resultSummary: `取消工单 ${input.workOrderId}（当前状态 ${workOrder.status}）`,
      });
      return { workOrder };
    },
  };
}
