import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { ConnectionProfile, RemoteTarget, ServerRemoteInfo } from "@zcode/shared";
import type { IServiceAccessor } from "@zcode/services";
import type { SourceServerTransportAdapter } from "@zcode/server/source-server";
import {
  detectSourceServerCloneSuspect,
  isSourceServerCloneSuspectDismissed,
} from "../src/host/sourceServerCloneDetection.js";
import { SourceServerConnectionManager } from "../src/host/sourceServerConnectionManager.js";

const sourceServerId = "3cd4f9da-cd79-426c-9d70-75f36e9f6a87";
const otherSourceServerId = "9b0aa1ae-a9de-411e-a16e-e5923316328a";
const instanceA = "11111111-1111-4111-8111-111111111111";
const instanceB = "22222222-2222-4222-8222-222222222222";
const instanceC = "33333333-3333-4333-8333-333333333333";
const reidentifiedSourceServerId = "5f3a4b2c-8d1e-4f6a-9b7c-0d2e4f6a8b1c";

const profileA: ConnectionProfile = {
  profileId: "17ef20b3-622d-4a53-98c1-0cdff29f3e6d",
  transport: "docker",
  target: { kind: "docker", container: "clone-a" },
  createdAt: 1,
};
const profileB: ConnectionProfile = {
  profileId: "2b64db6e-0e63-4c47-9135-c8a5092b2a68",
  transport: "docker",
  target: { kind: "docker", container: "clone-b" },
  createdAt: 1,
};

function probe(
  sourceServerId: string,
  daemonInstanceId?: string,
): { sourceServerId: string; daemonInstanceId?: string } {
  return { sourceServerId, ...(daemonInstanceId ? { daemonInstanceId } : {}) };
}

describe("detectSourceServerCloneSuspect", () => {
  const now = 1000;

  it("flags two live connections with the same serverId and different daemon instances", () => {
    const suspect = detectSourceServerCloneSuspect({
      incoming: probe(sourceServerId, instanceB),
      activePeers: [probe(sourceServerId, instanceA)],
      now,
    });
    expect(suspect).toEqual({
      sourceServerId,
      conflictingInstanceIds: [instanceA],
      detectedAt: now,
    });
  });

  it("does not flag the same daemon instance (multiple routes / reused connection)", () => {
    expect(
      detectSourceServerCloneSuspect({
        incoming: probe(sourceServerId, instanceA),
        activePeers: [probe(sourceServerId, instanceA)],
        now,
      }),
    ).toBeNull();
  });

  it("does not flag different serverIds or a single live connection", () => {
    expect(
      detectSourceServerCloneSuspect({
        incoming: probe(sourceServerId, instanceB),
        activePeers: [probe(otherSourceServerId, instanceA)],
        now,
      }),
    ).toBeNull();
    expect(
      detectSourceServerCloneSuspect({
        incoming: probe(sourceServerId, instanceB),
        activePeers: [],
        now,
      }),
    ).toBeNull();
  });

  it("does not flag when either side lacks daemonInstanceId (legacy server)", () => {
    expect(
      detectSourceServerCloneSuspect({
        incoming: probe(sourceServerId),
        activePeers: [probe(sourceServerId, instanceA)],
        now,
      }),
    ).toBeNull();
    expect(
      detectSourceServerCloneSuspect({
        incoming: probe(sourceServerId, instanceB),
        activePeers: [probe(sourceServerId)],
        now,
      }),
    ).toBeNull();
  });

  it("collects every conflicting instance when three machines share one serverId", () => {
    const suspect = detectSourceServerCloneSuspect({
      incoming: probe(sourceServerId, instanceC),
      activePeers: [
        probe(sourceServerId, instanceA),
        probe(sourceServerId, instanceB),
        probe(otherSourceServerId, instanceC),
      ],
      now,
    });
    // 双向：后到者与全部先到者比对，冲突集合去重升序。
    expect(suspect?.conflictingInstanceIds).toEqual([instanceA, instanceB]);
  });
});

describe("isSourceServerCloneSuspectDismissed", () => {
  it("is dismissed only when every involved instance has been excused", () => {
    const dismissed = new Set([instanceA, instanceB]);
    expect(
      isSourceServerCloneSuspectDismissed(
        { conflictingInstanceIds: [instanceA] },
        probe(sourceServerId, instanceB),
        dismissed,
      ),
    ).toBe(true);
    // 新 instanceId（克隆机重启）出现时豁免不再覆盖，检测重新生效。
    expect(
      isSourceServerCloneSuspectDismissed(
        { conflictingInstanceIds: [instanceA] },
        probe(sourceServerId, instanceC),
        dismissed,
      ),
    ).toBe(false);
    expect(
      isSourceServerCloneSuspectDismissed(
        { conflictingInstanceIds: [instanceA] },
        probe(sourceServerId, instanceB),
        new Set([instanceA]),
      ),
    ).toBe(false);
  });
});

function createServerInfo(daemonInstanceId?: string, serverId?: string): ServerRemoteInfo {
  return {
    serverId: serverId ?? sourceServerId,
    version: "3.8.0",
    protocolVersion: 1,
    authRequired: true,
    workspaces: [],
    compatibility: {
      schemaVersion: 1,
      productVersion: "3.8.0",
      minCompatibleVersion: "3.8.0",
    },
    identity: { osUser: "alice", hostname: "devbox" },
    migration: { failedPathCount: 0 },
    capabilities: { desktopContinuous: true, websocketRpc: true },
    ...(daemonInstanceId ? { daemonInstanceId } : {}),
  };
}

function createAdapter(): SourceServerTransportAdapter {
  return {
    kind: "docker",
    probe: vi.fn(async () => ({
      platform: "linux",
      arch: "x64",
      installed: true,
      installedVersion: "3.8.0",
    })),
    installOrUpdate: vi.fn(async () => undefined),
    ensureDaemon: vi.fn(async () => ({ port: 43123, ingressToken: "token" })),
    openChannel: vi.fn(async () => new PassThrough()),
    exec: vi.fn(),
    createFileTransfer: vi.fn(() => ({ exec: vi.fn(), upload: vi.fn(async () => undefined) })),
  };
}

interface ManagerHarness {
  manager: SourceServerConnectionManager;
  setServerInfoForNextConnect: (info: ServerRemoteInfo) => void;
  /** 下一次握手按「用户确认身份换代」返回：identityChanged + 绑定新 serverId 的生效 profile。 */
  confirmIdentityChangeOnNextHandshake: () => void;
}

function createManager(): ManagerHarness {
  let nextServerInfo = createServerInfo(instanceA);
  let identityChangeOnNextHandshake = false;
  const dispose = vi.fn();
  const manager = new SourceServerConnectionManager({
    directory: {
      recordHandshake: vi.fn(
        async (
          profileId: string,
          handshake: { sourceServerId: string },
        ): Promise<{ identityChanged: boolean; effectiveProfile?: ConnectionProfile }> => {
          const changed = identityChangeOnNextHandshake;
          identityChangeOnNextHandshake = false;
          if (!changed) return { identityChanged: false };
          // 真实目录在确认换代后把 profile 重新绑定到新 serverId，并回传生效 profile。
          return {
            identityChanged: true,
            effectiveProfile: {
              ...(profileId === profileA.profileId ? profileA : profileB),
              sourceServerId: handshake.sourceServerId,
            },
          };
        },
      ),
    },
    createAdapter: () => createAdapter(),
    connectServer: vi.fn(async () => ({
      serverInfo: nextServerInfo,
      services: {} as IServiceAccessor,
      dispose,
    })),
    compatibilityManifest: createServerInfo().compatibility!,
  });
  return {
    manager,
    setServerInfoForNextConnect: (info) => {
      nextServerInfo = info;
    },
    confirmIdentityChangeOnNextHandshake: () => {
      identityChangeOnNextHandshake = true;
    },
  };
}

describe("SourceServerConnectionManager clone suspect", () => {
  it("marks the suspect on every live profile when a second daemon reports the same serverId", async () => {
    const { manager, setServerInfoForNextConnect } = createManager();
    const target: RemoteTarget = { kind: "docker", container: "clone-a" };
    try {
      await manager.connect({ profile: profileA, target });
      expect(manager.getStateByProfile(profileA.profileId).cloneSuspect).toBeUndefined();
      // 第二台克隆机握手：同 serverId、双活、daemonInstanceId 不同 → suspect。
      // conflictingInstanceIds 是「先到者」的实例身份（incoming 是后到的 B）。
      setServerInfoForNextConnect(createServerInfo(instanceB));
      await manager.connect({ profile: profileB, target });
      expect(manager.getStateByProfile(profileA.profileId).cloneSuspect).toMatchObject({
        conflictingInstanceIds: [instanceA],
      });
      expect(manager.getStateByProfile(profileB.profileId).cloneSuspect).toMatchObject({
        conflictingInstanceIds: [instanceA],
      });
    } finally {
      manager.dispose();
    }
  });

  it("does not flag the same daemon instance or a legacy server without the field", async () => {
    // 同一 daemon 的第二条连接（同 instanceId）：不触发。
    const sameInstance = createManager();
    const target: RemoteTarget = { kind: "docker", container: "clone-a" };
    try {
      sameInstance.setServerInfoForNextConnect(createServerInfo(instanceA));
      await sameInstance.manager.connect({ profile: profileA, target });
      sameInstance.setServerInfoForNextConnect(createServerInfo(instanceA));
      await sameInstance.manager.connect({ profile: profileB, target });
      expect(
        sameInstance.manager.getStateByProfile(profileA.profileId).cloneSuspect,
      ).toBeUndefined();
    } finally {
      sameInstance.manager.dispose();
    }
    // 旧版 server（无 daemonInstanceId）：检测跳过，行为与现状一致。
    const legacy = createManager();
    try {
      legacy.setServerInfoForNextConnect(createServerInfo(undefined));
      await legacy.manager.connect({ profile: profileA, target });
      legacy.setServerInfoForNextConnect(createServerInfo(undefined));
      await legacy.manager.connect({ profile: profileB, target });
      expect(legacy.manager.getStateByProfile(profileA.profileId).cloneSuspect).toBeUndefined();
    } finally {
      legacy.manager.dispose();
    }
  });

  it("clears the suspect via dismiss and stays silent for the same instance combination", async () => {
    const { manager, setServerInfoForNextConnect } = createManager();
    const target: RemoteTarget = { kind: "docker", container: "clone-a" };
    try {
      await manager.connect({ profile: profileA, target });
      setServerInfoForNextConnect(createServerInfo(instanceB));
      await manager.connect({ profile: profileB, target });
      expect(manager.getStateByProfile(profileA.profileId).cloneSuspect).toBeDefined();
      // 用户点「这是同一台机器」：仅关本次提示（豁免不持久化）。
      manager.dismissSourceCloneSuspect(sourceServerId);
      expect(manager.getStateByProfile(profileA.profileId).cloneSuspect).toBeUndefined();
      // 同一 instanceId 组合再次握手：不再提示。
      setServerInfoForNextConnect(createServerInfo(instanceB));
      await manager.connect({ profile: profileB, target });
      expect(manager.getStateByProfile(profileA.profileId).cloneSuspect).toBeUndefined();
      // 新 instanceId（克隆机重启）：检测重新生效。
      setServerInfoForNextConnect(createServerInfo(instanceC));
      await manager.connect({ profile: profileB, target });
      expect(manager.getStateByProfile(profileA.profileId).cloneSuspect).toMatchObject({
        conflictingInstanceIds: [instanceA],
      });
    } finally {
      manager.dispose();
    }
  });

  it("clears the suspect on every involved profile once the identity is reset", async () => {
    const { manager, setServerInfoForNextConnect, confirmIdentityChangeOnNextHandshake } =
      createManager();
    const target: RemoteTarget = { kind: "docker", container: "clone-a" };
    try {
      await manager.connect({ profile: profileA, target });
      setServerInfoForNextConnect(createServerInfo(instanceB));
      await manager.connect({ profile: profileB, target });
      expect(manager.getStateByProfile(profileA.profileId).cloneSuspect).toBeDefined();
      expect(manager.getStateByProfile(profileB.profileId).cloneSuspect).toBeDefined();
      // 重置的真实顺序：先断开旧设备（reidentitySource 的第一步），再以确认换代重连；
      // profile 仍带着旧 serverId，清理据此定位旧记录与全部涉事 profile。
      manager.disconnect(sourceServerId);
      setServerInfoForNextConnect(createServerInfo(instanceC, reidentifiedSourceServerId));
      confirmIdentityChangeOnNextHandshake();
      await manager.connect({
        profile: { ...profileA, sourceServerId },
        target,
        confirmIdentityChange: true,
      });
      // 换代后两台机器不再同 serverId：冲突对双方都确实解除，徽标必须一并清除，
      // 否则用户点了重置、看到「已完成」后提示仍在。
      expect(manager.getStateByProfile(profileA.profileId).cloneSuspect).toBeUndefined();
      expect(manager.getStateByProfile(profileB.profileId).cloneSuspect).toBeUndefined();
    } finally {
      manager.dispose();
    }
  });
});
