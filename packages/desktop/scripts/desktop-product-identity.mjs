// 产品身份实现的单一来源是仓库根 scripts/product-identity.mjs（fork 身份隔离决策）。
// 保留旧路径作为转发入口，供仍按 packages/desktop/scripts 导入的上游脚本/工具使用；
// 新增或调整导出只改根实现，本文件不要复制实现。
export * from "../../../scripts/product-identity.mjs";
