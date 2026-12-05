import { ChannelClient, ChannelServer, Emitter, ProxyChannel, createQueuePair } from "@zcode/rpc";
import { describe, expect, it } from "vitest";
import {
  createZCodeAgentConnectionScope,
  type ZCodeAgentV4ClientMode,
} from "../src/zcode-agent/zcodeAgentConnectionScope.js";
import {
  IZCodeAgentService,
  type ZCodeAgentRuntimeExitedEvent,
} from "../src/zcode-agent/zcodeAgent.js";

type ExitSubscription = { dispose(): void };

/** 只承载本用例需要的 agent 服务窄面；scope 创建只额外探测两个可选生命周期事件。 */
function createBaseService(emitter: Emitter<ZCodeAgentRuntimeExitedEvent>) {
  return {
    onAgentRuntimeExited(listener: (event: ZCodeAgentRuntimeExitedEvent) => void) {
      return emitter.event(listener);
    },
  } as unknown as IZCodeAgentService;
}

function createExitEvent(
  overrides: Partial<ZCodeAgentRuntimeExitedEvent> & {
    generation: number;
    identity: string;
  },
): ZCodeAgentRuntimeExitedEvent {
  const { generation, identity, ...rest } = overrides;
  return {
    workspacePath: "/data/workspace",
    workspaceIdentity: "remote:server:srv:/data/workspace",
    workspaceKey: "canonical-storage-key",
    runtimeIdentity: {
      generation,
      identity,
      workspaceKey: "canonical-storage-key",
    },
    exitCode: 1,
    signal: null,
    exitedAt: 1_000,
    ...rest,
  };
}

/** 真实 RPC 闭环：服务端连接作用域 → ChannelServer → ChannelClient → 客户端代理。 */
function openRemoteAgentClient(clientMode: ZCodeAgentV4ClientMode) {
  const emitter = new Emitter<ZCodeAgentRuntimeExitedEvent>();
  const scope = createZCodeAgentConnectionScope(createBaseService(emitter), {
    connectionId: `remote-exit-${clientMode}`,
    clientMode,
    role: clientMode === "desktop-continuous" ? "trusted-host-relay" : "terminal-client",
  });
  const [serverProtocol, clientProtocol] = createQueuePair();
  const server = new ChannelServer(serverProtocol, `remote-exit-${clientMode}`);
  server.registerChannel(IZCodeAgentService.channelName, ProxyChannel.fromService(scope.service));
  const client = new ChannelClient(clientProtocol);
  const proxy = ProxyChannel.toService<{
    onAgentRuntimeExited(listener: (event: ZCodeAgentRuntimeExitedEvent) => void): ExitSubscription;
  }>(client.getChannel(IZCodeAgentService.channelName));
  return {
    emitter,
    proxy,
    async dispose() {
      client.dispose();
      server.dispose();
      await scope.dispose();
    },
  };
}

async function waitForEvent(): Promise<void> {
  // listen 是异步 RPC：订阅登记到服务端之后事件才可能被转发。
  await new Promise((resolve) => setTimeout(resolve, 100));
}

describe.each<ZCodeAgentV4ClientMode>(["desktop-continuous", "web-remote-replayable"])(
  "agent runtime 异常退出的远端通知（%s）",
  (clientMode) => {
    it("把退出投影到客户端：workspaceKey 按 identity 优先口径统一", async () => {
      const remote = openRemoteAgentClient(clientMode);
      const received: ZCodeAgentRuntimeExitedEvent[] = [];
      const subscription = remote.proxy.onAgentRuntimeExited((event) => received.push(event));
      try {
        await waitForEvent();
        remote.emitter.fire(
          createExitEvent({
            generation: 1,
            identity: "runtime-1",
            cause: "native_out_of_memory",
            exitCode: 0xe0000008,
            signal: "SIGKILL",
          }),
        );
        await waitForEvent();

        expect(received).toHaveLength(1);
        expect(received[0]).toMatchObject({
          // 服务端记录的是 canonical 键，客户端必须拿到 unified identity 键。
          workspaceKey: "remote:server:srv:/data/workspace",
          workspaceIdentity: "remote:server:srv:/data/workspace",
          workspacePath: "/data/workspace",
          exitCode: 0xe0000008,
          signal: "SIGKILL",
          cause: "native_out_of_memory",
          exitedAt: 1_000,
        });
        expect(received[0]?.runtimeIdentity).toMatchObject({
          generation: 1,
          identity: "runtime-1",
          workspaceKey: "remote:server:srv:/data/workspace",
        });
      } finally {
        subscription.dispose();
        await remote.dispose();
      }
    });

    it("同一代 runtime 的重复退出只通知一次，重启后的新一代再次通知", async () => {
      const remote = openRemoteAgentClient(clientMode);
      const received: ZCodeAgentRuntimeExitedEvent[] = [];
      const subscription = remote.proxy.onAgentRuntimeExited((event) => received.push(event));
      try {
        await waitForEvent();
        const first = createExitEvent({ generation: 1, identity: "runtime-1" });
        remote.emitter.fire(first);
        remote.emitter.fire({ ...first });
        await waitForEvent();
        expect(received).toHaveLength(1);
        expect(received[0]?.runtimeIdentity.generation).toBe(1);

        // 重启成功后进程实例身份变化（generation/pid 进入 identity），可再次通知。
        remote.emitter.fire(
          createExitEvent({ generation: 2, identity: "runtime-2", exitedAt: 2_000 }),
        );
        await waitForEvent();
        expect(received).toHaveLength(2);
        expect(received[1]?.runtimeIdentity.generation).toBe(2);
      } finally {
        subscription.dispose();
        await remote.dispose();
      }
    });
  },
);
