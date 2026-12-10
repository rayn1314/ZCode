// 类型声明随实现一并转发到仓库根 scripts/product-identity.mjs（fork 身份单源）。
// 旧路径曾自带一份声明，接口已与根实现分叉（缺 dataRootSuffix 等），故改为纯转发，
// 避免旧声明把 main 侧调用点带偏。改根 .mjs 导出时无需再同步本文件。
export * from "../../../scripts/product-identity.mjs";
