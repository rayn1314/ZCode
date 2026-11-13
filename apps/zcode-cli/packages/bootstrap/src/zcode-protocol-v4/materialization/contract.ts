import type { SessionEvent } from "@zcode/contracts";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import type { ProductProjection } from "../product-projection.js";

export interface CandidateHydrationInput {
  /** 只能传尚未发布的候选，不得传 publisher 当前权威投影。 */
  projection: ProductProjection;
  events: readonly SessionEvent[];
  initialBytesUpperBound: number;
  measureWireSnapshot(snapshot: ConversationSnapshot): number;
  /**
   * wire snapshot 组合方式；缺省 `conversationWireSnapshot`（profile 尾窗）。publisher 的窗口态
   * （冷打开首帧）必须注入自己的组合函数，否则测量口径与实际下发帧不一致。
   */
  composeWireSnapshot?(snapshot: ConversationSnapshot): ConversationSnapshot;
}

/** null 表示候选不满足上限；调用方必须丢弃候选并重新严格重放。 */
export type CandidateHydrationResult = number | null;

export interface ConversationWireIdentity {
  topic: string;
  logEpoch: string;
}

export interface ConversationInputAdmission {
  admissionSeq: number;
  admittedAt: number;
  queueItemId: string;
}
