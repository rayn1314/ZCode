import {
  coordinationProtocol,
  type CoordinationAction,
  type CoordinationToolAction,
  type ZCodeProtocolRequest,
} from "@zcode/shared";
import { CoordinationError } from "#src/session-coordination/errors.js";
import type {
  CoordinationBridgeHandlers,
  CoordinationToolCallContext,
  CoordinationToolService,
} from "#src/session-coordination/tool-service.js";
import type { CoordinationRepo } from "#src/session-coordination/repo.js";

interface ReverseClient {
  respond(id: ZCodeProtocolRequest["id"], result: unknown): Promise<void>;
  respondError(
    id: ZCodeProtocolRequest["id"],
    error: { code: number; message: string },
  ): Promise<void>;
}

export interface CoordinationReverseRpcBinding {
  workspacePath: string;
  workspaceIdentity?: string;
  assertCurrent(): void;
}

export interface CoordinationReverseRpcService {
  repo: CoordinationRepo;
  toolService: CoordinationToolService;
  bridgeHandlers: CoordinationBridgeHandlers;
  coordinationEnabled: () => boolean;
}

const TOOL_ACTIONS = new Set<CoordinationAction>([
  "getOverview",
  "readInbox",
  "readMember",
  "ackRequest",
  "sendMember",
  "retryMember",
  "updateMember",
  "escalateHuman",
  "createMember",
  "delegate",
  "stopMember",
  "requestWorkOrder",
  "getWorkOrder",
  "getIntegration",
  "resolveIntegrationConflict",
]);

function isToolAction(action: CoordinationAction): action is CoordinationToolAction {
  return TOOL_ACTIONS.has(action);
}

async function dispatchTool(
  service: CoordinationReverseRpcService,
  action: CoordinationToolAction,
  ctx: CoordinationToolCallContext,
  input: unknown,
): Promise<unknown> {
  switch (action) {
    case "getOverview":
      return service.toolService.getOverview(ctx);
    case "readInbox":
      return service.toolService.readInbox(ctx, input as never);
    case "readMember":
      return service.toolService.readMember(ctx, input as never);
    case "ackRequest":
      return service.toolService.ackRequest(ctx, input as never);
    case "sendMember":
      return service.toolService.sendMember(ctx, input as never);
    case "retryMember":
      return service.toolService.retryMember(ctx, input as never);
    case "updateMember":
      return service.toolService.updateMember(ctx, input as never);
    case "escalateHuman":
      return service.toolService.escalateHuman(ctx, input as never);
    case "createMember":
      return service.toolService.createMember(ctx, input as never);
    case "delegate":
      return service.toolService.delegate(ctx, input as never);
    case "stopMember":
      return service.toolService.stopMember(ctx, input as never);
    case "requestWorkOrder":
      return service.toolService.requestWorkOrder(ctx, input as never);
    case "getWorkOrder":
      return service.toolService.getWorkOrder(ctx, input as never);
    case "getIntegration":
      return service.toolService.getIntegration(ctx, input as never);
    case "resolveIntegrationConflict":
      return service.toolService.resolveIntegrationConflict(ctx, input as never);
  }
}

async function dispatch(
  service: CoordinationReverseRpcService,
  action: CoordinationAction,
  callerSessionId: string,
  callId: string,
  parsed: { input: unknown; method: string },
  signal: AbortSignal,
): Promise<unknown> {
  if (isToolAction(action)) {
    if (!service.coordinationEnabled()) {
      throw new CoordinationError("disabled", "跨会话统筹总开关未启用");
    }
    const group = await service.repo.getGroupByLeader(callerSessionId);
    if (!group || !group.enabled || group.status !== "active") {
      throw new CoordinationError("forbidden", "调用会话不是启用组的当前组长");
    }
    return dispatchTool(service, action, { group, callerSessionId, callId }, parsed.input);
  }
  switch (action) {
    case "bridgeResolve":
      return service.bridgeHandlers.resolve(callerSessionId);
    case "bridgeInboxDrain": {
      const input = parsed.input as { limit: number };
      return service.bridgeHandlers.drainInbox(callerSessionId, input.limit);
    }
    case "bridgeInboxRestore": {
      const input = parsed.input as { groupId: string; inboxIds: string[] };
      return service.bridgeHandlers.restoreInbox(callerSessionId, input);
    }
    case "bridgeDelegationCheck": {
      const input = parsed.input as { sessionId: string; commandId: string };
      return service.bridgeHandlers.checkDelegation(callerSessionId, input);
    }
    case "bridgeRunLeaderCommand":
      return service.bridgeHandlers.runLeaderCommand(callerSessionId, parsed.input as never, {
        callId,
        signal,
      });
  }
}

export function createCoordinationReverseRpc(options: {
  client: ReverseClient;
  service: () => CoordinationReverseRpcService | undefined;
  bind: (request: {
    callerSessionId: string;
    callId: string;
    turnId?: string;
    trace?: ZCodeProtocolRequest["trace"];
    signal: AbortSignal;
  }) => Promise<CoordinationReverseRpcBinding>;
  onResponseError: (error: unknown) => void;
}) {
  const pending = new Map<
    string,
    { controller: AbortController; binding?: CoordinationReverseRpcBinding }
  >();
  let disposed = false;

  async function sendFailure(
    request: ZCodeProtocolRequest,
    action: CoordinationAction,
    code: string,
    message: string,
  ): Promise<void> {
    const entry = coordinationProtocol[action];
    const envelope = entry.result.safeParse({
      ok: false,
      error: { code, message },
    });
    if (envelope.success) {
      await options.client.respond(request.id, envelope.data);
      return;
    }
    await options.client.respond(request.id, {
      ok: false,
      error: { code, message },
    });
  }

  return {
    handle(request: ZCodeProtocolRequest): boolean {
      const action = (Object.keys(coordinationProtocol) as CoordinationAction[]).find(
        (key) => coordinationProtocol[key].method === request.method,
      );
      if (!action) return false;
      const entry = coordinationProtocol[action];
      const parsed = entry.params.safeParse(request.params);
      if (!parsed.success) {
        void options.client
          .respondError(request.id, { code: -32602, message: "Invalid coordination parameters" })
          .catch(options.onResponseError);
        return true;
      }
      const key = JSON.stringify([parsed.data.callerSessionId, parsed.data.callId]);
      void (async () => {
        if (disposed) throw new CoordinationError("unavailable", "CLI connection closed");
        if (pending.has(key)) {
          await sendFailure(request, action, "conflict", "Tool call is already in flight");
          return;
        }
        const service = options.service();
        if (!service) {
          await sendFailure(request, action, "unavailable", "Session coordination is unavailable");
          return;
        }
        const controller = new AbortController();
        const call: { controller: AbortController; binding?: CoordinationReverseRpcBinding } = {
          controller,
        };
        pending.set(key, call);
        try {
          const binding = await options.bind({
            callerSessionId: parsed.data.callerSessionId,
            callId: parsed.data.callId,
            turnId: parsed.data.turnId,
            trace: request.trace,
            signal: controller.signal,
          });
          call.binding = binding;
          binding.assertCurrent();
          if (controller.signal.aborted) {
            await sendFailure(request, action, "unavailable", "Coordination call cancelled");
            return;
          }
          const result = await dispatch(
            service,
            action,
            parsed.data.callerSessionId,
            parsed.data.callId,
            { input: parsed.data.input, method: entry.method },
            controller.signal,
          );
          if (controller.signal.aborted) return;
          binding.assertCurrent();
          await options.client.respond(request.id, entry.result.parse({ ok: true, result }));
        } catch (error) {
          options.onResponseError(error);
          const code = error instanceof CoordinationError ? error.code : "unavailable";
          const message =
            error instanceof CoordinationError ? error.message : "Session coordination failed";
          await sendFailure(request, action, code, message);
        } finally {
          if (pending.get(key) === call) pending.delete(key);
        }
      })().catch(options.onResponseError);
      return true;
    },
    dispose() {
      disposed = true;
      for (const call of pending.values()) call.controller.abort();
      pending.clear();
    },
  };
}
