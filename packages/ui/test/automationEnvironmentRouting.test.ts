import { afterEach, describe, expect, it, vi } from "vitest";
import type { IZCodeAgentService, IServiceAccessor, VirtualProject } from "@zcode/services";
import {
  AUTOMATION_CREATE_LIMIT,
  AUTOMATION_CREATE_LIMIT_ERROR_CODE,
  type ZCodeAutomation,
} from "@zcode/shared";
import {
  buildAutomationEnvironmentEndpoints,
  shouldShowAutomationEnvironmentChip,
} from "@/settings/automationEnvironments.js";
import {
  AUTOMATION_ENVIRONMENT_OFFLINE_ERROR_CODE,
  AUTOMATION_LOCAL_ENVIRONMENT_KEY,
  countAutomationsByEnvironment,
  useAutomationManagementStore,
  type AutomationEnvironmentSource,
} from "@/store/automationManagementStore.js";

const REMOTE_ENVIRONMENT_KEY = "remote:ssh:host-1.example:22:zcode";
const REMOTE_IDENTITY = `${REMOTE_ENVIRONMENT_KEY}:/srv/app`;
const OFFLINE_ENVIRONMENT_KEY = "remote:ssh:offline.example:22:zcode";

function makeAutomation(overrides: Partial<ZCodeAutomation> = {}): ZCodeAutomation {
  return {
    automationId: "automation-1",
    title: "task",
    cronExpr: "0 9 * * *",
    prompt: "run",
    workspaceKey: "/tmp/ws",
    workspacePath: "/tmp/ws",
    locationKind: "local",
    recurring: true,
    runCount: 0,
    enabled: true,
    lifecycleStatus: "active",
    dispatchStatus: "idle",
    dispatchAttempts: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeLocalRow(overrides: Partial<ZCodeAutomation> = {}): ZCodeAutomation {
  return makeAutomation(overrides);
}

function makeRemoteRow(overrides: Partial<ZCodeAutomation> = {}): ZCodeAutomation {
  return makeAutomation({
    automationId: "remote-automation-1",
    workspacePath: "/srv/app",
    workspaceIdentity: REMOTE_IDENTITY,
    workspaceKey: REMOTE_IDENTITY,
    locationKind: "remote",
    updatedAt: 2,
    ...overrides,
  });
}

function remoteProject(): VirtualProject {
  return {
    id: "remote-project-1",
    name: "app",
    hostId: REMOTE_ENVIRONMENT_KEY,
    deleted: false,
    roots: [{ rootPath: "/srv/app", isPrimary: true }],
  } as unknown as VirtualProject;
}

function remoteAccessor(agentService: IZCodeAgentService): IServiceAccessor {
  return { zcodeAgentService: agentService } as unknown as IServiceAccessor;
}

function localEnvironment(agentService: IZCodeAgentService): AutomationEnvironmentSource {
  return { key: AUTOMATION_LOCAL_ENVIRONMENT_KEY, label: "Local", online: true, agentService };
}

function remoteEnvironment(
  agentService: IZCodeAgentService,
  key = REMOTE_ENVIRONMENT_KEY,
): AutomationEnvironmentSource {
  return { key, label: "host-1", online: true, agentService };
}

async function initializeWith(
  environments: readonly AutomationEnvironmentSource[],
  workspacePath = "/tmp/ws",
): Promise<void> {
  await useAutomationManagementStore.getState().initialize({
    workspacePath,
    environments,
  });
}

describe("automation multi-source environment routing", () => {
  afterEach(() => {
    useAutomationManagementStore.setState(useAutomationManagementStore.getInitialState(), true);
  });

  it("keeps a known offline environment in the endpoint list without a channel", () => {
    const localAgentService = {} as IZCodeAgentService;
    const endpoints = buildAutomationEnvironmentEndpoints({
      projects: [remoteProject()],
      hosts: [],
      localLabel: "This device",
      localAgentService,
      remoteServicesByHostId: new Map(),
    });

    expect(endpoints[0]).toMatchObject({
      key: AUTOMATION_LOCAL_ENVIRONMENT_KEY,
      kind: "local",
      online: true,
      agentService: localAgentService,
    });
    // 离线环境仍出现在清单里（界面给「未连接」提示），但不挂断连代理，避免按钮转圈等超时。
    expect(endpoints[1]).toMatchObject({
      key: REMOTE_ENVIRONMENT_KEY,
      kind: "remote",
      online: false,
      workspaceKeys: [REMOTE_IDENTITY],
    });
    expect(endpoints[1]?.agentService).toBeUndefined();
  });

  it("attaches the live channel only when the host has registered services", () => {
    const remoteAgentService = {} as IZCodeAgentService;
    const endpoints = buildAutomationEnvironmentEndpoints({
      projects: [remoteProject()],
      hosts: [],
      localLabel: "This device",
      localAgentService: {} as IZCodeAgentService,
      remoteServicesByHostId: new Map([
        [REMOTE_ENVIRONMENT_KEY, remoteAccessor(remoteAgentService)],
      ]),
    });

    expect(endpoints[1]).toMatchObject({
      key: REMOTE_ENVIRONMENT_KEY,
      online: true,
      agentService: remoteAgentService,
    });
  });

  it("merges every readable source and keeps the rest when one source rejects", async () => {
    const localRow = makeLocalRow();
    const remoteRow = makeRemoteRow();
    const local = {
      listAllAutomations: vi.fn(async () => [localRow]),
    } as unknown as IZCodeAgentService;
    const remote = {
      listAllAutomations: vi.fn(async () => [remoteRow]),
    } as unknown as IZCodeAgentService;
    const offline = {
      listAllAutomations: vi.fn(async () => {
        throw new Error("connection lost");
      }),
    } as unknown as IZCodeAgentService;

    await initializeWith([
      localEnvironment(local),
      remoteEnvironment(remote),
      remoteEnvironment(offline, OFFLINE_ENVIRONMENT_KEY),
    ]);

    const state = useAutomationManagementStore.getState();
    expect(state.automations.map((automation) => automation.automationId)).toEqual([
      remoteRow.automationId,
      localRow.automationId,
    ]);
    expect(state.originByAutomationId).toEqual({
      [remoteRow.automationId]: REMOTE_ENVIRONMENT_KEY,
      [localRow.automationId]: AUTOMATION_LOCAL_ENVIRONMENT_KEY,
    });
    expect(state.environmentStatus[AUTOMATION_LOCAL_ENVIRONMENT_KEY]?.online).toBe(true);
    expect(state.environmentStatus[REMOTE_ENVIRONMENT_KEY]?.online).toBe(true);
    expect(state.environmentStatus[OFFLINE_ENVIRONMENT_KEY]).toEqual({
      key: OFFLINE_ENVIRONMENT_KEY,
      online: false,
      error: "connection lost",
    });
  });

  it("routes each write to the row's own environment", async () => {
    const localRow = makeLocalRow();
    const remoteRow = makeRemoteRow();
    const local = {
      listAllAutomations: vi.fn(async () => [localRow]),
      setAutomationEnabled: vi.fn(async () => undefined),
      runAutomationNow: vi.fn(async () => ({ status: "queued" as const })),
    } as unknown as IZCodeAgentService;
    const remote = {
      listAllAutomations: vi.fn(async () => [remoteRow]),
      setAutomationEnabled: vi.fn(async () => undefined),
    } as unknown as IZCodeAgentService;

    await initializeWith([localEnvironment(local), remoteEnvironment(remote)]);

    await useAutomationManagementStore.getState().setEnabled(remoteRow.automationId, false);
    expect(remote.setAutomationEnabled).toHaveBeenCalledWith(
      expect.objectContaining({
        workspacePath: "/srv/app",
        workspaceIdentity: REMOTE_IDENTITY,
        automationId: remoteRow.automationId,
        enabled: false,
      }),
    );
    expect(local.setAutomationEnabled).not.toHaveBeenCalled();

    await useAutomationManagementStore.getState().runAutomationNow(localRow.automationId);
    expect(local.runAutomationNow).toHaveBeenCalledTimes(1);
  });

  it("fails explicitly for an offline row instead of falling back to the local service", async () => {
    const remoteRow = makeRemoteRow();
    const local = {
      runAutomationNow: vi.fn(async () => ({ status: "queued" as const })),
      listAllAutomations: vi.fn(async () => []),
    } as unknown as IZCodeAgentService;
    const remote = { listAllAutomations: vi.fn(async () => []) } as unknown as IZCodeAgentService;

    useAutomationManagementStore.setState({
      workspacePath: "/tmp/ws",
      workspaceIdentity: null,
      automations: [remoteRow],
      originByAutomationId: { [remoteRow.automationId]: REMOTE_ENVIRONMENT_KEY },
      environments: [
        localEnvironment(local),
        { key: REMOTE_ENVIRONMENT_KEY, label: "host-1", online: false, agentService: remote },
      ],
      environmentStatus: {
        [AUTOMATION_LOCAL_ENVIRONMENT_KEY]: {
          key: AUTOMATION_LOCAL_ENVIRONMENT_KEY,
          online: true,
          error: null,
        },
        [REMOTE_ENVIRONMENT_KEY]: {
          key: REMOTE_ENVIRONMENT_KEY,
          online: false,
          error: "connection lost",
        },
      },
    });

    await expect(
      useAutomationManagementStore.getState().runAutomationNow(remoteRow.automationId),
    ).resolves.toBe("environmentOffline");
    expect(local.runAutomationNow).not.toHaveBeenCalled();
    expect(useAutomationManagementStore.getState().error).toContain(
      AUTOMATION_ENVIRONMENT_OFFLINE_ERROR_CODE,
    );
  });

  it("migrates a legacy local row only after the target environment accepted the write", async () => {
    const legacyRow = makeLocalRow({
      automationId: "legacy-row",
      workspacePath: "/srv/app",
      workspaceIdentity: REMOTE_IDENTITY,
      workspaceKey: REMOTE_IDENTITY,
      locationKind: "local",
    });
    const calls: string[] = [];
    const local = {
      listAllAutomations: vi.fn(async () => [legacyRow]),
      deleteAutomation: vi.fn(async () => {
        calls.push("local:delete");
      }),
    } as unknown as IZCodeAgentService;
    const remote = {
      listAllAutomations: vi.fn(async () => []),
      createAutomation: vi.fn(async (params: { title: string }) => {
        calls.push("remote:create");
        return makeRemoteRow({ title: params.title });
      }),
    } as unknown as IZCodeAgentService;

    await initializeWith([localEnvironment(local), remoteEnvironment(remote)]);

    await expect(
      useAutomationManagementStore
        .getState()
        .updateAutomation(legacyRow.automationId, { title: "renamed" }),
    ).resolves.toBe(true);

    expect(remote.createAutomation).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "renamed",
        workspacePath: "/srv/app",
        workspaceIdentity: REMOTE_IDENTITY,
      }),
    );
    expect(local.deleteAutomation).toHaveBeenCalledWith(
      expect.objectContaining({ automationId: legacyRow.automationId }),
    );
    expect(calls).toEqual(["remote:create", "local:delete"]);
    expect(useAutomationManagementStore.getState().operationId).toBeNull();
  });

  it("keeps the local legacy row when the target environment rejects the write", async () => {
    const legacyRow = makeLocalRow({
      automationId: "legacy-row",
      workspacePath: "/srv/app",
      workspaceIdentity: REMOTE_IDENTITY,
      workspaceKey: REMOTE_IDENTITY,
      locationKind: "local",
    });
    const local = {
      listAllAutomations: vi.fn(async () => [legacyRow]),
      deleteAutomation: vi.fn(async () => undefined),
    } as unknown as IZCodeAgentService;
    const remote = {
      listAllAutomations: vi.fn(async () => []),
      createAutomation: vi.fn(async () => {
        throw new Error("disk is full");
      }),
    } as unknown as IZCodeAgentService;

    await initializeWith([localEnvironment(local), remoteEnvironment(remote)]);

    await expect(
      useAutomationManagementStore.getState().updateAutomation(legacyRow.automationId, {
        title: "renamed",
      }),
    ).resolves.toBe(false);

    expect(local.deleteAutomation).not.toHaveBeenCalled();
    expect(
      useAutomationManagementStore
        .getState()
        .automations.some((automation) => automation.automationId === legacyRow.automationId),
    ).toBe(true);
    expect(useAutomationManagementStore.getState().error).toBe("disk is full");
    expect(useAutomationManagementStore.getState().operationId).toBeNull();
  });

  it("counts the 20-row create limit per environment instead of over the merged list", async () => {
    const localRows = Array.from({ length: AUTOMATION_CREATE_LIMIT }, (_, index) =>
      makeLocalRow({ automationId: `local-${index}`, createdAt: index, updatedAt: index }),
    );
    const local = {
      listAllAutomations: vi.fn(async () => localRows),
      createAutomation: vi.fn(async () => null),
    } as unknown as IZCodeAgentService;
    const remote = {
      listAllAutomations: vi.fn(async () => []),
      createAutomation: vi.fn(async () => makeRemoteRow({ automationId: "remote-created" })),
    } as unknown as IZCodeAgentService;

    await initializeWith([localEnvironment(local), remoteEnvironment(remote)]);

    expect(
      countAutomationsByEnvironment(
        useAutomationManagementStore.getState().automations,
        useAutomationManagementStore.getState().originByAutomationId,
      ),
    ).toEqual({ [AUTOMATION_LOCAL_ENVIRONMENT_KEY]: AUTOMATION_CREATE_LIMIT });

    // 本机已满，远端为空：远端仍可创建。
    await expect(
      useAutomationManagementStore.getState().createAutomation(
        {
          title: "remote task",
          cronExpr: "0 10 * * *",
          prompt: "run",
          workspacePath: "/srv/app",
          workspaceIdentity: REMOTE_IDENTITY,
        },
        REMOTE_ENVIRONMENT_KEY,
      ),
    ).resolves.toEqual(expect.objectContaining({ automationId: "remote-created" }));
    expect(remote.createAutomation).toHaveBeenCalledTimes(1);

    // 本机目标达到上限时被拒。
    await expect(
      useAutomationManagementStore
        .getState()
        .createAutomation(
          { title: "local task", cronExpr: "0 10 * * *", prompt: "run" },
          AUTOMATION_LOCAL_ENVIRONMENT_KEY,
        ),
    ).resolves.toBeNull();
    expect(local.createAutomation).not.toHaveBeenCalled();
    expect(useAutomationManagementStore.getState().error).toContain(
      AUTOMATION_CREATE_LIMIT_ERROR_CODE,
    );
  });
});

describe("shouldShowAutomationEnvironmentChip", () => {
  it("只在环境信息比当前 tab 更有信息量时露徽标", () => {
    // 当前项目视图、来源与当前 tab 相同：不标（每张卡重复设备名没有信息量）。
    expect(
      shouldShowAutomationEnvironmentChip({
        scope: "current",
        originKey: AUTOMATION_LOCAL_ENVIRONMENT_KEY,
        currentEnvironmentKey: AUTOMATION_LOCAL_ENVIRONMENT_KEY,
        legacyLocalRow: false,
      }),
    ).toBe(false);
    // 全局总览：必标，否则混排的行分不清在哪台机器上跑。
    expect(
      shouldShowAutomationEnvironmentChip({
        scope: "all",
        originKey: REMOTE_ENVIRONMENT_KEY,
        currentEnvironmentKey: AUTOMATION_LOCAL_ENVIRONMENT_KEY,
        legacyLocalRow: false,
      }),
    ).toBe(true);
    // 当前项目视图里混进了别的环境的行：标该行来源。
    expect(
      shouldShowAutomationEnvironmentChip({
        scope: "current",
        originKey: REMOTE_ENVIRONMENT_KEY,
        currentEnvironmentKey: AUTOMATION_LOCAL_ENVIRONMENT_KEY,
        legacyLocalRow: false,
      }),
    ).toBe(true);
    // 旧行：本机点火、目标是远端，哪怕当前就在本机 tab 也要标出差异。
    expect(
      shouldShowAutomationEnvironmentChip({
        scope: "current",
        originKey: AUTOMATION_LOCAL_ENVIRONMENT_KEY,
        currentEnvironmentKey: AUTOMATION_LOCAL_ENVIRONMENT_KEY,
        legacyLocalRow: true,
      }),
    ).toBe(true);
  });
});
