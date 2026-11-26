import { describe, expect, it } from "vitest";
import {
  resolveAutomationActionErrorToastId,
  resolveAutomationSubmitDisabledReason,
  type AutomationSubmitDisabledReasonInput,
} from "../src/settings/automationFormat.js";
import {
  getAutomationActionErrorToastId,
  getAutomationCreateErrorToastId,
} from "../src/settings/AutomationsSection.js";

describe("resolveAutomationActionErrorToastId", () => {
  it("领域错误码映射为可行动文案", () => {
    const cases: Array<[string, string]> = [
      [
        "[AUTOMATION_CREATE_LIMIT_REACHED] automation limit reached",
        "automations.error.createLimit",
      ],
      ["project.not-found: cwd missing", "automations.error.projectNotFound"],
      ["project.host-offline: host down", "automations.error.projectHostOffline"],
      ["project.primaryRootMissing: no root", "automations.error.projectRootMissing"],
      ["project.directory-required: pick a dir", "automations.error.projectRootMissing"],
      ["project.creation-unavailable: unsupported", "automations.error.projectUnavailable"],
      ["project.bound-task: legacy host", "automations.error.projectBoundTask"],
      ["Automation 不存在: automation-1", "automations.error.automationMissing"],
    ];

    for (const [message, key] of cases) {
      expect(resolveAutomationActionErrorToastId("create", message)).toBe(key);
      expect(resolveAutomationActionErrorToastId("update", new Error(message))).toBe(key);
    }
  });

  it("未知错误回退到动作级文案", () => {
    expect(resolveAutomationActionErrorToastId("create", "rpc unavailable")).toBe(
      "automations.error.create",
    );
    expect(resolveAutomationActionErrorToastId("update", new Error("socket closed"))).toBe(
      "automations.error.update",
    );
    expect(resolveAutomationActionErrorToastId("create", undefined)).toBe(
      "automations.error.create",
    );
  });

  it("保留旧导出，limit 检测走共享 isAutomationCreateLimitError", () => {
    expect(getAutomationActionErrorToastId("create")).toBe("automations.error.create");
    expect(getAutomationActionErrorToastId("delete")).toBe("automations.error.delete");
    expect(
      getAutomationCreateErrorToastId("[AUTOMATION_CREATE_LIMIT_REACHED] automation limit reached"),
    ).toBe("automations.error.createLimit");
    expect(getAutomationCreateErrorToastId(new Error("rpc unavailable"))).toBe(
      "automations.error.create",
    );
  });
});

const readyInput: AutomationSubmitDisabledReasonInput = {
  workspaceTargetRequired: false,
  hasWorkspace: true,
  environmentOffline: false,
  createLimitReached: false,
  modelStatus: "ready",
  selectionInvalid: false,
  modelMissing: false,
  reasoningLevel: "high",
};

describe("resolveAutomationSubmitDisabledReason", () => {
  it("项目缺失不重复输出原因", () => {
    expect(
      resolveAutomationSubmitDisabledReason({
        ...readyInput,
        modelStatus: "loading",
        workspaceTargetRequired: true,
      }),
    ).toBeNull();
    expect(
      resolveAutomationSubmitDisabledReason({ ...readyInput, hasWorkspace: false }),
    ).toBeNull();
  });

  it("远端等待连接优先于其他模型侧原因", () => {
    expect(
      resolveAutomationSubmitDisabledReason({
        ...readyInput,
        modelStatus: "unavailable",
        unavailableReason: "remote-waiting",
        selectionInvalid: true,
        modelMissing: true,
        reasoningLevel: "",
      }),
    ).toEqual({ id: "automations.form.submit.remoteWaiting" });
  });

  it("加载中优先于选择失效与档位缺失", () => {
    expect(
      resolveAutomationSubmitDisabledReason({
        ...readyInput,
        modelStatus: "loading",
        selectionInvalid: true,
        modelMissing: true,
        reasoningLevel: "",
      }),
    ).toEqual({ id: "automations.form.submit.modelLoading" });
  });

  it("读取失败与 missing-target 都提示模型目录不可用", () => {
    expect(
      resolveAutomationSubmitDisabledReason({
        ...readyInput,
        modelStatus: "error",
        selectionInvalid: true,
      }),
    ).toEqual({ id: "automations.form.submit.modelUnavailable" });
    expect(
      resolveAutomationSubmitDisabledReason({
        ...readyInput,
        modelStatus: "unavailable",
        unavailableReason: "missing-target",
      }),
    ).toEqual({ id: "automations.form.submit.modelUnavailable" });
  });

  it("选择失效优先于模型不在目录", () => {
    expect(
      resolveAutomationSubmitDisabledReason({
        ...readyInput,
        selectionInvalid: true,
        modelMissing: true,
        reasoningLevel: "",
      }),
    ).toEqual({ id: "automations.form.submit.selectionInvalid" });
  });

  it("模型不在目录优先于思考档位缺失", () => {
    expect(
      resolveAutomationSubmitDisabledReason({
        ...readyInput,
        modelMissing: true,
        reasoningLevel: "",
      }),
    ).toEqual({ id: "automations.form.submit.modelNotInCatalog" });
  });

  it("目标环境离线或该库已满时先于模型侧原因提示", () => {
    expect(
      resolveAutomationSubmitDisabledReason({
        ...readyInput,
        environmentOffline: true,
        selectionInvalid: true,
      }),
    ).toEqual({ id: "automations.form.submit.environmentOffline" });
    expect(
      resolveAutomationSubmitDisabledReason({ ...readyInput, createLimitReached: true }),
    ).toEqual({ id: "automations.form.submit.createLimit" });
  });

  it("档位缺失单独提示，全部就绪返回 null", () => {
    expect(resolveAutomationSubmitDisabledReason({ ...readyInput, reasoningLevel: "   " })).toEqual(
      { id: "automations.form.submit.reasoningRequired" },
    );
    expect(resolveAutomationSubmitDisabledReason(readyInput)).toBeNull();
    expect(
      resolveAutomationSubmitDisabledReason({
        ...readyInput,
        modelStatus: "unavailable",
        unavailableReason: "remote-waiting",
      }),
    ).toEqual({ id: "automations.form.submit.remoteWaiting" });
  });
});
