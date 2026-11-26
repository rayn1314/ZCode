import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * 界面层 Host 归属（ADR 0005 第 2 条）的源码契约。
 *
 * 这些组件依赖整棵渲染树（平台、Intl、多个 zustand store、对话框上下文），
 * 单测里无法只挂载它们去观察 RPC 走了哪条通道；仓库对同类巨型组件的既有做法也是
 * 源码契约断言（见 automationsPopulatedListFidelity.test.ts）。运行期行为由
 * automationProjectOptions / automationWorkspaceSelection / useOffPeakEligibility
 * 三个用例覆盖。
 *
 * 换行统一归一成 LF：Windows 检出是 CRLF，跨行片段会匹配不到。
 */
const read = (relative: string) =>
  readFileSync(new URL(relative, import.meta.url), "utf8").replaceAll("\r\n", "\n");

const automationsSectionSource = read("../src/settings/AutomationsSection.tsx");
const automationEditViewSource = read("../src/settings/AutomationEditView.tsx");
const automationManagementStoreSource = read("../src/store/automationManagementStore.ts");
const automationWorkspaceOptionsSource = read("../src/settings/automationWorkspaceOptions.ts");
const offPeakEditViewSource = read("../src/settings/OffPeakEditView.tsx");
const goalEditViewSource = read("../src/app-shell/GoalEditView.tsx");
const goalSessionFieldSource = read("../src/app-shell/GoalSessionField.tsx");
const compactionSectionSource = read("../src/settings/ContextCompactionSection.tsx");

describe("automation writes follow the row's environment, not the current tab", () => {
  it("builds known environments from the shared endpoint hook instead of a fixed local channel", () => {
    expect(automationsSectionSource).toContain(
      "const environments = useAutomationEnvironments({ workspacePath, workspaceIdentity });",
    );
    expect(automationsSectionSource).not.toContain("automationAgentService");
    // 只剩 goal 一处按目标环境取通道；automation 的写通道由 store 按行来源解析。
    expect(automationsSectionSource.match(/\bzcodeAgentService\b/g)).toHaveLength(1);
    expect(automationsSectionSource).not.toMatch(
      /const \{[^}]*\bzcodeAgentService\b[^}]*\} = useServices\(\)/,
    );
  });

  it("initializes the list from all known environments (multi-source merge)", () => {
    expect(automationsSectionSource).toContain("initialize({");
    expect(automationsSectionSource).toContain("environments,");
    expect(automationsSectionSource).not.toContain("agentService: automationAgentService");
  });

  it("creates on the target project's environment and routes other actions by row origin", () => {
    expect(automationsSectionSource).toContain("resolveAutomationEnvironmentKey({");
    expect(automationsSectionSource).toContain(
      "updateAutomation(view.automation.automationId, input)",
    );
    expect(automationsSectionSource).toContain("setEnabled(automation.automationId, enabled)");
    expect(automationsSectionSource).toContain("restartAutomation(automation.automationId)");
    expect(automationsSectionSource).toContain("runAutomationNow(automation.automationId)");
    expect(automationsSectionSource).toContain("deleteAutomation(automation.automationId)");
    expect(automationsSectionSource).toContain("refresh(),");
    // 行来源是唯一路由依据；单源失败只标记该源，不清空整张列表。
    expect(automationManagementStoreSource).toContain("originByAutomationId");
    expect(automationManagementStoreSource).toContain("resolveUsableAgentService");
    expect(automationManagementStoreSource).toContain("Promise.allSettled");
    // 旧行先写目标环境、成功后才删本机行。
    expect(automationManagementStoreSource).toContain("migrateLocalAutomationToEnvironment");
    expect(automationManagementStoreSource).toContain("buildAutomationMigrationCreateInput");
  });

  it("keeps goal data on the target environment's channel (goals follow the target, unlike rows)", () => {
    expect(automationsSectionSource).toContain("agentService: goalAgentService");
    expect(automationsSectionSource).toContain("refreshGoals(goalAgentService)");
    expect(automationsSectionSource).toContain("clearGoal(entry.sessionId, goalAgentService)");
    expect(automationsSectionSource).toContain(
      "useWorkspaceServices(\n    workspacePath,\n    undefined,\n    workspaceIdentity,\n  )",
    );
  });

  it("reads keep-awake/provider-family settings from the local authority", () => {
    expect(automationsSectionSource).toContain("useSettings({\n    services: baseServices,\n  })");
  });
});

describe("automation form target resolution", () => {
  it("offers local and online remote projects and never silently retargets", () => {
    expect(automationEditViewSource).toContain(
      "useAutomationProjectOptions({ includeRemote: true })",
    );
    // 首选无效 -> 明确置空，而不是回落到 options[0]：两处 reconcile 都传 "none"。
    expect(
      automationEditViewSource.match(
        /workspaceIdentity: defaultWorkspaceIdentity,\s+\},\s+"none",/g,
      ),
    ).toHaveLength(2);
    expect(automationEditViewSource).toContain('data-testid="automation-project-required"');
  });

  it("reads sessions and model catalog from the selected target's services", () => {
    expect(automationEditViewSource).toContain("targetAgentService.listSessions({");
    expect(automationEditViewSource).not.toMatch(/useServices\(\)/);
    // 模型目录沿用目标解析结果（selectionOwner），会话候选排在它之后取同一个通道。
    const ownerIndex = automationEditViewSource.indexOf(
      "const selectionOwner = useWorkspaceServicesResolution(",
    );
    const sessionsIndex = automationEditViewSource.indexOf("targetAgentService.listSessions({");
    expect(ownerIndex).toBeGreaterThanOrEqual(0);
    expect(sessionsIndex).toBeGreaterThan(ownerIndex);
  });

  it("blocks submit when the target environment is offline and explains legacy-row migration", () => {
    // 目标环境先定、再按它取通道：离线时禁用提交并说明原因（D7）；
    // 本机旧行提示「保存后迁移」，不把跨库迁移做成静默行为。
    expect(automationEditViewSource).toContain("useAutomationEnvironments({");
    expect(automationEditViewSource).toContain("workspacePath: defaultWorkspacePath");
    expect(automationEditViewSource).toContain("targetEnvironmentOffline");
    expect(automationEditViewSource).toContain("automation-legacy-migration-hint");
  });

  it("binds the selected project for both local and remote targets", () => {
    // projectId 属于目标 Host 的项目表：Host 按 workspaceIdentity 路由到目标 Host 解析，
    // UI 不再按「是否远端」过滤 projectId（见 packages/ui/spec/automation-target-project-binding.md）。
    expect(automationEditViewSource).toContain("const targetProjectId =");
    expect(automationEditViewSource).toContain("!editing && selectedWorkspace?.projectId");
    expect(automationEditViewSource).not.toContain("isLocalAutomationWorkspaceTarget");
    expect(automationWorkspaceOptionsSource).not.toContain("isLocalAutomationWorkspaceTarget");
  });

  it("shows the owning project on cards in the all-projects view", () => {
    expect(automationsSectionSource).toContain(
      'const showProjectBadge = effectiveListScope === "all";',
    );
    expect(automationsSectionSource).toContain('data-testid="automation-project-chip"');
    expect(automationsSectionSource).toContain("resolveProjectDisplay(automation)");
  });

  it("keeps off-peak project candidates local-only", () => {
    expect(offPeakEditViewSource).toContain("useAutomationProjectOptions();");
    expect(offPeakEditViewSource).not.toContain("includeRemote: true");
  });
});

describe("goal creation follows the target environment", () => {
  it("resolves services for the selected target and submits them explicitly", () => {
    expect(goalEditViewSource).toContain(
      "const targetServices = useWorkspaceServices(\n    selectedProject.workspacePath,",
    );
    expect(goalEditViewSource).toContain("agentService: targetServices.zcodeAgentService");
    // 选择器给出的是 path + identity，选中本机项目不能再丢掉远端身份。
    expect(goalEditViewSource).toContain("if (createdProject) return createdProject;");
  });

  it("lists sessions of the target project rather than the current tab", () => {
    expect(goalSessionFieldSource).toContain("useWorkspaceServices(\n    listWorkspacePath,");
    expect(goalSessionFieldSource).toContain("targetAgentService");
    expect(goalSessionFieldSource).not.toMatch(/useServices\(\)/);
  });
});

describe("context compaction stays on the local authority", () => {
  it("injects base services into useSettings so remote tabs cannot drift", () => {
    expect(compactionSectionSource).toContain(
      "const localHostServices = useBaseWorkspaceServices();",
    );
    expect(compactionSectionSource).toContain("useSettings({ services: localHostServices })");
    expect(compactionSectionSource).not.toContain("useSettings();");
  });
});
