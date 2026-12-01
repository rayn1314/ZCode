/**
 * usage-ledger 公开入口：跨模块只从这里访问本模块（策略 publicEntrypoints 同时登记了 contract.ts）。
 *
 * 契约（服务描述符、方法与不变量）在 `./contract.js`；host 侧实现工厂在 `./usageLedgerService.js`。
 * 远端 Server 与本机一样注册该服务；远端接入时用 `createReadOnlyUsageLedgerService` 包一层只读 facade。
 */
export { IUsageLedgerService } from "./contract.js";
export {
  createUsageLedgerService,
  type UsageLedgerServiceDependencies,
} from "./usageLedgerService.js";
export {
  createReadOnlyUsageLedgerService,
  shouldExposeUsageLedgerReadOnly,
  REMOTE_USAGE_LEDGER_READONLY_ERROR,
} from "./readOnlyUsageLedgerService.js";
