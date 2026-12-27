import { describe, expect, it, vi } from "vitest";
import { IHooksService, type IServiceAccessor } from "@zcode/services";
import { ChannelClient, ChannelServer, ProxyChannel, createQueuePair } from "@zcode/rpc";
import {
  buildRemoteWorkspaceSessionServices,
  buildRemoteWorkspaceSessionServicesForRegistration,
  buildServerRemoteWorkspaceSessionServices,
} from "../src/renderer/src/remoteWorkspaceSessionServices.js";

function makeServices(id: string): IServiceAccessor {
  return {
    fileService: { id, service: "file" },
    gitService: { id, service: "git" },
    gitCheckpointService: { id, service: "gitCheckpoint" },
    systemService: { id, service: "system" },
    terminalService: { id, service: "terminal" },
    promptAttachmentTransferService: { id, service: "prompt-attachment-transfer" },
    zcodeAgentService: { id, service: "zcode-agent" },
    zcodeTaskService: { id, service: "zcode-task" },
    zcodeSessionService: { id, service: "zcode-session" },
    conversationShareService: { id, service: "conversation-share" },
    sessionCoordinationService: { id, service: "session-coordination" },
    fileWatcherService: { id, service: "fileWatcher" },
    skillsService: { id, service: "skills" },
    skillSyncService: { id, service: "skill-sync" },
    mcpSyncService: { id, service: "mcp-sync" },
    pluginSyncService: { id, service: "plugin-sync" },
    pluginsService: { id, service: "plugins" },
    commandsService: { id, service: "commands" },
    hooksService: { id, service: "hooks" },
    genUiService: { id, service: "gen-ui" },
    clientScenesService: { id, service: "clientScenes" },
    settingService: { id, service: "setting" },
    credentialService: { id, service: "credential" },
    oauthService: { id, service: "oauth" },
    broadcastService: { id, service: "broadcast" },
    modelSelectionService: { id, service: "model-selection" },
    providerSettingsService: { id, service: "provider-settings" },
  } as unknown as IServiceAccessor;
}

describe("buildRemoteWorkspaceSessionServices", () => {
  it("uses remote filesystem/runtime services and keeps local global services", () => {
    const baseServices = makeServices("base");
    const remoteServices = makeServices("remote");

    const merged = buildRemoteWorkspaceSessionServices(baseServices, remoteServices);

    expect(merged.fileService).toBe(remoteServices.fileService);
    expect(merged.gitService).toBe(remoteServices.gitService);
    expect(merged.gitCheckpointService).toBe(remoteServices.gitCheckpointService);
    expect(merged.systemService).toBe(remoteServices.systemService);
    expect(merged.terminalService).toBe(remoteServices.terminalService);
    expect(merged.promptAttachmentTransferService).toBe(
      remoteServices.promptAttachmentTransferService,
    );
    expect(merged.zcodeAgentService).toBe(remoteServices.zcodeAgentService);
    expect(merged.zcodeTaskService).toBe(remoteServices.zcodeTaskService);
    expect(merged.zcodeSessionService).toBe(remoteServices.zcodeSessionService);
    expect(merged.conversationShareService).toBe(remoteServices.conversationShareService);
    // 圆桌工作台事实属于项目所在 Host：远端工作区必须用远端统筹服务，不能回落到本机 base。
    expect(merged.sessionCoordinationService).toBe(remoteServices.sessionCoordinationService);
    expect(merged.fileWatcherService).toBe(remoteServices.fileWatcherService);
    // Provider/Model View 属于目标 Remote Environment；不能随 ...baseServices 回落到本地。
    expect(merged.modelSelectionService).toBe(remoteServices.modelSelectionService);
    expect(merged.providerSettingsService).toBe(remoteServices.providerSettingsService);
    expect(merged.skillsService).toBe(remoteServices.skillsService);
    expect(merged.skillSyncService).toBe(remoteServices.skillSyncService);
    expect(merged.mcpSyncService).toBe(remoteServices.mcpSyncService);
    expect(merged.pluginSyncService).toBe(remoteServices.pluginSyncService);
    expect(merged.pluginsService).toBe(remoteServices.pluginsService);
    expect(merged.commandsService).toBe(remoteServices.commandsService);
    // Bug 回归（2026-08-28 用户反馈「点去审核后没有任何待审 Hook」）：SSH 远程工作区的
    // hooksService 曾被 ...baseServices 展开静默回落到本机 host，远程机器上的
    // workspace hooks（含待审项）永远加载不出来。hooks 读写与 trust 授权必须打到远端。
    expect(merged.hooksService).toBe(remoteServices.hooksService);
    // Gen UI 读端必须落在执行端：Agent 把 ::visualize 文件写到远端数据根，
    // 本机实例用自己的 outputRoot 校验 POSIX 路径必然越界（A2 回归）。
    expect(merged.genUiService).toBe(remoteServices.genUiService);

    expect(merged.clientScenesService).toBe(baseServices.clientScenesService);
    expect(merged.settingService).toBe(baseServices.settingService);
    expect(merged.credentialService).toBe(baseServices.credentialService);
    expect(merged.oauthService).toBe(baseServices.oauthService);
    expect(merged.broadcastService).toBe(baseServices.broadcastService);
  });

  it("uses server-authoritative services for server remote workspaces", () => {
    const baseServices = makeServices("base");
    const remoteServices = makeServices("remote");

    const merged = buildServerRemoteWorkspaceSessionServices(baseServices, remoteServices);

    expect(merged.fileService).toBe(remoteServices.fileService);
    expect(merged.zcodeTaskService).toBe(remoteServices.zcodeTaskService);
    expect(merged.sessionCoordinationService).toBe(remoteServices.sessionCoordinationService);
    expect(merged.promptAttachmentTransferService).toBe(
      remoteServices.promptAttachmentTransferService,
    );
    expect(merged.settingService).toBe(remoteServices.settingService);
    expect(merged.credentialService).toBe(remoteServices.credentialService);
    expect(merged.oauthService).toBe(remoteServices.oauthService);
    expect(merged.clientScenesService).toBe(remoteServices.clientScenesService);
    expect(merged.broadcastService).toBe(remoteServices.broadcastService);
  });

  it("does not fall back to local coordination when a remote workspace lacks the channel", () => {
    const baseServices = makeServices("base");
    const remoteServices = makeServices("remote");
    delete (remoteServices as { sessionCoordinationService?: unknown }).sessionCoordinationService;

    const merged = buildRemoteWorkspaceSessionServices(baseServices, remoteServices);

    // 旧远端缺通道时应让 UI 降级，不能静默使用本机 Host 的统筹数据。
    expect(merged.sessionCoordinationService).toBeUndefined();
  });

  // Bug 回归（2026-11-01 用户反馈 WSL 项目打开用量账本报「无法读取用量统计」）：
  // RemoteServiceAccess 的 ProxyChannel 是惰性的，远端 server 未注册 usage-ledger channel
  // 时代理仍"看似存在"，直接透传会让 useLedgerStats 的 undefined 降级失效，调用落远端
  // 变成 Unknown channel 超时。合并层必须剥掉该键，UI 才能走「无账本服务」降级说明。
  // 用 Object.hasOwn 断言键不存在（值断言挡不住 `x: undefined`），与 useLedgerStats 的
  // `if (!usageLedgerService)` 判据逐字对齐。
  it("strips usageLedgerService so server remote workspaces degrade to the ledger unavailable state", () => {
    const baseServices = makeServices("base");
    const remoteServices = makeServices("remote") as IServiceAccessor & {
      usageLedgerService?: unknown;
    };
    remoteServices.usageLedgerService = { service: "lazy-proxy-should-never-reach-ui" };

    const merged = buildServerRemoteWorkspaceSessionServices(
      baseServices,
      remoteServices as IServiceAccessor,
    );

    expect(Object.hasOwn(merged, "usageLedgerService")).toBe(false);
  });

  it("uses server authority for an identified Source connected through SSH", () => {
    const baseServices = makeServices("base");
    const remoteServices = makeServices("remote");

    const merged = buildRemoteWorkspaceSessionServicesForRegistration({
      baseServices,
      remoteServices,
      targetKind: "ssh",
      sourceServerId: "source-a",
    });

    expect(merged.modelSelectionService).toBe(remoteServices.modelSelectionService);
    expect(merged.providerSettingsService).toBe(remoteServices.providerSettingsService);
    expect(merged.settingService).toBe(remoteServices.settingService);
  });

  it("keeps legacy mixed authority for an unidentified SSH attachment", () => {
    const baseServices = makeServices("base");
    const remoteServices = makeServices("remote");

    const merged = buildRemoteWorkspaceSessionServicesForRegistration({
      baseServices,
      remoteServices,
      targetKind: "ssh",
    });

    expect(merged.settingService).toBe(baseServices.settingService);
    expect(merged.fileService).toBe(remoteServices.fileService);
    // Provider/Model 事实始终属于目标 Environment，legacy mixed attachment 也不回落本地。
    expect(merged.modelSelectionService).toBe(remoteServices.modelSelectionService);
  });

  // SG-01：引用级断言只能证明白名单字段存在，证明不了运行时链路。这里走真实 RPC
  // 闭环——远端按 IHooksService.channelName 注册 channel（与 host 进程注册名一致），
  // renderer 侧用与 RemoteServiceAccess 相同的 ProxyChannel.toService 接线，
  // 再经 buildRemoteWorkspaceSessionServices 合并后发起调用：
  // loadHooks / saveHooks / grantWorkspaceHookTrust 必须携带原始 workspacePath /
  // workspaceIdentity 到达远端实现，本机 base 侧零调用，返回值完成 RPC 往返。
  it("routes hook load/save/trust RPC through the remote channel with original workspace params", async () => {
    const remoteLoadHooks = vi.fn(async () => ({ hooks: [], hooksEnabled: false }));
    const remoteSaveHooks = vi.fn(async () => undefined);
    const remoteGrant = vi.fn(async () => ({ accepted: true }));
    const remoteHost = {
      loadHooks: remoteLoadHooks,
      saveHooks: remoteSaveHooks,
      grantWorkspaceHookTrust: remoteGrant,
    } satisfies IHooksService;
    const baseLoadHooks = vi.fn(async () => ({ hooks: [], hooksEnabled: false }));
    const baseSaveHooks = vi.fn(async () => undefined);
    const baseGrant = vi.fn(async () => ({ accepted: false }));

    const [serverProtocol, clientProtocol] = createQueuePair();
    const server = new ChannelServer(serverProtocol, "remote-host-test");
    server.registerChannel(IHooksService.channelName, ProxyChannel.fromService(remoteHost));
    const client = new ChannelClient(clientProtocol);
    const remoteHooksProxy = ProxyChannel.toService<IHooksService>(
      client.getChannel(IHooksService.channelName),
    );

    const baseServices: IServiceAccessor = {
      ...makeServices("base"),
      hooksService: {
        loadHooks: baseLoadHooks,
        saveHooks: baseSaveHooks,
        grantWorkspaceHookTrust: baseGrant,
      } satisfies IHooksService,
    };
    const remoteServices: IServiceAccessor = {
      ...makeServices("remote"),
      hooksService: remoteHooksProxy,
    };
    const merged = buildRemoteWorkspaceSessionServices(baseServices, remoteServices);

    const target = {
      workspacePath: "/data/xuzicang/MultiJoin",
      workspaceIdentity: "remote:ssh:222.29.156.145:22:xuzicang:/data/xuzicang/MultiJoin",
    };

    try {
      await expect(merged.hooksService.loadHooks(target)).resolves.toEqual({
        hooks: [],
        hooksEnabled: false,
      });
      await merged.hooksService.saveHooks({ ...target, hooks: [] });
      await expect(
        merged.hooksService.grantWorkspaceHookTrust?.({
          ...target,
          bundleDigest: "bundle-digest",
          hookDeclarationDigest: "hook-digest",
        }),
      ).resolves.toEqual({ accepted: true });

      expect(remoteLoadHooks).toHaveBeenCalledWith(target);
      expect(remoteSaveHooks).toHaveBeenCalledWith({ ...target, hooks: [] });
      expect(remoteGrant).toHaveBeenCalledWith({
        ...target,
        bundleDigest: "bundle-digest",
        hookDeclarationDigest: "hook-digest",
      });
      expect(baseLoadHooks).not.toHaveBeenCalled();
      expect(baseSaveHooks).not.toHaveBeenCalled();
      expect(baseGrant).not.toHaveBeenCalled();
    } finally {
      client.dispose();
      server.dispose();
    }
  });
});
