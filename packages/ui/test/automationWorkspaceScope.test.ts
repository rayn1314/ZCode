import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildRemoteHostWorkspaceIdentity, type ZCodeAutomation } from "@zcode/shared";
import enUS from "@/i18n/locales/en-US.js";
import zhCN from "@/i18n/locales/zh-CN.js";
import {
  DEFAULT_AUTOMATION_LIST_SCOPE,
  filterAutomationsByWorkspaceScope,
  hasAutomationWorkspaceContext,
  resolveAutomationRowWorkspaceKey,
  resolveAutomationScopeEmptyState,
  resolveCurrentWorkspaceKey,
} from "@/settings/automationWorkspaceScope.js";

// 源码契约断言统一归一换行：core.autocrlf 的 Windows 检出里源码是 CRLF。
const automationsSectionSource = readFileSync(
  new URL("../src/settings/AutomationsSection.tsx", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");

const LOCAL_PROJECT_PATH = "E:/zcode-local";
const OTHER_LOCAL_PATH = "D:/other-project";
const REMOTE_HOST_ID = "remote:ssh:host-1.example:22:zcode";
const REMOTE_ROOT = "/srv/app";
const REMOTE_IDENTITY = buildRemoteHostWorkspaceIdentity(REMOTE_HOST_ID, REMOTE_ROOT);

type AutomationRow = Pick<
  ZCodeAutomation,
  "automationId" | "title" | "workspacePath" | "workspaceIdentity"
>;

function row(automationId: string, workspacePath: string, identity?: string): AutomationRow {
  return {
    automationId,
    title: automationId,
    workspacePath,
    ...(identity ? { workspaceIdentity: identity } : {}),
  };
}

/** 本机库里三行：当前本地项目、另一个本地项目、远端项目（同一个远端根路径）。 */
const rows: AutomationRow[] = [
  row("local-current", LOCAL_PROJECT_PATH),
  row("local-other", OTHER_LOCAL_PATH),
  row("remote-current", REMOTE_ROOT, REMOTE_IDENTITY),
];

const ids = (list: readonly AutomationRow[]) => list.map((item) => item.automationId);

describe("automation list workspace scope", () => {
  it("shows only the current local project's rows by default", () => {
    // 第一性原则：进了哪个环境就看哪个环境的任务，而不是把所有项目的行混在一起。
    expect(DEFAULT_AUTOMATION_LIST_SCOPE).toBe("current");
    expect(
      ids(
        filterAutomationsByWorkspaceScope(rows, {
          scope: DEFAULT_AUTOMATION_LIST_SCOPE,
          workspacePath: LOCAL_PROJECT_PATH,
        }),
      ),
    ).toEqual(["local-current"]);
  });

  it("matches remote rows by workspaceIdentity, not by bare path", () => {
    const withLookAlikeLocalRow = [
      ...rows,
      // 同一个 /srv/app 路径的本地行与远端项目是两回事，不能按 path 混为一谈。
      row("local-lookalike", REMOTE_ROOT),
    ];

    expect(
      ids(
        filterAutomationsByWorkspaceScope(withLookAlikeLocalRow, {
          scope: "current",
          workspacePath: REMOTE_ROOT,
          workspaceIdentity: REMOTE_IDENTITY,
        }),
      ),
    ).toEqual(["remote-current"]);
  });

  it("shows every project's rows when the scope is all", () => {
    expect(
      ids(
        filterAutomationsByWorkspaceScope(rows, {
          scope: "all",
          workspacePath: LOCAL_PROJECT_PATH,
        }),
      ),
    ).toEqual(["local-current", "local-other", "remote-current"]);
  });

  it("uses workspaceIdentity?.trim() || workspacePath as the identity key", () => {
    // 全仓唯一口径：空白 identity 不能当成身份，identity 优先于 path。
    expect(resolveCurrentWorkspaceKey({ workspacePath: "  E:/zcode-local  " })).toBe(
      LOCAL_PROJECT_PATH,
    );
    expect(
      resolveCurrentWorkspaceKey({
        workspacePath: "/mnt/e/ZCode",
        workspaceIdentity: `  ${REMOTE_IDENTITY}  `,
      }),
    ).toBe(REMOTE_IDENTITY);
    expect(
      resolveAutomationRowWorkspaceKey(
        row("remote-current", REMOTE_ROOT, `  ${REMOTE_IDENTITY}  `),
      ),
    ).toBe(REMOTE_IDENTITY);
  });

  it("does not filter when there is no workspace context", () => {
    // 未打开项目的全局设置页没有「当前项目」：只看全部，且界面不渲染开关。
    expect(hasAutomationWorkspaceContext({ workspacePath: null })).toBe(false);
    expect(hasAutomationWorkspaceContext({ workspacePath: "   " })).toBe(false);
    expect(hasAutomationWorkspaceContext({ workspacePath: LOCAL_PROJECT_PATH })).toBe(true);
    expect(
      ids(filterAutomationsByWorkspaceScope(rows, { scope: "current", workspacePath: null })),
    ).toEqual(["local-current", "local-other", "remote-current"]);
  });

  it("distinguishes an empty current project from an empty library", () => {
    expect(
      resolveAutomationScopeEmptyState({
        scope: "current",
        hasWorkspaceContext: true,
        totalCount: 3,
        scopedCount: 0,
      }),
    ).toBe("currentProjectEmpty");
    expect(
      resolveAutomationScopeEmptyState({
        scope: "current",
        hasWorkspaceContext: true,
        totalCount: 3,
        scopedCount: 1,
      }),
    ).toBe("list");
    expect(
      resolveAutomationScopeEmptyState({
        scope: "all",
        hasWorkspaceContext: true,
        totalCount: 3,
        scopedCount: 0,
      }),
    ).toBe("allEmpty");
    expect(
      resolveAutomationScopeEmptyState({
        scope: "all",
        hasWorkspaceContext: false,
        totalCount: 0,
        scopedCount: 0,
      }),
    ).toBe("allEmpty");
  });
});

describe("automation list workspace scope UI contract", () => {
  it("filters the rendered list through the shared identity key", () => {
    expect(automationsSectionSource).toContain("filterAutomationsByWorkspaceScope(automations, {");
    expect(automationsSectionSource).not.toContain("workspacePath.startsWith");
  });

  it("renders the current/all switch only when a workspace context exists", () => {
    expect(automationsSectionSource).toMatch(
      /\{hasWorkspaceContext \? \(\s*<div\n\s+className="mt-5"\n\s+data-automations-workspace-scope/,
    );
    // 开关是组件本地状态：不写进设置持久化。
    expect(automationsSectionSource).toContain(
      "useState<AutomationListScope>(DEFAULT_AUTOMATION_LIST_SCOPE)",
    );
  });

  it("keeps the filtered-empty state distinct from the existing empty card", () => {
    expect(automationsSectionSource).toContain("data-automations-workspace-scope-empty");
    expect(automationsSectionSource).toContain('id: "automations.workspaceScope.empty.title"');
    expect(automationsSectionSource).toContain('id: "automations.workspaceScope.empty.hint"');
    expect(automationsSectionSource).toContain('id: "automations.empty.title"');
  });

  it("localizes the switch and the filtered-empty copy in both locales", () => {
    for (const key of [
      "automations.workspaceScope.label",
      "automations.workspaceScope.current",
      "automations.workspaceScope.all",
      "automations.workspaceScope.empty.title",
      "automations.workspaceScope.empty.hint",
      "automations.workspaceScope.empty.action",
    ] as const) {
      expect(zhCN[key]?.length).toBeGreaterThan(0);
      expect(enUS[key]?.length).toBeGreaterThan(0);
    }
    expect(zhCN["automations.workspaceScope.current"]).toBe("当前项目");
    expect(zhCN["automations.workspaceScope.all"]).toBe("全部项目");
  });
});
