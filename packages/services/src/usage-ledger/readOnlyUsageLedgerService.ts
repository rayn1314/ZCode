import type { LedgerPriceListRequest, LedgerSnapshotRequest } from "@zcode/shared";
import type { IUsageLedgerService } from "./usageLedger.js";

/**
 * 远端账本的只读边界：读取能力完整转发，价格写操作统一拒绝。
 *
 * 桌面/renderer 与 Web/手机都可能拿到远端 attachment 的账本服务，而远端价格写的是
 * 对端主机上的文件；只靠 UI 隐藏按钮不是安全边界。拒绝文案固定为常量，不回传路径、
 * 凭据或远端响应正文，避免错误信息泄漏 attachment 内部细节。
 */
export const REMOTE_USAGE_LEDGER_READONLY_ERROR = "远端用量账本暂只读";

function rejectWrite(): Promise<never> {
  return Promise.reject(new Error(REMOTE_USAGE_LEDGER_READONLY_ERROR));
}

/** 薄封装：不复制、不改写参数与返回值，也不依赖 inner 的 this 绑定。 */
export function createReadOnlyUsageLedgerService(inner: IUsageLedgerService): IUsageLedgerService {
  return {
    listLedgerSources: () => inner.listLedgerSources(),
    getLedgerSnapshot: (request: LedgerSnapshotRequest) => inner.getLedgerSnapshot(request),
    listLedgerPrices: (request: LedgerPriceListRequest) => inner.listLedgerPrices(request),
    setLedgerPrice: rejectWrite,
    deleteLedgerPrice: rejectWrite,
    setLedgerPriceAlias: rejectWrite,
    syncLedgerPrices: rejectWrite,
  };
}
