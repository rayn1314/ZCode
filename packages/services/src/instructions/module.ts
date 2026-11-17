/**
 * instructions 模块清单（architecture-governance managed 模块）。
 * 层：app。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const instructionsModule = {
  id: "instructions",
  requires: ["services", "shared", "ui", "settings-scope"],
  provides: ["instructions"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
