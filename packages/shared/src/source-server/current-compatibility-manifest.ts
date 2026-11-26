import { createCompatibilityManifest } from "./compatibility.js";
import { ZCODE_PROTOCOL_SURFACE } from "./protocol-surface.js";

/**
 * 本端（客户端或服务端）对外的兼容清单。
 *
 * 单独成文件而不是挂在 `compatibility.ts`：`compatibility.ts` 会被 `server-remote.ts` 在模块
 * 求值期引用，一旦它反向拉入协议图（`protocol-surface` → 命令表 → 协议 barrel →
 * `validationAppSettings` → `source-server/contracts` → `server-remote`）就成环，
 * 兼容 schema 在求值期会是 undefined。把「取协议面」这件事挪到只由入口侧引用的这里，
 * 环就断在叶子模块上。
 */
export const ZCODE_COMPATIBILITY_MANIFEST = Object.freeze(
  createCompatibilityManifest(undefined, undefined, undefined, ZCODE_PROTOCOL_SURFACE),
);
