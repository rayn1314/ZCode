// @vitest-environment jsdom
// 远端 Host 的 agent runtime 异常退出必须能在会话窗格里看到；同一次退出只提示一次，
// 重启后的新一代可以再次提示，且不能把远端事件显示到本机窗格上。
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type IServiceAccessor, type ZCodeAgentRuntimeExitedEvent } from "@zcode/services";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import {
  AgentRuntimeExitBanner,
  resetAgentRuntimeExitNoticesForTests,
  useAgentRuntimeExitNotice,
  type AgentRuntimeExitTarget,
} from "@/v4/AgentRuntimeExitBanner.js";

function createFakeAgentService() {
  const listeners = new Set<(event: ZCodeAgentRuntimeExitedEvent) => void>();
  return {
    service: {
      onAgentRuntimeExited(listener: (event: ZCodeAgentRuntimeExitedEvent) => void) {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
      },
    },
    emit(event: ZCodeAgentRuntimeExitedEvent) {
      for (const listener of listeners) listener(event);
    },
  };
}

function createExitEvent(
  overrides: Partial<ZCodeAgentRuntimeExitedEvent> & {
    generation: number;
    identity: string;
  },
): ZCodeAgentRuntimeExitedEvent {
  const { generation, identity, ...rest } = overrides;
  return {
    workspacePath: "/data/app",
    workspaceIdentity: "remote:server:srv:/data/app",
    workspaceKey: "canonical-storage-key",
    runtimeIdentity: { generation, identity, workspaceKey: "canonical-storage-key" },
    exitCode: 1,
    signal: null,
    exitedAt: 1_000,
    ...rest,
  };
}

function Harness({ target }: { target: AgentRuntimeExitTarget }) {
  const notice = useAgentRuntimeExitNotice(target);
  return notice.exit ? (
    <AgentRuntimeExitBanner exit={notice.exit} remote={notice.remote} onDismiss={notice.dismiss} />
  ) : (
    <span data-testid="no-runtime-exit-banner" />
  );
}

function renderNotice(target: AgentRuntimeExitTarget) {
  const fake = createFakeAgentService();
  const services = { zcodeAgentService: fake.service } as unknown as IServiceAccessor;
  render(
    <ZCodeIntlProvider initialLocale="zh-CN">
      <ServiceProvider services={services}>
        <Harness target={target} />
      </ServiceProvider>
    </ZCodeIntlProvider>,
  );
  return fake;
}

const remoteTarget: AgentRuntimeExitTarget = {
  workspacePath: "/data/app",
  workspaceIdentity: "remote:server:srv:/data/app",
  remoteSessionId: "remote-session-1",
};

beforeEach(() => {
  resetAgentRuntimeExitNoticesForTests();
});

afterEach(() => {
  cleanup();
});

describe("agent runtime exit 远端通知", () => {
  it("远端来源的退出事件显示远端横幅，文案说明会话停在半截", () => {
    const fake = renderNotice(remoteTarget);

    act(() => fake.emit(createExitEvent({ generation: 1, identity: "runtime-1" })));

    const banner = screen.getByTestId("agent-runtime-exit-banner");
    expect(banner.getAttribute("data-exit-source")).toBe("remote");
    expect(banner.textContent).toContain("会话停在半截，需要重新发起");
  });

  it("内存不足原因保留在远端文案里", () => {
    const fake = renderNotice(remoteTarget);

    act(() =>
      fake.emit(
        createExitEvent({
          generation: 1,
          identity: "runtime-1",
          cause: "native_out_of_memory",
          exitCode: 0xe0000008,
        }),
      ),
    );

    expect(screen.getByTestId("agent-runtime-exit-banner").textContent).toContain("系统内存不足");
  });

  it("本机窗格不会显示其他 workspace / 远端 Host 的退出事件", () => {
    const fake = renderNotice({
      workspacePath: "/local/project",
      workspaceIdentity: "local:/local/project",
    });

    act(() => fake.emit(createExitEvent({ generation: 1, identity: "runtime-1" })));

    expect(screen.getByTestId("no-runtime-exit-banner")).toBeTruthy();
    expect(screen.queryByTestId("agent-runtime-exit-banner")).toBeNull();
  });

  it("同一次退出重复投递只提示一次；重启后的新一代再次提示", () => {
    const fake = renderNotice(remoteTarget);
    const first = createExitEvent({ generation: 1, identity: "runtime-1" });

    act(() => {
      fake.emit(first);
      fake.emit({ ...first });
    });
    expect(screen.getAllByTestId("agent-runtime-exit-banner")).toHaveLength(1);

    // 用户关闭后，重复投递（连接层 buffer 重放）不能把同一条横幅弹回来。
    fireEvent.click(screen.getByText("关闭"));
    expect(screen.queryByTestId("agent-runtime-exit-banner")).toBeNull();
    act(() => fake.emit({ ...first }));
    expect(screen.queryByTestId("agent-runtime-exit-banner")).toBeNull();

    // 重启后 generation / 进程实例身份变化，属于新的一次退出。
    act(() =>
      fake.emit(createExitEvent({ generation: 2, identity: "runtime-2", exitedAt: 2_000 })),
    );
    expect(screen.getByTestId("agent-runtime-exit-banner")).toBeTruthy();
  });
});
