// Ports - interface definitions for adapters
export * from "./provider-endpoint-routing.port.js";
export * from "./execution.port.js";
export * from "./file-system.port.js";
export * from "./context-source.port.js";
export * from "./http-client.port.js";
export * from "./image-processor.port.js";
export * from "./pdf-document.port.js";
export * from "./permission.port.js";
export * from "./session.port.js";
export * from "./session-mailbox.port.js";
// 跨会话投递端口：core 只依赖它，实现由 bootstrap 注入；漏掉这行消费方拿不到
// SessionMessagePort / 三档 status 类型，投递接线会静默失配。
export * from "./session-message.port.js";
export * from "./session-store.port.js";
export * from "./tool-artifact-store.port.js";
export * from "./subagent.port.js";
// 历史子代理 roster：core 只依赖该只读端口，实现由 bootstrap 注入，用来补齐
// 重启后为空的进程内注册表（spec D8）。
export * from "./subagent-roster.port.js";
export * from "./workflow.port.js";
export * from "./workflow-submit.port.js";
export * from "./workflow-escalate.port.js";
export * from "./workflow-web-search-budget.port.js";
export * from "./dynamic-workflow-run.port.js";
export * from "./dynamic-workflow-snippet.port.js";
// 宿主已配置模型的只读目录：ListModels 与 dwf 的
// `subagent_model` 解析都从这里拿「有哪些模型」。
export * from "./model-catalog.port.js";
export * from "./automation.port.js";
export * from "./mcp.port.js";
export * from "./browser-control.port.js";
export * from "./shared.js";

export * from "./permission-full-access.js";
