export const cliCoordinationToolsModule = {
  id: "cli-coordination-tools",
  requires: ["shared", "zcode-cli", "coordination-protocol"],
  provides: ["cli-coordination-tools"],
  publicEntrypoints: ["index.ts"],
} as const;
