import { IReasoningTranslationService } from "./contract.js";
import { createReasoningTranslationService } from "./reasoningTranslationService.js";

/**
 * 装配示例：Host 用统一出站通道与凭据仓库构造服务后注册到 ServiceCollection。
 * 真实装配见 packages/services/src/node.ts（注入 hostApiNetworkTransport.fetch 与 credentialService）。
 */
export const exampleReasoningTranslationService = {
  descriptor: IReasoningTranslationService,
  create: () => createReasoningTranslationService(),
};
