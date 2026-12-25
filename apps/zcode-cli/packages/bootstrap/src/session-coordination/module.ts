export const cliCoordinationBootstrapModule = {
  id: "cli-coordination-bootstrap",
  requires: ["shared", "zcode-cli", "coordination-protocol", "cli-coordination-tools"],
  provides: ["cli-coordination-bootstrap"],
  publicEntrypoints: ["index.ts"],
} as const;
