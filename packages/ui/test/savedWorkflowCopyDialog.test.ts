// @vitest-environment jsdom
// 「复制到环境…」（packages/ui/spec/saved-workflow-global-environments.md「复制到环境」）：
// 提交必须是「源环境读正文与元数据 → 目标环境按 script 变体写」，字节级搬运，不经模型重建。
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  TID_WORKFLOW_COPY_DIALOG,
  TID_WORKFLOW_COPY_DIALOG_ERROR,
  TID_WORKFLOW_COPY_DIALOG_SUBMIT,
} from "@zcode/shared";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import type { SavedWorkflowEnvironment } from "@/settings/saved-workflows/savedWorkflowEnvironments.js";
import { SavedWorkflowCopyDialog } from "@/settings/saved-workflows/SavedWorkflowCopyDialog.js";

const SCRIPT = 'const a = agent("x");\nreturn await a.ask<string>("hi");\n';

const targetService = {
  saveSavedWorkflowFromRun: vi.fn(),
  getSavedWorkflow: vi.fn(),
};
const sourceService = {
  getSavedWorkflow: vi.fn(),
  saveSavedWorkflowFromRun: vi.fn(),
};

// 目标环境的服务解析由会话注册表提供；这里钉成「就绪 + 指到目标服务」。
vi.mock("@/hooks/useWorkspaceServices.js", () => ({
  useWorkspaceServicesResolution: () => ({
    services: { zcodeAgentService: targetService },
    remoteSessionId: undefined,
    isRemoteTarget: false,
    connectionKind: "local-ready",
    rpcReady: true,
  }),
}));

const TARGET_ENV: SavedWorkflowEnvironment = {
  hostId: "local",
  label: "本机",
  online: true,
  projects: [
    {
      projectId: "p-local",
      hostId: "local",
      workspacePath: "E:/work/app",
      label: "App",
      online: true,
    },
  ],
  representative: null,
};

const REMOTE_ENV: SavedWorkflowEnvironment = {
  hostId: "remote:wsl:ubuntu:dev",
  label: "Ubuntu",
  online: true,
  projects: [
    {
      projectId: "p-remote",
      hostId: "remote:wsl:ubuntu:dev",
      workspacePath: "/srv/app",
      label: "远端 App",
      online: true,
      workspaceIdentity: "remote:wsl:ubuntu:dev:/srv/app",
    },
  ],
  representative: {
    projectId: "p-remote",
    hostId: "remote:wsl:ubuntu:dev",
    workspacePath: "/srv/app",
    label: "远端 App",
    online: true,
    workspaceIdentity: "remote:wsl:ubuntu:dev:/srv/app",
  },
};

beforeAll(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function mount(
  environments: readonly SavedWorkflowEnvironment[],
  handlers: { onCopied?: (label: string) => void } = {},
) {
  const onCopied = handlers.onCopied ?? vi.fn();
  render(
    createElement(
      ZCodeIntlProvider,
      { initialLocale: "zh-CN" },
      createElement(SavedWorkflowCopyDialog, {
        open: true,
        entryName: "deep-research",
        source: { agentService: sourceService as never, target: { scope: "global" } },
        environments,
        onOpenChange: vi.fn(),
        onCopied,
      }),
    ),
  );
  return { onCopied };
}

describe("SavedWorkflowCopyDialog", () => {
  it("读源环境拿正文与元数据，按 script 变体写到目标环境", async () => {
    sourceService.getSavedWorkflow.mockResolvedValue({
      ok: true,
      name: "deep-research",
      path: "/home/.zcode/workflows/deep-research.dwf.ts",
      scope: "global",
      meta: { description: "深度调研", whenToUse: "需要多源核对时" },
      script: SCRIPT,
    });
    targetService.saveSavedWorkflowFromRun.mockResolvedValue({
      ok: true,
      name: "deep-research",
      scope: "global",
      path: "E:/data/workflows/deep-research.dwf.ts",
      overwritten: false,
    });
    const { onCopied } = mount([TARGET_ENV]);

    fireEvent.click(screen.getByTestId(TID_WORKFLOW_COPY_DIALOG_SUBMIT));

    await waitFor(() => expect(onCopied).toHaveBeenCalledWith("本机"));
    expect(sourceService.getSavedWorkflow).toHaveBeenCalledWith({
      scope: "global",
      name: "deep-research",
    });
    // 写入走目标环境：正文逐字节、元数据原样、落全局档。
    expect(targetService.saveSavedWorkflowFromRun).toHaveBeenCalledWith({
      scope: "global",
      workspacePath: "E:/work/app",
      script: SCRIPT,
      meta: { description: "深度调研", whenToUse: "需要多源核对时" },
      name: "deep-research",
    });
    // 源环境只读不写。
    expect(sourceService.saveSavedWorkflowFromRun).not.toHaveBeenCalled();
  });

  it("远端目标带上该环境的 workspace 坐标与 remoteSessionId", async () => {
    sourceService.getSavedWorkflow.mockResolvedValue({
      ok: true,
      name: "deep-research",
      path: "/home/.zcode/workflows/deep-research.dwf.ts",
      scope: "global",
      meta: { description: "深度调研" },
      script: SCRIPT,
    });
    targetService.saveSavedWorkflowFromRun.mockResolvedValue({
      ok: true,
      name: "deep-research",
      scope: "global",
      path: "/root/.zcode/workflows/deep-research.dwf.ts",
      overwritten: false,
    });
    mount([REMOTE_ENV]);
    fireEvent.click(screen.getByTestId(TID_WORKFLOW_COPY_DIALOG_SUBMIT));

    await waitFor(() => expect(targetService.saveSavedWorkflowFromRun).toHaveBeenCalled());
    expect(targetService.saveSavedWorkflowFromRun.mock.calls[0]?.[0]).toMatchObject({
      scope: "global",
      workspacePath: "/srv/app",
      workspaceIdentity: "remote:wsl:ubuntu:dev:/srv/app",
      script: SCRIPT,
    });
  });

  it("目标已存在：行内报错、不覆盖、不回调成功", async () => {
    sourceService.getSavedWorkflow.mockResolvedValue({
      ok: true,
      name: "deep-research",
      path: "/home/.zcode/workflows/deep-research.dwf.ts",
      scope: "global",
      meta: { description: "深度调研" },
      script: SCRIPT,
    });
    targetService.saveSavedWorkflowFromRun.mockResolvedValue({
      ok: false,
      reason: "target_exists",
      path: "E:/data/workflows/deep-research.dwf.ts",
    });
    const { onCopied } = mount([TARGET_ENV]);

    fireEvent.click(screen.getByTestId(TID_WORKFLOW_COPY_DIALOG_SUBMIT));

    await waitFor(() =>
      expect(screen.getByTestId(TID_WORKFLOW_COPY_DIALOG_ERROR).textContent).toContain(
        "目标环境已有同名工作流",
      ),
    );
    expect(onCopied).not.toHaveBeenCalled();
    // 从不明文覆盖：不带 overwrite。
    expect(targetService.saveSavedWorkflowFromRun.mock.calls[0]?.[0]).not.toHaveProperty(
      "overwrite",
    );
  });

  it("没有别的环境可去时不渲染选择器，也不允许提交", () => {
    mount([]);
    expect(screen.getByTestId(TID_WORKFLOW_COPY_DIALOG).textContent).toContain(
      "没有其它已连接的环境",
    );
    expect(
      (screen.getByTestId(TID_WORKFLOW_COPY_DIALOG_SUBMIT) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});
