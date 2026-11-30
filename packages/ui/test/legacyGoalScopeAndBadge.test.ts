import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildRemoteHostWorkspaceIdentity,
  type ZCodeAutomation,
  type ZCodeSessionGoalListEntry,
} from "@zcode/shared";
import type { VirtualProject } from "@zcode/services";
import {
  filterAutomationsByWorkspaceScope,
  resolveReferencedGoalSessionIds,
} from "@/settings/automationWorkspaceScope.js";
import { resolveLegacyGoalProjectDisplay } from "@/settings/automationProjectDisplay.js";

const automationsSectionSource = readFileSync(
  new URL("../src/settings/AutomationsSection.tsx", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");

const LOCAL_CURRENT = "E:/zcode-local";
const LOCAL_OTHER = "D:/other-project";
const REMOTE_HOST_ID = "remote:ssh:host-1.example:22:zcode";
const REMOTE_ROOT = "/srv/app";
const REMOTE_IDENTITY = buildRemoteHostWorkspaceIdentity(REMOTE_HOST_ID, REMOTE_ROOT);

type AutomationLike = Pick<
  ZCodeAutomation,
  "cronExpr" | "objective" | "deadlineMs" | "targetTaskId" | "workspacePath" | "workspaceIdentity"
>;

function goalAutomation(sessionId: string | undefined, workspacePath: string): AutomationLike {
  return {
    cronExpr: "0 9 * * *",
    objective: "持续改进",
    deadlineMs: undefined,
    targetTaskId: sessionId,
    workspacePath,
    workspaceIdentity: undefined,
  };
}

function goalEntry(
  sessionId: string,
  workspacePath: string,
  identity?: string,
): ZCodeSessionGoalListEntry {
  return {
    sessionId,
    sessionTitle: `会话 ${sessionId}`,
    workspacePath,
    ...(identity ? { workspaceIdentity: identity } : {}),
    archived: false,
    goal: {
      objective: "目标",
      summaryTitle: "",
      status: "active",
      endAtMs: null,
      tokenBudget: null,
    } as ZCodeSessionGoalListEntry["goal"],
  };
}

function project(id: string, name: string, hostId: string, root: string): VirtualProject {
  return {
    id,
    hostId,
    name,
    roots: [{ rootPath: root, position: 0, isPrimary: true }],
    deleted: false,
    pinned: false,
    nameOverridden: true,
    position: 0,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe("legacy goals: referenced detection uses all automations", () => {
  it("collects targetTaskId from goal-shape automations only", () => {
    const ids = resolveReferencedGoalSessionIds([
      goalAutomation("s1", LOCAL_CURRENT),
      { ...goalAutomation("s2", LOCAL_CURRENT), objective: undefined, deadlineMs: undefined },
      { ...goalAutomation("s3", LOCAL_CURRENT), targetTaskId: "  " },
      goalAutomation(undefined, LOCAL_CURRENT),
    ]);
    expect([...ids]).toEqual(["s1"]);
  });

  it("does not mark an active goal in another project as legacy (the cross-project false positive)", () => {
    // 站在 LOCAL_CURRENT 视图里，被引用的 automation 属于 LOCAL_OTHER，会被 scope 过滤掉。
    // 引用判定必须基于全量行，否则 s-other 会被误列为遗留目标。
    const allAutomations = [goalAutomation("s-other", LOCAL_OTHER)];
    const scopedAutomations = filterAutomationsByWorkspaceScope(allAutomations, {
      scope: "current",
      workspacePath: LOCAL_CURRENT,
    });
    expect(scopedAutomations).toHaveLength(0);

    const referencedFromAll = resolveReferencedGoalSessionIds(allAutomations);
    const referencedFromScoped = resolveReferencedGoalSessionIds(scopedAutomations);
    expect(referencedFromAll.has("s-other")).toBe(true);
    expect(referencedFromScoped.has("s-other")).toBe(false);

    // 生产代码用的是全量口径。
    expect(automationsSectionSource).toContain("resolveReferencedGoalSessionIds(automations)");
    expect(automationsSectionSource).not.toContain(
      "resolveReferencedGoalSessionIds(scopedAutomations)",
    );
  });
});

describe("legacy goals: displayed scope follows the list switch", () => {
  it("filters goal entries by the same workspace identity key as task cards", () => {
    const goals = [
      goalEntry("s-current", LOCAL_CURRENT),
      goalEntry("s-other", LOCAL_OTHER),
      goalEntry("s-remote", REMOTE_ROOT, REMOTE_IDENTITY),
    ];
    expect(
      filterAutomationsByWorkspaceScope(goals, {
        scope: "current",
        workspacePath: LOCAL_CURRENT,
      }).map((entry) => entry.sessionId),
    ).toEqual(["s-current"]);
    expect(
      filterAutomationsByWorkspaceScope(goals, {
        scope: "all",
        workspacePath: LOCAL_CURRENT,
      }).map((entry) => entry.sessionId),
    ).toEqual(["s-current", "s-other", "s-remote"]);
  });

  it("wires the scope filter into the rendered legacy-goal list", () => {
    expect(automationsSectionSource).toContain("filterAutomationsByWorkspaceScope(goals, {");
    expect(automationsSectionSource).not.toContain(
      "goals.filter((entry) => !referencedGoalSessionIds.has(entry.sessionId))",
    );
  });
});

describe("legacy goals: project badge resolves from workspace coordinates", () => {
  it("resolves a local project name by workspace path", () => {
    const localProject = project("p1", "创作端项目", "local", LOCAL_CURRENT);
    expect(
      resolveLegacyGoalProjectDisplay({
        entry: goalEntry("s1", LOCAL_CURRENT),
        projects: [localProject],
      }),
    ).toMatchObject({ label: "创作端项目", resolved: true });
  });

  it("resolves a remote project name by identity", () => {
    const remoteProject = project("p2", "云机仓库", REMOTE_HOST_ID, REMOTE_ROOT);
    expect(
      resolveLegacyGoalProjectDisplay({
        entry: goalEntry("s2", REMOTE_ROOT, REMOTE_IDENTITY),
        projects: [remoteProject],
      }),
    ).toMatchObject({ label: "云机仓库", resolved: true });
  });

  it("falls back to a readable workspace path when the project is not in the directory", () => {
    expect(
      resolveLegacyGoalProjectDisplay({
        entry: goalEntry("s3", LOCAL_OTHER),
        projects: [],
      }),
    ).toMatchObject({ label: LOCAL_OTHER, resolved: false });
  });

  it("renders the project chip on the legacy goal row", () => {
    const rowSource = readFileSync(
      new URL("../src/settings/LegacyGoalRow.tsx", import.meta.url),
      "utf8",
    ).replaceAll("\r\n", "\n");
    expect(rowSource).toContain('data-testid="legacy-goal-project-chip"');
    expect(automationsSectionSource).toContain("resolveLegacyGoalProjectDisplay(entry)");
  });
});
