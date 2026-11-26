// @vitest-environment jsdom
// 完成卡 / run 侧板共用的「再次运行」：权限来源必须是 host.sessionId 对应的 task 快照，
// 且只有重新启动的目标仍是同一个 workspace 身份时才下发 createSession.config.mode。
import { createElement } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ZCodeSavedWorkflowEntry } from "@zcode/shared";
import { V4_WIRE_PROTOCOL_VERSION } from "@zcode/shared/zcode-protocol-v4";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { createDefaultWorkspaceState, useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import { resetWorkflowRunSavedStoreForTests } from "@/store/workflowRunSavedStore.js";
import { useWorkflowRunSave } from "@/project-workflow/useWorkflowRunSave.js";

const ENTRY: ZCodeSavedWorkflowEntry = {
  name: "run-again",
  description: "权限继承回归",
  scope: "project",
  path: "/repo/.zcode/workflows/run-again.dwf.ts",
};

const agent = {
  findSavedWorkflowForRun: vi.fn(async () => ({ entry: ENTRY, runArgs: {} })),
  helloConversationV4: vi.fn(async () => ({
    kind: "hello" as const,
    protocolVersion: V4_WIRE_PROTOCOL_VERSION,
    connectionId: "conn-test",
    clientMode: "desktop-continuous" as const,
    deliveryProfile: "continuous" as const,
    serverTime: Date.now(),
    capabilities: {
      nativeDialogs: true,
      localTerminal: true,
      binaryFrames: false,
      compression: "none" as const,
    },
    auth: {},
  })),
  initializeConversationV4: vi.fn(async () => ({})),
  onDynamicConversationFrame: vi.fn(() => () => {}),
  onDynamicSessionLifecycle: vi.fn(() => () => {}),
  onAgentRuntimeRestarted: vi.fn(() => () => {}),
  getSessionLifecycle: vi.fn(async () => null),
  sendConversationCommandV4: vi.fn(async (params: { envelope: { type: string } }) => {
    if (params.envelope.type === "createSession") {
      return {
        status: "accepted" as const,
        result: { type: "createSession" as const, sessionId: "session-new" },
      };
    }
    if (params.envelope.type === "startSavedWorkflow") {
      return {
        status: "accepted" as const,
        result: { type: "startSavedWorkflow" as const, runId: "run-new", toolCallId: "tool-1" },
      };
    }
    return { status: "accepted" as const };
  }),
};

vi.mock("@/hooks/useWorkspaceServices.js", () => ({
  useWorkspaceServicesResolution: () => ({
    services: {
      zcodeAgentService: agent,
      projectService: {
        resolveSessionDirectories: vi.fn(async () => ({ projectId: "project-repo" })),
      },
    },
    remoteSessionId: null,
    isRemoteTarget: false,
    connectionKind: "local-ready" as const,
    rpcReady: true,
  }),
}));
vi.mock("@/hooks/useConfirmDialog.js", () => ({
  useConfirmDialog: () => vi.fn(async () => true),
  useYoloModeConfirmation: () => (_mode: string, apply: () => void) => apply(),
}));

function setTaskMode(
  workspacePath: string,
  sessionId: string,
  mode: string,
  workspaceKey = workspacePath,
) {
  const options = [
    {
      id: "mode",
      name: "Mode",
      category: "mode" as const,
      type: "select" as const,
      currentValue: mode,
    },
  ];
  useZCodeSessionStore.setState({
    workspaces: {
      [workspaceKey]: {
        ...createDefaultWorkspaceState(),
        activeTaskId: "another-active-session",
        configOptions: options.map((option) => ({ ...option, currentValue: "plan" })),
        taskConfigOptionsByTaskId: {
          [sessionId]: options,
          "another-active-session": options.map((option) => ({
            ...option,
            currentValue: "build",
          })),
        },
      },
    },
  });
}

function renderSave(
  overrides: {
    workspaceIdentity?: string;
    remoteSessionId?: string;
    sessionId?: string;
  } = {},
) {
  return renderHook(
    () =>
      useWorkflowRunSave({
        sessionId: "session-yolo",
        workspacePath: "/repo",
        runId: "run-1",
        ...overrides,
      }),
    {
      wrapper: ({ children }: { children: React.ReactNode }) =>
        createElement(ZCodeIntlProvider, { initialLocale: "zh-CN", children }),
    },
  );
}

async function launchAndReadCreate(result: { current: ReturnType<typeof useWorkflowRunSave> }) {
  await waitFor(() => expect(result.current.entry).toEqual(ENTRY));
  await act(async () => {
    await result.current.launch(ENTRY, {});
  });
  await waitFor(() => expect(agent.sendConversationCommandV4).toHaveBeenCalledTimes(2));
  return agent.sendConversationCommandV4.mock.calls[0]?.[0] as {
    envelope: { type: string; payload: Record<string, unknown> };
  };
}

describe("useWorkflowRunSave 再次运行的权限继承", () => {
  beforeEach(() => {
    resetWorkflowRunSavedStoreForTests();
    useZCodeSessionStore.setState({ workspaces: {} });
    vi.clearAllMocks();
  });
  afterEach(() => cleanup());

  it("同 workspace 目标继承 host.sessionId 的 yolo，并显式下发 config.mode", async () => {
    setTaskMode("/repo", "session-yolo", "yolo");
    const { result } = renderSave();
    const create = await launchAndReadCreate(result);

    expect(create.envelope.type).toBe("createSession");
    expect(create.envelope.payload.config).toEqual({ mode: "yolo" });
  });

  it("启动窗显式选择的权限优先于同目标继承值", async () => {
    setTaskMode("/repo", "session-yolo", "yolo");
    const { result } = renderSave();
    await waitFor(() => expect(result.current.entry).toEqual(ENTRY));
    await act(async () => {
      await result.current.launch(ENTRY, {}, undefined, { permissionMode: "plan" });
    });
    await waitFor(() => expect(agent.sendConversationCommandV4).toHaveBeenCalledTimes(2));
    const create = agent.sendConversationCommandV4.mock.calls[0]?.[0] as {
      envelope: { payload: Record<string, unknown> };
    };

    expect(create.envelope.payload.config).toEqual({ mode: "plan" });
  });

  it("跨目标只发送启动窗显式选择，不补来源会话的 yolo", async () => {
    setTaskMode("/repo", "session-yolo", "yolo");
    const { result } = renderSave();
    await waitFor(() => expect(result.current.entry).toEqual(ENTRY));
    await act(async () => {
      await result.current.launch(
        ENTRY,
        {},
        {
          projectId: "project-other",
          workspacePath: "/other",
          workspaceIdentity: "remote:server:srv-1:/other",
          remoteSessionId: "remote-1",
        },
        { permissionMode: "plan" },
      );
    });
    await waitFor(() => expect(agent.sendConversationCommandV4).toHaveBeenCalledTimes(2));
    const create = agent.sendConversationCommandV4.mock.calls[0]?.[0] as {
      envelope: { payload: Record<string, unknown> };
    };

    expect(create.envelope.payload.config).toEqual({ mode: "plan" });
  });

  it("同路径不同工作区桶的 task 快照不属于来源 workspace，不继承", async () => {
    setTaskMode("/repo", "session-yolo", "yolo", "/other-bucket");
    const { result } = renderSave();
    const create = await launchAndReadCreate(result);

    expect(result.current.permissionMode).toBeUndefined();
    expect(create.envelope.payload.config).toBeUndefined();
  });

  it("没有 host.sessionId 时不借用活动 workspace 的另一个会话模式", async () => {
    setTaskMode("/repo", "session-yolo", "yolo");
    const { result } = renderSave({ sessionId: undefined });
    const create = await launchAndReadCreate(result);

    expect(result.current.permissionMode).toBeUndefined();
    expect(create.envelope.payload.config).toBeUndefined();
  });

  it("同路径但不同 workspace identity 不继承，不发送 config.mode", async () => {
    setTaskMode("/repo", "session-yolo", "yolo");
    const { result } = renderSave({
      workspaceIdentity: "remote:server:srv-1:/repo",
      remoteSessionId: "remote-1",
    });
    const create = await launchAndReadCreate(result);

    expect(create.envelope.payload.config).toBeUndefined();
  });
});
