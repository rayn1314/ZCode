// @vitest-environment jsdom
// 全局工作流 GUI 直接启动的落点契约：launch target 必须把「运行于」项目的 projectId 一起
// 发进 createSession。远端 host（非 local owner）的会话预订在目录副作用前就要求项目归属，
// 缺了直接拒 `project.remote-project-required`；本机 owner=local 放行无项目创建，所以漏传
// 只在远端环境炸（2026-11-22 云creator 启动失败的根因）。这条用例走真实的
// useSavedWorkflowLauncher + conversation transport，钉住 v4 createSession 命令参数：
// projectId / workspace 坐标随命令下发（remoteSessionId 只决定连接 endpoint，不进参数）。
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  TID_WORKFLOW_CARD,
  TID_WORKFLOW_CARD_RUN,
  TID_WORKFLOW_LAUNCH_SUBMIT,
  type ZCodeSavedWorkflowEntry,
} from "@zcode/shared";
import { V4_WIRE_PROTOCOL_VERSION } from "@zcode/shared/zcode-protocol-v4";
import { testId } from "@zcode/shared/test-ids";
import type { AutomationWorkspaceOption } from "@/settings/automationWorkspaceOptions.js";
import type { SavedWorkflowEnvironment } from "@/settings/saved-workflows/savedWorkflowEnvironments.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { resetSavedWorkflowStoreForTests } from "@/store/savedWorkflowStore.js";

const ENTRY: ZCodeSavedWorkflowEntry = {
  name: "git-absorption-audit",
  description: "只读评估",
  scope: "global",
  path: "/srv/data/.zcode/workflows/git-absorption-audit.dwf.ts",
};

const REMOTE_OPTION: AutomationWorkspaceOption = {
  projectId: "proj-remote-1",
  hostId: "remote:server:srv-1",
  workspacePath: "/srv/workspace",
  workspaceIdentity: "remote:server:srv-1:/srv/workspace",
  label: "云creator",
};

const ENV: SavedWorkflowEnvironment = {
  hostId: "remote:server:srv-1",
  label: "云creator",
  online: true,
  projects: [{ ...REMOTE_OPTION, online: true }],
  representative: { ...REMOTE_OPTION, online: true },
};

const fileWatcherService = {
  watch: vi.fn(async () => ({ id: "watch-1" })),
  onDynamicChange: vi.fn(() => () => ({ dispose: () => {} })),
  unwatch: vi.fn(async () => {}),
};

const agent = {
  listSavedWorkflows: vi.fn(async () => ({
    workflows: [ENTRY],
    invalid: [],
    dir: "/srv/data/.zcode/workflows",
  })),
  listSavedWorkflowRuns: vi.fn(async () => ({ runs: [] })),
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
  // conversation transport 建连即挂的上游回调（launch 流程不消费事件，no-op 订阅即可）。
  onDynamicConversationFrame: vi.fn(() => () => {}),
  onDynamicSessionLifecycle: vi.fn(() => () => {}),
  onAgentRuntimeRestarted: vi.fn(() => () => {}),
  getSessionLifecycle: vi.fn(async () => null),
  sendConversationCommandV4: vi.fn(async (params: { envelope: { type: string } }) => {
    if (params.envelope.type === "createSession")
      return {
        status: "accepted" as const,
        result: { type: "createSession" as const, sessionId: "sess-new-1" },
      };
    if (params.envelope.type === "startSavedWorkflow")
      return {
        status: "accepted" as const,
        result: {
          type: "startSavedWorkflow" as const,
          runId: "run-1",
          toolCallId: "tc-1",
        },
      };
    return { status: "accepted" as const };
  }),
};

vi.mock("@/hooks/useWorkspaceServices.js", () => ({
  useWorkspaceServicesResolution: () => ({
    services: { zcodeAgentService: agent, fileWatcherService },
    remoteSessionId: "remote-1",
    isRemoteTarget: true,
    connectionKind: "remote-ready" as const,
    rpcReady: true,
  }),
}));
// 模型清单钉成「不可用」：窗口退成一句话、提交不带模型字段——模型段不在本文件职责内。
vi.mock("@/hooks/useModelSelectionView.js", () => ({
  useModelSelectionView: () => ({
    state: { status: "unavailable", reason: "missing-target" },
    reload: vi.fn(),
  }),
}));
vi.mock("@/hooks/useConfirmDialog.js", () => ({ useConfirmDialog: () => vi.fn(async () => true) }));
vi.mock("@/components/ui/toast.js", () => ({ toast: vi.fn() }));
vi.mock("@/settings/saved-workflows/SavedWorkflowCard.js", () => ({
  SavedWorkflowCard: ({
    entry: cardEntry,
    onRun,
  }: {
    entry: ZCodeSavedWorkflowEntry;
    onRun: (entry: ZCodeSavedWorkflowEntry) => void;
  }) =>
    createElement(
      "div",
      { "data-testid": testId(TID_WORKFLOW_CARD, cardEntry.name) },
      createElement(
        "button",
        {
          type: "button",
          "data-testid": testId(TID_WORKFLOW_CARD_RUN, cardEntry.name),
          onClick: () => onRun(cardEntry),
        },
        "run",
      ),
    ),
}));
// 复制 / 移动窗与详情页不在本文件职责内；常驻挂载的复制 / 移动窗换桩防止无关订阅。
vi.mock("@/settings/saved-workflows/SavedWorkflowCopyDialog.js", () => ({
  SavedWorkflowCopyDialog: () => null,
}));
vi.mock("@/settings/saved-workflows/SavedWorkflowMoveDialog.js", () => ({
  SavedWorkflowMoveDialog: () => null,
}));

const { SavedWorkflowGlobalGroup } =
  await import("@/settings/saved-workflows/SavedWorkflowGlobalGroup.js");

beforeAll(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  resetSavedWorkflowStoreForTests();
});

describe("SavedWorkflowGlobalGroup 远端环境 GUI 直接启动", () => {
  it("createSession 命令携带「运行于」项目的 projectId 与 workspace 坐标", async () => {
    const onNavigate = vi.fn();
    render(
      createElement(
        ZCodeIntlProvider,
        { initialLocale: "zh-CN" },
        createElement(SavedWorkflowGlobalGroup, {
          env: ENV,
          allProjects: [REMOTE_OPTION],
          refreshSeq: 0,
          mode: { kind: "list" },
          onStateChange: () => {},
          onOpenDetail: () => {},
          onBack: () => {},
          onNavigateToLaunchedRun: onNavigate,
          onArchivesChanged: () => {},
          activeProjectKey: null,
        }),
      ),
    );

    // 列表加载是异步的：先等卡片出现再点「运行」。
    await screen.findByTestId(testId(TID_WORKFLOW_CARD, ENTRY.name));
    // 卡片「运行」→ 启动窗（无实参也弹窗）→ 候选自动选中首个在线项目 → 提交。
    fireEvent.click(screen.getByTestId(testId(TID_WORKFLOW_CARD_RUN, ENTRY.name)));
    await screen.findByTestId(TID_WORKFLOW_LAUNCH_SUBMIT);
    fireEvent.click(screen.getByTestId(TID_WORKFLOW_LAUNCH_SUBMIT));

    await waitFor(() => {
      expect(agent.sendConversationCommandV4).toHaveBeenCalledTimes(2);
    });
    const [createParams, startParams] = agent.sendConversationCommandV4.mock.calls.map(
      (call) =>
        call[0] as {
          projectId?: string;
          workspacePath: string;
          workspaceIdentity?: string;
          envelope: { type: string; payload: Record<string, unknown> };
        },
    );
    expect(createParams.envelope.type).toBe("createSession");
    expect(createParams.projectId).toBe("proj-remote-1");
    expect(createParams.workspacePath).toBe("/srv/workspace");
    expect(createParams.workspaceIdentity).toBe("remote:server:srv-1:/srv/workspace");
    expect(startParams.envelope.type).toBe("startSavedWorkflow");
    expect(startParams.envelope.payload.name).toBe(ENTRY.name);
    expect(startParams.envelope.payload.scope).toBe("global");
    expect(onNavigate).toHaveBeenCalledWith(
      expect.objectContaining({ workspacePath: "/srv/workspace" }),
      "sess-new-1",
    );
  });
});
