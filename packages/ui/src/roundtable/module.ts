/**
 * roundtable 模块清单（architecture-governance managed 模块）。
 * 层：contract（contract.ts）+ ui（其余文件）。修改 requires 时同步更新 architecture-policy.yaml。
 */
export const roundtableModule = {
  id: "roundtable",
  requires: ["services", "shared", "ui"],
  provides: ["roundtable"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
