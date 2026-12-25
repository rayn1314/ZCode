export const coordinationProtocolModule = {
  id: "coordination-protocol",
  requires: ["shared"],
  provides: ["coordination-protocol"],
  publicEntrypoints: ["contract.ts"],
} as const;
