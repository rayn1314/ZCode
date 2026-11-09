import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * 派发路径的 Host 归属契约（ADR 0005：执行在目标环境）。
 *
 * automation 行落在本机权威库，但 `projectId` 只在**它所属 Host 的项目表**里有意义。
 * 派发必须把 `projectId` 交给按目标身份解析出的 task service，不能交给本机项目表。
 * Host 进程是独立 utility process，单测里无法只挂载它观察 RPC 走向；这里按仓库既有做法
 * 用源码契约守住关键调用点（参见 packages/ui/test/automationAuthorityOwnership.test.ts）。
 *
 * 换行统一归一成 LF：Windows 检出是 CRLF，跨行片段会匹配不到。
 */
const hostSource = readFileSync(
  new URL("../src/host/index.ts", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");

const schedulerSource = readFileSync(
  new URL("../src/scheduler/index.ts", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");

function sliceBetween(source: string, startToken: string, endToken: string): string {
  const start = source.indexOf(startToken);
  const end = source.indexOf(endToken, start + startToken.length);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe("automation dispatch keeps projectId inside the target host", () => {
  const dispatchSource = sliceBetween(
    hostSource,
    "async function dispatchCronRun(",
    "async function dispatchManualAutomationRun(",
  );
  const targetResolutionSource = sliceBetween(
    hostSource,
    "function resolveAutomationTargetServices(",
    "function cronRunSubscriptionKey(",
  );

  it("resolves the task service from the automation target, not from local services", () => {
    expect(dispatchSource).toContain(
      "const targetServices = resolveAutomationTargetServices(request);",
    );
    expect(dispatchSource).toContain(
      "const zcodeTaskService = targetServices.getOptional(IZCodeTaskService);",
    );
    // 本机 services 变量绝不能出现在派发路径里：远端身份的 projectId 会因此被拿到本机表解析。
    expect(dispatchSource).not.toContain("activeServices.getOptional(IZCodeTaskService)");
  });

  it("hands projectId to the target host's createTask", () => {
    expect(dispatchSource).toContain("await zcodeTaskService.createTask({");
    expect(dispatchSource).toContain("projectId: request.projectId,");
  });

  it("fails instead of falling back to local when a remote target is offline", () => {
    // 远端身份找不到 logical session 必须报错；回落本机就是把远端 projectId 当本机项目解析。
    expect(targetResolutionSource).toContain(
      "windowRemoteConnectionRegistry.findSessionForWorkspace(request)",
    );
    expect(targetResolutionSource).toContain(
      "if (request.workspaceIdentity && isRemoteWorkspaceIdentity(request.workspaceIdentity)) {",
    );
    expect(targetResolutionSource).toContain(
      'throw new Error("Automation 目标 Remote Host 当前不可用");',
    );
  });

  it("forwards the row's projectId from the scheduler to the host dispatch request", () => {
    expect(schedulerSource).toContain("projectId: automation.projectId,");
  });
});
