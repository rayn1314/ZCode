export const sessionCoordinationModule = {
  id: "session-coordination",
  requires: ["shared", "services", "session", "project-storage", "project", "task-facts"],
  provides: ["session-coordination"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
