import { expect, it } from "vitest";
import {
  createSessionId,
  createToolCallId,
  createTurnId,
  type SessionInfo,
  type SessionMessagePort,
  type SubagentPort,
} from "@zcode/contracts";
import { createInMemoryHookRunner } from "../src/hooks/index.js";
import { InMemoryRuntimeTaskRegistry } from "../src/runtime-task/registry.js";
import { PermissionService, defaultPermissionConfig } from "../src/permission/service.js";
import { createToolExecutor } from "../src/tool/executor.js";
import { sendMessageToolEntry } from "../src/tool/handlers/send-message.js";
import { createToolRegistry } from "../src/tool/registry.js";

function makeExecutor(overrides: {
  runtimeTaskRegistry?: InMemoryRuntimeTaskRegistry;
  findPersistedSubagentTask?: (agentId: string) => unknown;
  sessionStore?: { getSession: (id: never) => Promise<unknown> };
  sessionMessagePort?: SessionMessagePort;
}) {
  const registry = createToolRegistry();
  registry.register(sendMessageToolEntry);
  return createToolExecutor({
    emitEvent: async () => {},
    hookRunner: createInMemoryHookRunner({ hooks: [] }),
    permissionService: new PermissionService(defaultPermissionConfig),
    registry,
    sessionId: createSessionId("sender"),
    turnId: createTurnId("turn"),
    subagentPort: {
      sendMessage: async () => ({
        status: "success",
        messageId: "msg-1",
        delivery: "queued",
        agentId: "agent_research",
      }),
    } as unknown as SubagentPort,
    ...overrides,
  });
}

it("SendMessage 卡面用运行中 registry 子代理的 description 作 targetTitle", async () => {
  const tasks = new InMemoryRuntimeTaskRegistry();
  tasks.register({
    taskId: "agent_research",
    agentId: "agent_research",
    agentType: "general",
    description: "Research odds",
    status: "running",
    startedAt: new Date(),
    type: "local_agent",
  });
  const executor = makeExecutor({ runtimeTaskRegistry: tasks });

  const result = await executor.execute({
    id: createToolCallId("call-1"),
    input: { to: "agent_research", message: "go" },
    name: "SendMessage",
  });

  expect(result.display).toMatchObject({
    kind: "local_agent_message",
    targetTitle: "Research odds",
  });
});

it("registry 未命中时从持久化 lifecycle entry 回填 agent_ 目标的 targetTitle", async () => {
  const executor = makeExecutor({
    findPersistedSubagentTask: async () => ({
      taskId: "agent_old",
      agentId: "agent_old",
      agentType: "general",
      description: "Recovered task",
      status: "completed",
      startedAt: new Date(),
      type: "local_agent",
    }),
  });

  const result = await executor.execute({
    id: createToolCallId("call-2"),
    input: { to: "agent_old", message: "go" },
    name: "SendMessage",
  });

  expect(result.display).toMatchObject({
    kind: "local_agent_message",
    targetTitle: "Recovered task",
  });
});

it("SendMessage 卡面用 sessionStore 中目标会话的 title 作 targetTitle", async () => {
  const target = createSessionId("target");
  const executor = makeExecutor({
    sessionStore: {
      getSession: async () =>
        ({ id: target, title: "Nightly build triage" }) as unknown as SessionInfo,
    },
    sessionMessagePort: {
      deliver: async () => ({ toSessionId: target, messageId: "msg-2", status: "steered" }),
    } as unknown as SessionMessagePort,
  });

  const result = await executor.execute({
    id: createToolCallId("call-3"),
    input: { to: target, message: "go" },
    name: "SendMessage",
  });

  expect(result.display).toMatchObject({
    kind: "local_agent_message",
    targetTitle: "Nightly build triage",
  });
});

it("SendMessage 给 sess_ 目标时把本会话 title 填入投递请求的 fromSessionTitle", async () => {
  const target = createSessionId("target");
  const seen: unknown[] = [];
  const executor = makeExecutor({
    sessionStore: {
      // 发送方 sessionId 是 "sess_sender"；目标会话按 title 返回，验证查的是发送方而非目标。
      getSession: async (id: never) =>
        ({
          id,
          title: id === ("sess_sender" as never) ? "My current chat" : "other",
        }) as unknown as SessionInfo,
    },
    sessionMessagePort: {
      deliver: async (request: { fromSessionTitle?: string }) => {
        seen.push(request.fromSessionTitle);
        return { toSessionId: target, messageId: "msg-3", status: "steered" };
      },
    } as unknown as SessionMessagePort,
  });

  const result = await executor.execute({
    id: createToolCallId("call-4"),
    input: { to: target, message: "go" },
    name: "SendMessage",
  });

  expect(result.success).toBe(true);
  expect(seen).toEqual(["My current chat"]);
});
