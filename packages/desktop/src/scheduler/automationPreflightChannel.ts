// scheduler 进程内的预检配对通道（spec automation-start-plan-window-dispatch.md D3）：
// executor.preflightAutomation 发出 automation-preflight-request 后挂起等待 main 回报，
// 用 preflightId 配对；超时按 transient 结算——预检卡死不能把 automation 永久挂在认领上。
// 抽成独立模块只为可测性：timeoutMs 注入后单测可用毫秒级超时，生产固定 30s。
import { randomUUID } from "node:crypto";
import type { ModelSelection, ZCodeAutomation } from "@zcode/shared";
import type { AutomationDispatchEntitlement } from "@zcode/services/node";
import type { MainToSchedulerMessage, SchedulerToMainMessage } from "./schedulerProtocol.js";

export const AUTOMATION_PREFLIGHT_TIMEOUT_MS = 30_000;

export interface AutomationPreflightRequest {
  automation: ZCodeAutomation;
  modelSelection?: ModelSelection;
}

interface PendingPreflight {
  settle: (result: AutomationDispatchEntitlement) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface AutomationPreflightChannel {
  /** 发出预检请求并等待回报；同一通道可并发挂起多个请求（不同 automation 各自配对）。 */
  request(request: AutomationPreflightRequest): Promise<AutomationDispatchEntitlement>;
  /** main → scheduler 的预检结果入口；无配对项的迟到回报直接丢弃（幂等）。 */
  resolve(msg: Extract<MainToSchedulerMessage, { type: "automation-preflight-result" }>): void;
  /** 退出路径清空全部在途定时器；进程随即退出，不再 settle。 */
  clear(): void;
}

export function createAutomationPreflightChannel(options: {
  postMessage: (message: SchedulerToMainMessage) => void;
  timeoutMs?: number;
}): AutomationPreflightChannel {
  const timeoutMs = options.timeoutMs ?? AUTOMATION_PREFLIGHT_TIMEOUT_MS;
  const pending = new Map<string, PendingPreflight>();

  return {
    request(request) {
      return new Promise<AutomationDispatchEntitlement>((resolve) => {
        const preflightId = randomUUID();
        const timer = setTimeout(() => {
          // 先摘除配对项再 settle：迟到回报按「无配对项」幂等丢弃，不会二次 settle。
          if (pending.delete(preflightId)) {
            resolve({
              ok: false,
              kind: "transient",
              error: `automation preflight timed out after ${timeoutMs}ms`,
            });
          }
        }, timeoutMs);
        pending.set(preflightId, { settle: resolve, timer });
        const automation = request.automation;
        options.postMessage({
          type: "automation-preflight-request",
          preflightId,
          automationId: automation.automationId,
          workspacePath: automation.workspacePath,
          ...(automation.workspaceIdentity
            ? { workspaceIdentity: automation.workspaceIdentity }
            : {}),
          ...(automation.hostId ? { hostId: automation.hostId } : {}),
          ...(request.modelSelection ? { modelSelection: request.modelSelection } : {}),
        });
      });
    },

    resolve(msg) {
      const entry = pending.get(msg.preflightId);
      if (!entry) return;
      pending.delete(msg.preflightId);
      clearTimeout(entry.timer);
      if (msg.ok) {
        entry.settle({ ok: true, selection: msg.selection });
        return;
      }
      entry.settle(
        msg.kind === "defer"
          ? { ok: false, kind: "defer", effectiveAt: msg.effectiveAt, reason: msg.reason }
          : { ok: false, kind: msg.kind, error: msg.error },
      );
    },

    clear() {
      for (const [, entry] of pending) clearTimeout(entry.timer);
      pending.clear();
    },
  };
}
