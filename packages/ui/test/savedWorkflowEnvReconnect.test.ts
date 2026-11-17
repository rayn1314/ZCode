// @vitest-environment jsdom
// 离线全局组的内联「连接」（packages/ui/spec/saved-workflow-global-environments.md「离线环境」）：
// 全局档在各 host 自己的数据根里，环境没连上就读写不到；点击只做一次设备连接握手，
// 在线态由目录广播推回，组不缓存连接结果。
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TID_WORKFLOW_GLOBAL_ENV_CONNECT } from "@zcode/shared";
import { testId } from "@zcode/shared/test-ids";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { SavedWorkflowGlobalGroup } from "@/settings/saved-workflows/SavedWorkflowGlobalGroup.js";
import type { SavedWorkflowEnvironment } from "@/settings/saved-workflows/savedWorkflowEnvironments.js";

const HOST_ID = "remote:wsl:ubuntu:dev";

const connectHostMock = vi.fn(async () => ({ id: HOST_ID }));
const toastMock = vi.fn();

vi.mock("@/project-sidebar/ProjectDirectoryProvider.js", () => ({
  useOptionalProjectDirectory: () => ({
    remoteService: { connectHost: connectHostMock },
  }),
}));
vi.mock("@/components/ui/toast.js", () => ({ toast: (...args: unknown[]) => toastMock(...args) }));
vi.mock("@/ControlHintTooltip.js", () => ({
  ControlHintTooltip: ({ children }: { children: unknown }) => children,
}));
// 组状态与三张对话框与连接按钮无关：换桩，只看离线态渲染与握手实参。
vi.mock("@/settings/saved-workflows/useSavedWorkflowGlobalGroup.js", () => ({
  useSavedWorkflowGlobalGroup: () => ({
    agentService: {},
    target: null,
    ready: false,
    envTargets: [],
    state: { entries: [], invalid: [], runs: [], loaded: false, error: null, errorCode: null },
    now: 0,
    busyName: null,
    launchEntry: null,
    launchPending: false,
    launchError: null,
    moveEntry: null,
    copyEntry: null,
    actionTarget: null,
    resolveRunProject: () => null,
    lastRuns: new Map(),
    refresh: async () => {},
    setLaunchEntry: () => {},
    setMoveEntry: () => {},
    setCopyEntry: () => {},
    launch: async () => {},
    handleRun: () => {},
    handleRevise: () => {},
    handleCreateViaChat: () => {},
    handleCopyPath: () => {},
    handleDelete: async () => {},
    handleCardDelete: () => {},
    handleCardMove: () => {},
    handleCardCopy: () => {},
    handleCopied: () => {},
    handleOpen: () => {},
    handleOpenRun: () => {},
    handleOpenArtifact: () => {},
    handleMoveSubmit: async () => {},
  }),
}));
vi.mock("@/settings/saved-workflows/SavedWorkflowLaunchDialog.js", () => ({
  SavedWorkflowLaunchDialog: () => null,
}));
vi.mock("@/settings/saved-workflows/SavedWorkflowMoveDialog.js", () => ({
  SavedWorkflowMoveDialog: () => null,
}));
vi.mock("@/settings/saved-workflows/SavedWorkflowCopyDialog.js", () => ({
  SavedWorkflowCopyDialog: () => null,
}));

const OFFLINE_ENV: SavedWorkflowEnvironment = {
  hostId: HOST_ID,
  label: "Ubuntu",
  online: false,
  projects: [],
  representative: null,
};

function mount(env: SavedWorkflowEnvironment = OFFLINE_ENV) {
  render(
    createElement(
      ZCodeIntlProvider,
      { initialLocale: "zh-CN" },
      createElement(SavedWorkflowGlobalGroup, {
        env,
        allProjects: [],
        refreshSeq: 0,
        mode: { kind: "list" },
        onStateChange: vi.fn(),
        onOpenDetail: vi.fn(),
        onBack: vi.fn(),
        activeProjectKey: null,
        onArchivesChanged: vi.fn(),
      }),
    ),
  );
}

beforeEach(() => {
  connectHostMock.mockClear();
  toastMock.mockClear();
});

afterEach(cleanup);

describe("离线全局组的环境连接", () => {
  it("连接按钮按 hostId 调设备连接原语，并展示离线提示", async () => {
    mount();
    expect(screen.getByText("连接该环境后才能读写它的全局工作流。")).toBeTruthy();

    fireEvent.click(screen.getByTestId(testId(TID_WORKFLOW_GLOBAL_ENV_CONNECT, HOST_ID)));

    await waitFor(() => expect(connectHostMock).toHaveBeenCalledWith(HOST_ID));
    // 连接成功后在线态由目录广播推回，这里不替它改状态。
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("连接失败：toast 报错，按钮不被永久禁用", async () => {
    connectHostMock.mockRejectedValueOnce(new Error("ssh handshake failed"));
    mount();

    fireEvent.click(screen.getByTestId(testId(TID_WORKFLOW_GLOBAL_ENV_CONNECT, HOST_ID)));

    await waitFor(() => expect(toastMock).toHaveBeenCalledTimes(1));
    expect(
      (screen.getByTestId(testId(TID_WORKFLOW_GLOBAL_ENV_CONNECT, HOST_ID)) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it("本机未就绪（非离线）不出现连接按钮", () => {
    mount({ hostId: "local", label: "本机", online: true, projects: [], representative: null });
    expect(screen.queryByTestId(testId(TID_WORKFLOW_GLOBAL_ENV_CONNECT, "local"))).toBeNull();
  });
});
