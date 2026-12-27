// N05 / NQ：普通主 turn 报错时，已 accepted 的 future queue 不得被清空，也不得暂停自动消费。
// 证据层：上游 replay 500 + delay、V4 queue DOM 投影、task runtimeStatus、自动续跑请求。
// spec: apps/zcode-cli/packages/bootstrap/spec/queue-no-pause-on-turn-error.md
import { clearAppData } from "#e2e/helpers/desktop-app";
import {
  waitForUpstreamNetworkCapture,
  waitForUpstreamNetworkRequestStarted,
} from "#e2e/helpers/upstream-capture";
import {
  getV4ConversationState,
  getV4QueueAutoDrain,
  getV4QueueItems,
  hasV4PausedQueueBanner,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
  waitForV4QueueCount,
} from "#e2e/helpers/v4-conversation";

const SOURCE_MARKER = "E2E_TURN_ERROR_QUEUE_SOURCE";
const QUEUED_MARKER = "E2E_TURN_ERROR_QUEUE_FOLLOWUP";
const RECOVERED_REPLY = "TURN_ERROR_QUEUE_RECOVERED";

describe("NQ：turn error 保留 future queue", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("主轮 500 失败后保留 queue，不暂停自动消费并按 FIFO 继续", async function () {
    this.timeout(120000);
    await prepareV4ConversationE2E();

    await sendV4Prompt(`${SOURCE_MARKER}: 触发一个可恢复的 provider error。`);
    await waitForUpstreamNetworkRequestStarted(SOURCE_MARKER);

    // replay fixture 在响应头前延迟，给 renderer 留出 running admission 窗口。
    await sendV4Prompt(`${QUEUED_MARKER}: 错误后按队首恢复。`);
    await waitForV4QueueCount(1);

    // runtimeStatus 在 renderer 侧会把 terminal error 收口为 idle；500 抓包是错误事实。
    const failedRequest = await waitForUpstreamNetworkCapture(SOURCE_MARKER);
    expect(failedRequest.statusCode).toBe(500);

    // 错误落地的瞬间队列项就可能被自动提升，暂停态不是稳定可观测状态；
    // 因此从错误可见起持续采样，任何一次 autoDrain=false 或暂停提示条都算违反契约。
    const pausedObservations: string[] = [];
    await browser.waitUntil(
      async () => {
        const banner = await hasV4PausedQueueBanner();
        const autoDrain = await getV4QueueAutoDrain();
        if (banner || autoDrain === false) {
          pausedObservations.push(`banner=${banner} autoDrain=${String(autoDrain)}`);
        }
        return (await getV4ConversationState()).queueCount === 0;
      },
      {
        timeout: 60000,
        timeoutMsg: "turn error 后 queue 没有按 FIFO 自动消费到空",
      },
    );

    // 不点「继续」：错误终态由自动续跑提升队首，下一轮请求带的就是这条排队消息。
    await waitForV4AssistantMessageContaining(RECOVERED_REPLY, 60000);
    expect(pausedObservations).toEqual([]);
    expect((await getV4QueueItems())[0]?.text).toBeUndefined();
    await waitForV4ConversationState(
      (snapshot) => snapshot.queueCount === 0 && snapshot.runtimeStatus !== "streaming",
      "错误后 queue 没有按 FIFO 消费到空",
      30000,
    );
  });
});
