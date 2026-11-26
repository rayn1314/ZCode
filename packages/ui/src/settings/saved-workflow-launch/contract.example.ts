/**
 * saved-workflow-launch 标准调用示例：agent 靠模仿写代码，这里放的就是该模仿的那份。
 *
 * 三段就是 `SavedWorkflowLaunchDialog` 实际做的事：①订阅清单拿派生值并渲染字段；②读取权限
 * 默认与用户选择；③提交时把派生值组装成启动器的配置载荷。
 */
import { createElement } from "react";
import type { ZCodeSavedWorkflowEntry } from "@zcode/shared";
import type { AutomationWorkspaceOption } from "@/settings/automationWorkspaceOptions.js";
import {
  SavedWorkflowLaunchModelFields,
  SavedWorkflowLaunchPermissionField,
  useSavedWorkflowLaunchModels,
  useSavedWorkflowLaunchPermissionMode,
  type SavedWorkflowLaunchModels,
  type SavedWorkflowLaunchModelsState,
  type SavedWorkflowLaunchPermissionModeState,
} from "./contract.js";

const entry: ZCodeSavedWorkflowEntry = {
  name: "release-check",
  description: "发布前检查",
  scope: "project",
  path: "/repo/.zcode/workflows/release-check.dwf.ts",
};
/** 清单作用域：项目档传所属项目坐标；全局档改传窗内选中的「运行于」目标。 */
const project: AutomationWorkspaceOption = { workspacePath: "/repo", label: "Beta" };

/** ① 订阅 + 派生 + 渲染：窗关着（entry 为 null）时不订阅清单，不留一份白付的订阅。 */
export function SavedWorkflowLaunchFieldsExample({
  pending,
  workspacePath,
}: {
  pending: boolean;
  workspacePath: string;
}) {
  const models = useSavedWorkflowLaunchModels({
    entry,
    scope: "project",
    selectedTarget: undefined,
    modelCatalogTarget: project,
  });
  const permission = useSavedWorkflowLaunchPermissionMode({
    entry,
    scope: "project",
    selectedTarget: undefined,
    modelCatalogTarget: project,
    workspacePath,
    workspaceIdentity: undefined,
  });
  return createElement(
    "div",
    null,
    createElement(SavedWorkflowLaunchModelFields, { models, pending }),
    createElement(SavedWorkflowLaunchPermissionField, { permission, pending }),
  );
}

/** ③ 提交：`permissionMode` 缺席 = 不发送 mode；显示用的 build 安全缺省不等于用户授权。 */
export function buildLaunchModelsPayload(
  models: SavedWorkflowLaunchModelsState,
  permission: SavedWorkflowLaunchPermissionModeState,
): SavedWorkflowLaunchModels {
  return {
    ...(models.sessionModel === undefined ? {} : { sessionModel: models.sessionModel }),
    ...(permission.requestedMode === undefined ? {} : { permissionMode: permission.requestedMode }),
    ...(models.subagentModelCanonical === undefined
      ? {}
      : { subagentModel: models.subagentModelCanonical }),
  };
}
