import type { RoundtableProjectSyncProps, RoundtableWorkspaceProps } from "./contract.js";
import {
  buildPendingItems,
  resolveRoundtableCapabilityView,
  RoundtableWorkspace,
} from "./index.js";

export function exampleRoundtableCapability(snapshot: Parameters<typeof buildPendingItems>[0]) {
  return {
    pendingCount: buildPendingItems(snapshot).length,
    capability: resolveRoundtableCapabilityView({
      state: "ready",
      capabilities: {
        protocolVersion: 1,
        coordinationEnabled: true,
        runtimeAvailable: true,
        advisoryOnly: true,
      },
      disconnected: false,
    }),
  };
}

export function exampleRoundtableWorkspaceProps(
  props: RoundtableWorkspaceProps,
): RoundtableProjectSyncProps {
  return {
    workspaceKey: props.workspaceKey,
    workspacePath: props.workspacePath,
    workspaceIdentity: props.workspaceIdentity,
    services: props.services,
    activeTaskId: props.activeTaskId,
  };
}

export { RoundtableWorkspace };
