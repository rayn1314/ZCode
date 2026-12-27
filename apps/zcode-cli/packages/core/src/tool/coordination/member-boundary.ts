import type { ToolMetadata } from "../types.js";

/**
 * 成员只读委派轮放行判据：只认工具元数据里的显式能力声明。
 *
 * - 缺省（MCP、插件、App 提供工具与未来新注册但未声明的工具）能力不可判定 → 拒绝；
 * - 任一声明不满足（允许只读委派且不派生执行会话、不改动工作区）→ 拒绝；
 * - 不读取 `metadata.readOnly`，避免被工具自报或远端 readOnlyHint 绕过。
 */
export function isAllowedInReadOnlyCoordinationDelegation(
  metadata: ToolMetadata | undefined,
): boolean {
  const capabilities = metadata?.coordinationCapabilities;
  if (!capabilities) return false;
  return (
    capabilities.readOnlyDelegation === true &&
    capabilities.spawnsExecutionSession === false &&
    capabilities.modifiesWorkspace === false
  );
}
