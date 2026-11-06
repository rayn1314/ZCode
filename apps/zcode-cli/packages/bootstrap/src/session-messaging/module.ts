/**
 * session-messaging 模块清单（architecture-governance managed 模块）。
 * 层：app。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const sessionMessagingModule = {
  id: "session-messaging",
  // mcp-ui：session-tree 关停会话时要收插件 UI 侧的资源占位（在飞工具调用、
  // App-Provided Tools 待执行调用、资源订阅 refcount），依赖它的清理入口。
  requires: ["data-roots", "mcp-ui", "services", "session", "shared", "ui", "zcode-cli"],
  provides: ["session-messaging"],
  publicEntrypoints: ["contract.ts"],
} as const;
