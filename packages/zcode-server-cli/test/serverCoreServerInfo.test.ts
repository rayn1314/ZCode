import { describe, expect, it } from "vitest";
import { ServiceCollection } from "@zcode/services";
import { createCoreHttpServer } from "../src/server-core/http.js";

async function fetchServerInfo(port: number): Promise<Record<string, unknown>> {
  const response = await fetch(`http://127.0.0.1:${port}/api/server-info`);
  return (await response.json()) as Record<string, unknown>;
}

describe("createCoreHttpServer server-info", () => {
  it("reports daemonInstanceId that is a UUID and stable within the process", async () => {
    const server = await createCoreHttpServer(new ServiceCollection(), { port: 0 });
    try {
      const first = await fetchServerInfo(server.port);
      const second = await fetchServerInfo(server.port);
      const instanceId = first.daemonInstanceId;
      expect(instanceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
      // 进程内稳定：多次请求返回同一实例身份，Desktop 据此归并同一 daemon 的多条 route。
      expect(second.daemonInstanceId).toBe(instanceId);
    } finally {
      await server.close();
    }
  });

  it("generates a different daemonInstanceId per server instance (restart semantics)", async () => {
    // daemonInstanceId 标识「这次启动的实例」而不是机器：不持久化，新进程必然拿到新值。
    const first = await createCoreHttpServer(new ServiceCollection(), { port: 0 });
    const second = await createCoreHttpServer(new ServiceCollection(), { port: 0 });
    try {
      const [firstInfo, secondInfo] = await Promise.all([
        fetchServerInfo(first.port),
        fetchServerInfo(second.port),
      ]);
      expect(firstInfo.daemonInstanceId).not.toBe(secondInfo.daemonInstanceId);
    } finally {
      await first.close();
      await second.close();
    }
  });

  it("keeps serverId on the wire while carrying daemonInstanceId alongside", async () => {
    const server = await createCoreHttpServer(new ServiceCollection(), {
      port: 0,
      serverId: "11111111-1111-4111-8111-111111111111",
    });
    try {
      const info = await fetchServerInfo(server.port);
      expect(info.serverId).toBe("11111111-1111-4111-8111-111111111111");
      expect(typeof info.daemonInstanceId).toBe("string");
    } finally {
      await server.close();
    }
  });
});
