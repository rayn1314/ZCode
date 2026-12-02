# 远端用量账本：按设备查看实施方案

- 状态：已实施（P0–P2 于 2026-12-01 落地，见第 11 节；真实远端桌面 E2E 未跑）
- 日期：2026-12-01
- 主责包：`packages/ui`（设备选择与页面状态）、`packages/desktop`（Source attachment 接线）、`packages/services`（账本契约与只读边界）
- 关联文档：[用量账本规格](../../packages/services/spec/usage-ledger.md)、[远端 workspace 能力台账](remote-workspace-capability-ledger.md) RWS-016、[ADR 0005](../adr/0005-remote-workspace-execution-ownership.md)

## 1. 结论与范围

读数据库、聚合、计价、本机/WSL 多根合并都不需要重写。当前源码中远端 Server 已经注册并暴露 `IUsageLedgerService`，桌面 renderer 也已经能为指定 `sourceServerId` 建立 source-settings attachment。缺的是把这台设备的账本服务接入用量账本页面。

本期推荐实现为：

> **用量账本增加“本机 / 远端设备”选择。选中哪台设备，就完整读取哪台设备自己的账本；不做跨设备合并。**

这样能以最小改动满足“远程设备列表里的机器也能探测和查看”，同时避免把不同价格表、不同时区和已截断明细拼成一份看似正确、实际失真的总账。

### 1.1 本期包含

- 账本页增加设备选择器，本机固定可选，在线远端设备可选中，离线设备置灰。
- 选中远端设备后，复用该设备的 `listLedgerSources()` 和 `getLedgerSnapshot()`。
- 保留现有“探测来源 → 勾选 → 读取选中来源”两步流程。
- 每台设备独立记忆来源选择，切换设备不串用 `sourceKeys`。
- 远端账本只读；远端价格编辑、价格同步和自动刷新本期不做。
- 修正远端 Linux 主数据源被标成 Windows 的问题。
- 修正“远端 Server 没有账本通道”的过时注释与 spec。

### 1.2 本期明确不做

- 不做多台设备合成一份总账，不跨设备合并 KPI、费用、会话、最近调用或速度序列。
- 不做远端价格编辑、别名修改和价格基准同步。
- 不做远端后台探测或定时自动刷新。
- 不做离线设备的账本缓存。
- 不新建 RPC 协议、Host、Agent、workspace tab 或数据库复制链路。
- 不把账本加入手机/Web 的可写通道。

## 2. 已确认的现状

| 事实                                                           | 证据                                                                                                                            |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 远端 Server 复用 `createLocalServices`，账本服务是无条件注册的 | `packages/services/src/node.ts:3355`、`:3967`；`packages/server/src/stdioServices.ts:51`                                        |
| 远端 channel 默认全量暴露，没有 usage-ledger allowlist         | `packages/services/src/collection.ts:37-57`；`packages/server/src/stdio.ts:80-85`；`packages/server/src/http.ts:78-94`          |
| 客户端会为远端构造惰性账本代理，代理存在不代表远端真实支持     | `packages/client/src/remoteServiceAccess.ts:315-317`                                                                            |
| 桌面 workspace accessor 目前刻意剥掉远端账本代理               | `packages/desktop/src/renderer/src/remoteWorkspaceSessionServices.ts:95-108`                                                    |
| UI 已有按设备枚举和申请 source-settings attachment 的成熟通道  | `packages/ui/src/hooks/useGlobalExecutionSettingsFanout.ts:57-151`；`packages/ui/src/store/sourceSettingsServiceStore.ts:21-84` |
| source-settings attachment 有白名单，目前不含账本              | `packages/desktop/src/host/sourceSettingsServiceCollection.ts:42-130`                                                           |
| 本机账本读取与合并实现已经完整存在                             | `packages/services/src/usage-ledger/ledgerReader.ts:153-223`、`:291-429`；`ledgerMerge.ts:116-447`                              |
| 非 WSL 主源目前被硬编码为 `kind: "windows"`                    | `packages/services/src/usage-ledger/ledgerReader.ts:153-170`                                                                    |

历史 spec 中“远端 workspace 不注册账本 channel”的判断与当前代码不一致。实施前先修正文档，不能继续把过时注释当作设计依据。

## 3. 目标架构

```mermaid
flowchart LR
    Panel[LedgerPanel] --> Target[当前账本目标]
    Target -->|本机| Base[useBaseWorkspaceServices]
    Target -->|远端 sourceServerId| Attachment[source-settings attachment]
    Attachment --> Guard[只读 UsageLedger facade]
    Base --> LocalReader[LedgerReader]
    Guard --> RemoteReader[远端 LedgerReader]
    LocalReader --> LocalDb[(本机 Windows / WSL SQLite)]
    RemoteReader --> RemoteDb[(远端 SQLite)]
```

### 3.1 所有权

- **设备目录与在线状态**：仍由 `sourceServerManagementService` 和 `useRemoteDevicePresentationInputs()` 负责。
- **attachment 生命周期**：仍由 `sourceSettingsServiceStore` 与 Host attachment registry 负责。
- **账本数据**：仍由选中设备的 `LedgerReader` 负责，UI 不做数据库读取、聚合或跨设备合并。
- **页面目标状态**：由 `LedgerPanel` 持有，只表达“当前查看哪台设备”。
- **来源选择偏好**：按设备隔离保存，设备内仍沿用现有 `sourceKeys` 语义。

### 3.2 设备目标模型

在 UI 内引入纯类型，不进入 RPC 协议：

```ts
type LedgerTarget =
  | { kind: "local"; key: "local"; label: string }
  | {
      kind: "remote";
      key: `remote:${string}`;
      sourceServerId: string;
      label: string;
    };
```

- `key` 只用于 UI 状态和偏好命名，不下发给远端。
- 远端服务的 `sourceKeys` 始终使用该设备自己返回的 key，不做前缀、不跨设备复用。
- 本机目标继续使用 `useBaseWorkspaceServices()`。
- 远端目标使用 `getSourceSettingsServices(sourceServerId)` 取得的 accessor。

## 4. 服务端与 Host 改动

### 4.1 source-settings attachment 放行只读账本

修改 `packages/desktop/src/host/sourceSettingsServiceCollection.ts`：

1. 引入 `IUsageLedgerService` 和只读 facade。
2. 从输入服务集合中**可选读取**账本服务：
   - `ServiceCollection` 输入使用 `getOptional(IUsageLedgerService)`；
   - `IServiceAccessor` 输入使用 `usageLedgerService`。
3. 只有服务真实存在时才注册；旧 Server 或旧 attachment 不含该服务时，不抛错。
4. 注册的是只读 facade，不是完整可写服务。

不要把 `usageLedgerService` 加入 `REMOTE_WORKSPACE_RPC_CHANNELS` 的必选集合。惰性代理无法证明旧 Server 真的注册了 channel，把它变成必选合同会制造新的版本误判。

### 4.2 新增只读 facade

新增 `packages/services/src/usage-ledger/readOnlyUsageLedgerService.ts`，并从 `packages/services/src/index.ts` 公开导出。

允许：

- `listLedgerSources`
- `getLedgerSnapshot`
- `listLedgerPrices`

拒绝：

- `setLedgerPrice`
- `deleteLedgerPrice`
- `setLedgerPriceAlias`
- `syncLedgerPrices`

拒绝时返回明确错误：`远端用量账本暂只读`。错误文案不得包含凭据、完整路径或远端响应正文。

### 4.3 Server HTTP 层保持只读

`packages/server/src/http.ts` 与 `packages/zcode-server-cli/src/server-core/http.ts` 都暴露服务 channel。对 `clientMode !== "desktop-continuous"` 的连接，把 `IUsageLedgerService` 覆盖为只读 facade。

这是安全边界，不能只靠 UI 隐藏按钮。Web/手机即使知道 channel 名，也不能修改远端价格文件。

### 4.4 修正非 Windows 原生来源类型

`ledgerReader.ts` 当前把所有非 WSL 主源标成 `windows`。实施时：

- `LedgerSourceKind` 增加 `unix`，取值变为 `windows | wsl | unix`。
- `detectRoots()` 按 `process.platform` 派生原生来源类型。
- `sourceKeyLabel()` 为 `unix` 生成稳定 key 和 label，例如 `unix@<identity>`、`Linux · 自建 <identity>`。
- 现有 Windows key 保持不变；WSL key 保持不变。
- 同步更新 schema、单测和 WSL/本机对照测试。

## 5. UI 实施规格

### 5.1 布局

在 `LedgerPanel` 顶部、现有来源探测卡片和工具栏之前增加设备选择区：

```text
[ 设备：本机 ▾ ]  [ 只读 · 手动刷新 ]   ← 仅远端显示右侧徽章
```

- 使用现有下拉菜单组件，不新造控件。
- 本机选项固定显示为“本机”。
- 远端选项显示设备名，副文本显示连接状态或传输方式。
- 离线远端选项保留但禁用，避免设备看起来消失。
- 设备列表加载时，本机立即可用；远端选项区显示轻量 loading，不阻塞本机账本。

### 5.2 设备选项状态

| 状态                 | 展示                  | 交互                          |
| -------------------- | --------------------- | ----------------------------- |
| 本机                 | “本机”                | 始终可选                      |
| 远端在线             | 设备名 + “已连接”     | 可选；首次进入触发 attachment |
| 远端离线             | 设备名 + “未连接”     | 禁用                          |
| 远端 attachment 失败 | 设备名 + “连接失败”   | 可选中，页面展示错误与重试    |
| 远端版本过旧/无账本  | 设备名 + “账本不可用” | 可选中，页面展示降级说明      |

### 5.3 切换设备

1. 切换时立即使旧请求的 `versionRef` 失效。
2. 清空旧设备的 `snapshot`、`discovery.sources` 和错误，避免短暂显示上一台设备的数据。
3. 加载目标设备自己的来源偏好。
4. 若该设备已确认来源，直接读取；否则显示现有“探测来源”卡片。
5. 远端设备先 `ensureSourceSettingsServices()`，订阅注册事件，不能用 microtask 轮询。
6. 每次应用结果前复核 `getSourceSettingsServices(sourceServerId) === services`，防换代串数据。

### 5.4 来源探测与读取

保留现有两步流程，但服务实例随目标设备变化：

```text
选择设备
  → 远端首次使用先建立 source-settings attachment
  → 用户点“探测来源”
  → 目标设备 listLedgerSources()
  → 用户勾选
  → 目标设备 getLedgerSnapshot({ sourceKeys })
```

- 探测阶段不读 SQLite。
- 未选来源不聚合。
- 远端设备没有已确认偏好时，不自动扫库。
- 本机主源读取失败继续保持现有致命错误语义；远端失败只影响当前设备页。

### 5.5 自动刷新与价格能力

- 本机：沿用现有刷新间隔设置。
- 远端：关闭自动刷新，只保留手动“刷新”按钮，并显示“远端来源不自动刷新”。
- 远端：隐藏价格管理、价格同步和未定价模型编辑入口。
- 本机：价格管理行为不变。
- 不在聚合页把远端未定价模型交给本机价格对话框。

### 5.6 空态、加载态与失败态

- **空态**：设备列表没有在线远端时，只显示本机，不展示空白远端分区。
- **加载态**：连接远端时显示“正在连接设备账本…”；探测时沿用现有 loading 卡片。
- **离线态**：选项禁用；若上次选中的远端离线，自动回落本机，不展示旧快照。
- **失败态**：页面内展示“无法读取该设备的用量账本”和“重试”按钮；本机入口保持可用。
- **版本过旧**：展示“该设备当前版本不支持用量账本”，不反复自动重试。
- **动效**：复用现有下拉、loading 和页面切换动效，不新增跨页动画。

### 5.7 偏好迁移

现有 `zcode.ledger.prefs.v1` 保留全局筛选和本机来源偏好。新增 `zcode.ledger.device-prefs.v1`：

```ts
interface LedgerDevicePrefs {
  lastTargetKey: string;
  byTarget: Record<
    string,
    {
      sourceKeys: string[] | null;
      sourcesConfirmed: boolean;
    }
  >;
}
```

- 首次加载时，把旧 `sourceKeys` / `sourcesConfirmed` 迁移到 `local`。
- `lastTargetKey` 只在目标在线且可用时恢复；否则回落 `local`。
- 损坏数据按空偏好处理，不阻塞本机。
- 不把本机 `sourceKeys` 发给远端。

### 5.8 国际化

同步更新 `zh-CN`、`en-US`、`ja-JP`、`ko-KR`、`ru-RU`。至少包含：

- 设备选择器标题与本机标签。
- 已连接、未连接、连接失败、账本不可用。
- 正在连接设备账本。
- 远端只读、远端不自动刷新。
- 无法读取该设备的用量账本。
- 该设备当前版本不支持用量账本。

## 6. 分阶段实施

### P0：修正规格与测试基线

- 更新 `packages/services/spec/usage-ledger.md` 和 `CONTRACT.md`，删除“远端没有 channel”的错误描述。
- 明确本期是“按设备查看”，不是“跨设备总账”。
- 为现有本机账本补一条基线测试，确保后续改动不改变本机行为。

### P1：Host 只读接线

- 实现只读 facade。
- source-settings attachment 可选注册账本。
- 两个 Server HTTP 入口对非 desktop-continuous 客户端使用只读 facade。
- 修正 `unix` 来源类型。
- 更新 Host 与 services 单测。

### P2：UI 设备目标

- 新增设备目标 hook，复用现有设备枚举和 attachment store。
- 重构 `useLedgerSources` / `useLedgerStats`，使其显式依赖目标设备服务。
- `LedgerPanel` 增加设备选择器、只读徽章和远端手动刷新。
- 实现按设备偏好迁移与切换隔离。

### P3：回归与验收

- 补 UI 单测和桌面 E2E。
- 执行本机账本回归、远端在线/离线/换代/版本过旧场景。
- 验证 Web/手机写方法被拒绝。
- 更新本实施文档的实施结果与偏差。

## 7. 验收场景

1. **本机不变**：不选远端时，来源探测、读取、价格管理和自动刷新与当前版本一致。
2. **远端可见**：在线远端设备出现在设备选择器中，名称与远程设备列表一致。
3. **远端可读**：选中远端后能探测其数据根并读取快照；结果与直接在该远端运行账本一致。
4. **来源不串台**：本机勾选的 `sourceKeys` 不会发给远端；远端勾选也不会污染本机偏好。
5. **切换无旧数据**：从本机切远端或反向切换时，不短暂显示上一台设备的快照。
6. **离线隔离**：远端离线后选项置灰，本机账本仍可用。
7. **换代安全**：远端重连换代后，旧请求结果不能写进新页面。
8. **只读边界**：远端价格按钮不出现；直接调用远端写方法返回只读错误。
9. **Web 安全**：非 desktop-continuous 客户端调用远端账本写方法被拒绝。
10. **平台标签**：Linux 远端主源显示为 `unix`/Linux，不再显示 Windows。
11. **无额外扫描**：远端不自动探测、不自动刷新；只有用户手动操作时才访问远端账本。
12. **无额外资源**：查看远端账本不创建 workspace tab、Agent、新 Host 或数据库副本。

## 8. 测试矩阵

| 层级          | 位置                                                                        | 覆盖点                                                  |
| ------------- | --------------------------------------------------------------------------- | ------------------------------------------------------- |
| Host 单测     | `packages/desktop/test/hostRemoteWorkspaceServices.test.ts`                 | attachment 暴露只读账本；写方法拒绝；旧服务缺失时不抛错 |
| Server 单测   | `packages/server/test/` 与 `packages/zcode-server-cli/test/` 对应 HTTP 测试 | 非 desktop-continuous 只读；desktop-continuous 不受影响 |
| Services 单测 | `packages/services/test/usageLedgerSources.test.ts`                         | `unix` 来源 key/label；Windows/WSL 回归                 |
| UI 单测       | 新增 `packages/ui/test/ledgerDeviceTargets.test.ts`                         | 设备枚举、离线、attachment 换代、目标切换隔离           |
| UI 偏好测试   | 新增 `packages/ui/test/ledgerDevicePrefs.test.ts`                           | 旧偏好迁移、损坏回退、按设备隔离                        |
| 桌面 E2E      | `packages/desktop/test/e2e/usage-stats/`                                    | 本机/远端切换、探测、读取、离线、只读                   |

## 9. 失败语义与回滚

- 远端 attachment 或账本调用失败，只标记当前远端目标不可用，不清空本机服务。
- 旧 Server 没有真实 channel 时，调用超时后展示版本/连接降级，不无限重试。
- 本机主源失败保持原有错误语义，不能被远端隔离逻辑吞掉。
- 不新增数据库迁移，回滚只需撤回 UI 入口和 attachment 注册；本机账本数据不受影响。

## 10. 后续“跨设备总账”的前置条件

只有确实需要一份合并总账时，才重新评估以下工作：

1. 统一各设备的时区与日期窗口。
2. 统一币种和价格基准，或明确费用按设备展示。
3. 为会话、最近调用和速度序列提供未截断 payload，或按 `device + root` 命名。
4. 重新定义合并后的来源标签、未定价口径和价格元信息。

在这些条件满足前，不直接把远端快照再次交给 `mergeLedgerPayloads`，避免费用、Top-N 明细和来源标签静默失真。

## 11. 实施结果（2026-12-01）

本期 P0–P2 已落地，自动化验证已执行，真实远端桌面 E2E 尚未跑。

| 阶段           | 提交       | 内容                                                                                                                        |
| -------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------- |
| P0/P1 服务层   | `339501df` | `unix` 来源类型；原生根按平台派生；只读 facade；修正 spec/契约中“远端不注册 channel”的过时描述；来源与只读单测              |
| P2 UI          | `166d968e` | 设备选择器；按设备来源偏好与旧偏好迁移；hooks 显式接收目标服务；切换设备按 key 重挂载；远端只读/手动刷新；价格写入口隐藏    |
| P1 Host/Server | `4fc0bd81` | source-settings attachment 可选注册只读 facade；两个 Server HTTP 入口对非 desktop-continuous 客户端收敛为只读；修正过时注释 |

实施偏差与取舍：

- **语言覆盖**：账本文案现状只有 `zh-CN` / `en-US`，`ja-JP` / `ko-KR` / `ru-RU` 一直走英文回退。本次沿用该惯例，没有给三种语言补未翻译的英文副本。
- **只读判定位置**：`shouldExposeUsageLedgerReadOnly(clientMode)` 放在 `@zcode/services` 的 facade 模块，供两个 HTTP 入口共用，避免安全规则各写一份后漂移。
- **旧 Server 检测**：在线连接的 `usageLedgerService` 是惰性代理，字段一定存在。attachment 无法在注册时判断远端是否真的注册了 channel，因此旧 Server 的降级发生在首次调用（Unknown channel / 超时），UI 展示“该设备当前版本不支持用量账本”，不无限重试。
- **测试清理**：`packages/desktop/test/hostRemoteWorkspaceServices.test.ts` 原本有 6 条陈旧失败（model-selection 脱敏后断言未更新、凭据 fixture 是空壳）。本次一并修正，文件 22 条全绿。
- **设备排序**：远端按设备名稳定排序。改成“最近使用优先”需要设备状态输入补 `lastUsedAt`，本期未做。
- **未做**：真实远端在线/离线/换代/版本过旧的桌面 E2E；两端价格口径统一的跨设备总账。前者建议在下一轮桌面打包后补，后者仍受 §10 前置条件约束。
