import { afterEach, describe, expect, it } from "vitest";
import { validateCoordinationRecipeParams } from "../src/session-coordination/contract.js";
import {
  createCoordinationFixture,
  FIXTURE_NOW,
  type CoordinationTestFixture,
} from "./coordination-test-support.js";

let fixture: CoordinationTestFixture | undefined;

function setup() {
  fixture = createCoordinationFixture();
  return fixture;
}

afterEach(() => {
  fixture?.close();
  fixture = undefined;
});

function validInput(overrides: Record<string, unknown> = {}) {
  return {
    recipeId: "ls-gate-closure",
    kind: "gate_batch" as const,
    workspaceKey: "ws-key",
    displayName: "洛笙 closure",
    argvTemplate: ["bash", "scripts/dev/lane.sh", "--", "node", "scripts/gates/run.mjs"],
    cwdTemplate: "{repoRoot}",
    now: FIXTURE_NOW,
    ...overrides,
  };
}

describe("CoordinationRepo recipes：写读与参数校验", () => {
  it("合法 recipe upsert/get/list 与 setRecipeEnabled 全链路", async () => {
    const f = setup();
    const created = await f.repo.upsertRecipe(validInput());
    expect(created).toMatchObject({
      recipeId: "ls-gate-closure",
      kind: "gate_batch",
      workspaceKey: "ws-key",
      displayName: "洛笙 closure",
      argvTemplateJson: JSON.stringify(validInput().argvTemplate),
      artifactStepsJson: null,
      cwdTemplate: "{repoRoot}",
      paramSchemaJson: "{}",
      timeoutMs: 7_200_000,
      envJson: null,
      resultParser: "exit_code",
      enabled: true,
      createdBy: "human",
      createdAt: FIXTURE_NOW,
      updatedAt: FIXTURE_NOW,
    });
    expect(await f.repo.getRecipe("ls-gate-closure")).toEqual(created);
    expect(await f.repo.getRecipe("missing")).toBeNull();

    const full = await f.repo.upsertRecipe(
      validInput({
        recipeId: "ls-verify-targeted",
        kind: "verify_session",
        artifactSteps: [
          ["pnpm", "run", "build"],
          ["pnpm", "run", "verify:bundle-budget"],
        ],
        paramSchema: { sessionId: "sessionId", "targetTestFiles?": "targetTestFiles?" },
        timeoutMs: 600_000,
        env: {
          unsetEnv: ["ZCODE_PERSONAL_PROVIDER_CONFIG_FILE"],
          setEnv: { CI: "1" },
        },
        resultParser: "luosheng-gate-runs",
        enabled: false,
        createdBy: "human",
        now: FIXTURE_NOW + 1000,
      }),
    );
    expect(full).toMatchObject({
      artifactStepsJson: JSON.stringify([
        ["pnpm", "run", "build"],
        ["pnpm", "run", "verify:bundle-budget"],
      ]),
      paramSchemaJson: JSON.stringify({
        sessionId: "sessionId",
        "targetTestFiles?": "targetTestFiles?",
      }),
      envJson: JSON.stringify({
        unsetEnv: ["ZCODE_PERSONAL_PROVIDER_CONFIG_FILE"],
        setEnv: { CI: "1" },
      }),
      timeoutMs: 600_000,
      resultParser: "luosheng-gate-runs",
      enabled: false,
      updatedAt: FIXTURE_NOW + 1000,
    });

    expect((await f.repo.listRecipes()).map((row) => row.recipeId)).toEqual([
      "ls-gate-closure",
      "ls-verify-targeted",
    ]);
    expect((await f.repo.listRecipes("ws-key")).map((row) => row.recipeId)).toEqual([
      "ls-gate-closure",
      "ls-verify-targeted",
    ]);
    expect(await f.repo.listRecipes("other-ws")).toEqual([]);

    const updated = await f.repo.upsertRecipe(
      validInput({ displayName: "洛笙 closure v2", now: FIXTURE_NOW + 2000 }),
    );
    expect(updated).toMatchObject({
      displayName: "洛笙 closure v2",
      createdBy: "human",
      createdAt: FIXTURE_NOW,
      updatedAt: FIXTURE_NOW + 2000,
    });
    expect(await f.repo.listRecipes()).toHaveLength(2);

    const disabled = await f.repo.setRecipeEnabled("ls-gate-closure", false, FIXTURE_NOW + 3000);
    expect(disabled.enabled).toBe(false);
    expect(disabled.updatedAt).toBe(FIXTURE_NOW + 3000);
    const reenabled = await f.repo.setRecipeEnabled("ls-gate-closure", true, FIXTURE_NOW + 4000);
    expect(reenabled.enabled).toBe(true);
    await expect(f.repo.setRecipeEnabled("missing", false, FIXTURE_NOW + 5000)).rejects.toThrow(
      "配方不存在",
    );
  });

  it("非法入参在写库前被 Zod 拒绝", async () => {
    const f = setup();
    const invalidCases: Array<Record<string, unknown>> = [
      validInput({ recipeId: "" }),
      validInput({ argvTemplate: [] }),
      validInput({ argvTemplate: ["node", 123] }),
      validInput({ timeoutMs: 0 }),
      validInput({ timeoutMs: -1 }),
      validInput({ timeoutMs: 1.5 }),
      validInput({ kind: "bogus" }),
      validInput({ resultParser: "bogus" }),
      validInput({ cwdTemplate: "" }),
      validInput({ artifactSteps: [["pnpm", 1]] }),
      validInput({ env: { unsetEnv: "CONFIG_FILE" } }),
      validInput({ now: 0 }),
      validInput({ unexpectedField: true }),
    ];
    for (const input of invalidCases) {
      await expect(f.repo.upsertRecipe(input as never)).rejects.toThrow();
    }
    expect(await f.repo.listRecipes()).toEqual([]);
  });

  it("setRecipeEnabled 只停用，不物理删除配方行", async () => {
    const f = setup();
    await f.repo.upsertRecipe(validInput());
    const disabled = await f.repo.setRecipeEnabled("ls-gate-closure", false, FIXTURE_NOW + 1000);
    expect(disabled.enabled).toBe(false);
    expect((await f.repo.getRecipe("ls-gate-closure"))?.enabled).toBe(false);
    const count = f.db
      .prepare(`SELECT COUNT(*) AS count FROM coord_recipes WHERE recipe_id = ?`)
      .get("ls-gate-closure") as { count: number };
    expect(Number(count.count)).toBe(1);
  });

  it("参数校验注册表纯函数正反例（按名取预定义 Zod schema，不执行 DB 代码）", () => {
    expect(
      validateCoordinationRecipeParams(
        { baseCommitSha: "baseCommitSha", "artifactChecks?": "artifactChecks?" },
        { baseCommitSha: "a".repeat(40) },
      ),
    ).toEqual({ ok: true, params: { baseCommitSha: "a".repeat(40) } });
    expect(
      validateCoordinationRecipeParams(
        {
          targetTestFiles: "targetTestFiles",
          failureRouting: "failureRouting",
        },
        {
          targetTestFiles: ["packages/services/test/coordinationRecipes.test.ts"],
          failureRouting: "auto_distribute",
        },
      ).ok,
    ).toBe(true);
    expect(
      validateCoordinationRecipeParams(
        { targetTestFiles: "targetTestFiles" },
        { targetTestFiles: ["../evil.test.ts"] },
      ),
    ).toMatchObject({ ok: false, reason: "invalid_params" });
    expect(
      validateCoordinationRecipeParams(
        { sessionId: "sessionId" },
        { sessionId: "sess-1", extra: true },
      ),
    ).toMatchObject({ ok: false, reason: "invalid_params" });
    expect(validateCoordinationRecipeParams({ baseCommitSha: "process.exit" }, {})).toMatchObject({
      ok: false,
      reason: "invalid_param_schema",
    });
  });
});
