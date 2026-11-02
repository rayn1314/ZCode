import { Emitter } from "@zcode/rpc";
import { describe, expect, it } from "vitest";
import type { ZCodeProtocolMessage } from "@zcode/shared";
import {
  ZCodeProtocolClient,
  isZCodeProtocolClientUnavailableError,
} from "../src/zcode-agent/zcodeProtocolClient.js";
import type {
  ZCodeProtocolTransport,
  ZCodeProtocolTransportClosedEvent,
} from "../src/zcode-agent/zcodeProtocolTransport.js";

/**
 * 假 transport：只暴露"能被对方关掉"这一个能力。
 * 真实场景里关掉它的是子进程退出（stdio EOF）、远端连接断开或 Host 主动 dispose。
 */
function createFakeTransport() {
  const messageEmitter = new Emitter<ZCodeProtocolMessage>();
  const closeEmitter = new Emitter<ZCodeProtocolTransportClosedEvent>();
  let closed = false;
  const sent: ZCodeProtocolMessage[] = [];
  const transport: ZCodeProtocolTransport & {
    close(event?: ZCodeProtocolTransportClosedEvent): void;
  } = {
    kind: "stdio",
    onMessage: messageEmitter.event,
    onClose: closeEmitter.event,
    async send(message) {
      if (closed) throw new Error("ZCode agent stdio transport is closed");
      sent.push(message);
    },
    dispose() {
      closed = true;
    },
    close(event = {}) {
      if (closed) return;
      closed = true;
      closeEmitter.fire(event);
    },
  };
  return { transport, sent, messageEmitter, closeEmitter };
}

const COMMAND_REQUEST_METHOD = "v4/command";

describe("ZCodeProtocolClient 关闭态", () => {
  it("transport 关闭后 isClosed 为真，但 isDisposed 保持为假", () => {
    const { transport } = createFakeTransport();
    const client = new ZCodeProtocolClient(transport);

    expect(client.isClosed).toBe(false);
    expect(client.isDisposed).toBe(false);

    transport.close({ code: 0, reason: "stdout_closed" });

    // 关键契约：连接是被对方关掉的，Host 并没有主动回收它。
    // 复用判据若只看 isDisposed，就会把这条死连接当成可用连接发出去。
    expect(client.isClosed).toBe(true);
    expect(client.isDisposed).toBe(false);
  });

  it("关闭后的请求以统一文案失败，并归类为「连接不可用」", async () => {
    const { transport } = createFakeTransport();
    const client = new ZCodeProtocolClient(transport);
    transport.close({ code: 0 });

    const error = await client.request("v4/command", {}).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(Error);
    expect(isZCodeProtocolClientUnavailableError(error)).toBe(true);
    expect((error as Error).message).toBe("ZCode agent stdio transport is closed");
  });

  it("主动 dispose 与被动关闭同属「不可用」，上层只需一处判定", async () => {
    const { transport } = createFakeTransport();
    const client = new ZCodeProtocolClient(transport);
    client.dispose();

    expect(client.isClosed).toBe(true);
    const error = await client.request("v4/command", {}).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(isZCodeProtocolClientUnavailableError(error)).toBe(true);
  });

  it("连接正常时能真实发出请求，不被关闭态误伤", async () => {
    const { transport, sent } = createFakeTransport();
    const client = new ZCodeProtocolClient(transport);
    void client.request("v4/command", {}).catch(() => undefined);
    await Promise.resolve();

    expect(client.isClosed).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ method: COMMAND_REQUEST_METHOD, params: {} });
  });
});
