# 设置项的作用域归属与全局执行偏好下发

- 主责包：`packages/ui`
- 跨包影响：`packages/shared`（键集合与归一函数）、`packages/services`（Host 内热更新订阅）
- 相关：`packages/ui/src/settings-scope/CONTRACT.md`、`packages/ui/spec/settings-scope-target.md`、`docs/remote/data-sync.md`

## 1. 背景与问题

设置页同时承载三类归属完全不同的设置，过去一律按「当前打开的 tab」隐式决定读写目标，导致两
类错误：该全局的配置只落在某一台机器上；该按设备区分的配置被写到别的机器。

2026-11-09 的提交 `0d1af6fd` 把「上下文压缩」分区从跟随 tab 改成钉死本机（
`ContextCompactionSection` 显式注入 `localHostServices`），理由是「压缩偏好是这台机器的运行策略」。
这个改动消灭了「云机 tab 读到云机快照」的问题，但制造了新的断链：

- 云机 tab 下改压缩设置，写的是本机 `setting.json`，只同步给本机 Host 拉起的 agent。
- 云机会话创建时读**云机自己**的 `setting.json`（standalone server 的
  `session/requestRuntimePreferences` 由云机 Host 以 local authority 应答），而云机那份设置没有
  任何 UI 写入路径。
- 结果：云机永远只能跑默认压缩策略。实测：本机 `postTurnEnabled=true`、提前量 10000；火山
  ECS 云机全为默认值；云机日志当天仍有 9 次自动压缩，说明内核正常，缺的只是**配置的复制**。

同一根因还覆盖以下字段（都经 `sessionRuntimePreferences` 进入执行环境，但只同步本机 agent）：
`toolSearchMode`、`nativeSearchEnhancementsEnabled`、`askUserQuestionAutoResolutionEnabled`、
`permissionRequestAutoDenyEnabled`、`modelIoFullRetentionEnabled`、`pluginAutoRecommendationEnabled`。

结论：压缩这类设置**不该按设备区分**，它描述的是「我这个人的使用习惯与成本偏好」。需要的是
「一份权威值自动覆盖所有执行环境」，而不是给每个分区加设备选择器。

## 2. 三类归属模型（长期判据）

设置项的归属由它**描述谁**决定，不由它出现在哪个页面决定。

| 类别          | 判据                                                         | 归属                                                         | 现有成员                                                                                                                       |
| ------------- | ------------------------------------------------------------ | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| 全局执行策略  | 描述「我这个人的使用习惯与成本偏好」，换一台机器执行也应一样 | **本机一份权威**，自动下发所有在线执行环境；不提供设备选择器 | 上下文压缩 7 项；工具搜索模式；原生搜索增强；问答自动选择；授权超时自动拒绝；model IO 全量保留；插件自动推荐；光说不做自动继续 |
| 设备/项目内容 | 描述「某台机器或某个仓库里存了什么」：文件、目录、服务清单   | 显式选择设备或项目（`settings-scope`）                       | 记忆（内容与开关）、指令 `AGENTS.md`、技能、MCP、插件、命令、子智能体、钩子                                                    |
| 本机界面偏好  | 只影响这台电脑的渲染与输入方式                               | 本机，不参与任何同步                                         | 主题、语言、字体、快捷键、消息流展示、交互行为、文件树行为                                                                     |

特例：**模型 Provider 配置**是「本机编辑权威 + Provisioning 单向同步到远端执行镜像」的既定设计
（`docs/remote/provider-provisioning.md`），不纳入本 spec，也不用 `settings-scope`。

### 判定三问（新增设置项时按顺序问）

1. 它改变 agent 的行为、成本或工具面？→ 全局执行策略。
2. 它指向磁盘上的文件、目录，或某台设备上的服务清单？→ 设备/项目内容。
3. 它只改变界面显示或输入方式？→ 本机界面偏好。

只有第 2 类进入 `settings-scope` 的设备/项目选择器；第 1 类不得出现设备选择器（否则用户会以为
可以按机器配置，造成同一策略多处漂移），第 3 类不得出现任何同步路径。

## 3. 本轮设计：全局执行偏好「一份 → 所有环境」

### 3.1 数据流与所有者

```text
┌─ 本机 renderer ────────────────────────────────────────────────┐
│ 设置页（上下文压缩 / Agent 行为执行侧）                          │
│   └─ 写本机 setting.json（唯一权威）                            │
│        ├─ platform.syncAppSettings：跨窗口刷新                  │
│        └─ fanout（useGlobalExecutionSettingsFanout）            │
│             对每台在线设备：读远端 setting.json → 比对 14 键     │
│             有差异才写（source-settings attachment 的 setting）  │
└────────────────────────────────────────────────────────────────┘
                              │ 写入远端 setting.json
                              ▼
┌─ 任一 Host（本机 / 云机 / WSL）─────────────────────────────────┐
│ settingService.onDidUpdate（ObservableSettingService）          │
│   └─ 命中 14 键                                                 │
│        └─ syncAppRuntimePreferences（本 Host 自己的 agents）     │
│             ├─ 交互类 4 项：热更新活跃会话                       │
│             └─ toolSearch / nativeSearch：下次创建会话生效（2 项） │
└────────────────────────────────────────────────────────────────┘
```

关键点：**远端不需要主动「拉」配置，也不依赖桌面常驻**。配置被持久化进远端 `setting.json` 后，
远端 Host 自己订阅自己的设置变更并热更新自己的 agent；手机远控、离线重连、无人值守运行都能
拿到同一份策略。

### 3.2 权威与副本

- 唯一权威是本机 `setting.json` 里这 14 个字段。
- 远端 `setting.json` 的同名字段是**副本**，不提供编辑入口，不作为第二个权威。
- 副本落后时以本机为准；对齐只发生在三个时机（见 D3）。

## 4. 设计决策

- **D1 键集合单一来源。** 在 `packages/shared/src/app-runtime-preferences.ts` 定义
  `GLOBAL_EXECUTION_SETTING_KEYS`（14 键）与 `resolveGlobalExecutionSettingsPatch(settings)`：
  输入本机 `AppSettings`，输出这 14 键的**完整显式值**。注意这是 setting→setting 的原样复制
  （10 个布尔/枚举字段原值透传，`compactionBufferTokens` 原值或 `null`，
  `compactionMicrocompactKeepRecentToolResults` / `compactionPostTurnThresholdOffsetTokens` 原值，
  `intentContinuation` 整份对象），
  **不经过 `resolveCompactionPreferencesFromSettings` 的协议层归一**——那是 setting→协议偏好用的，
  会把「自动」改写成默认值 13000，破坏 `null` 的语义。UI、Host 订阅、测试都读这一处，避免逐页漏字段。
- **D2 压缩分区不提供设备选择器。** `ContextCompactionSection` 维持「读写本机」，只增加一句「对
  所有设备生效」的说明；Agent 行为分区里执行侧 6 项同理。不要给它们接 `settings-scope`。
- **D3 下发时机（三个）。** ①本机设置提交成功后；②某台设备 attachment 就绪（上线/重连）；③
  应用启动、所有在线设备 attachment 就绪后。②③ 用「读远端 → 比对 → 只写差异」保证幂等与补推。
- **D4 比对后写。** 只写与远端不同的键，避免每次上线都触发远端写盘与 `onDidUpdate` 风暴。
  多窗口重复执行同一次 fanout 无害。
- **D5 热更新下沉到 Host（补充非 UI 写入路径，不替换写入直调）。** 每个 Host 订阅自己的
  `settingService.onDidUpdate` 并调用已有的 `syncAppRuntimePreferences`；`useSettingService.update`
  里对 `zcodeAgentService` 的直调**保留**——它让写入窗口立即生效，不等订阅的异步读盘
  （见第 8 节与实施清单第 5 条）。这样任何写入路径（UI、fanout、手动编辑、程序化同步）都会生效，
  不再依赖「UI 是唯一的翻译层」。`botsService.syncAppRuntimePreferences` 保留：它面向 bot 绑定
  的远端项目连接，与 Host 的 agent 同步目标不同；bot 取 task service 时的既有同步不受影响。
- **D6 跨窗口广播必须继续触发本窗口 Host 的同步。** `onDidUpdate` 是**进程内** observable，只有
  真正执行 `update()` 的那个 Host 会触发；多窗口时每个窗口有独立 Host 与自己的 agent 集合，B 窗口
  不写盘，它的 Host 不会收到事件。所以广播接收端仍要调 `syncAppRuntimePreferences`，把偏好同步给
  **本窗口**的 Host（A 窗口的 Host 由 D5 的订阅覆盖，B 窗口靠广播）。删除这条会让非写入窗口的
  agent 一直用旧偏好，直到下次建会话。
- **D7 手机远控隐藏类别一分区。** 手机不是执行环境，其 base services 可能归属远端 Source，允许编辑
  会把「副本」变成第二个权威。上下文压缩与 Agent 行为的执行侧在 Web 远控下整体隐藏或显示只读
  说明；具体形态按设置页既有 `isWebRemoteControl` 分支收口。
- **D8 失败不阻塞。** 远端离线、attachment 未就绪、写入失败都不影响本机设置保存；只记日志，下次
  上线补推。不在设置页弹错（用户操作本身已成功）。

## 5. 行为

| 场景                   | 本机                             | 云机                                                                                                       |
| ---------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 本机改压缩/执行行为    | 立即写入，Host 热更新本机 agents | fanout 比对后写入云机 `setting.json`，云机 Host 热更新其活跃会话（toolSearch/nativeSearch 下次建会话生效） |
| 云机离线时本机改设置   | 同上                             | 无动作；上线（attachment 就绪）后补推差异                                                                  |
| 在云机 tab 打开设置页  | 分区显示本机值（唯一一份）       | —                                                                                                          |
| 云机本地手动改这些字段 | 不感知                           | 下次本机变更或云机重连时被覆盖为权威值                                                                     |
| 应用启动               | 写本机                           | 所有在线设备 attachment 就绪后各对齐一次                                                                   |
| 手机远控               | —                                | 类别一分区隐藏，零写入                                                                                     |

## 6. 所有权与不变式

- **唯一权威**：本机 `settingService` 的 14 个字段；副本只在设备侧持久化，不提供编辑入口。
- **键集合单一来源**：新增/删除全局执行偏好只改 `GLOBAL_EXECUTION_SETTING_KEYS`，UI 与 Host 自动
  跟随；漏改会让该字段退化为「只在本机生效」，因此键集合必须有测试。
- **写入顺序**：先本机成功，再后台下发；下发的成功与否不回滚本机值。
- **幂等**：同一份本机值对同一台设备重复下发，最终状态相同，不产生额外写入（D4）。
- **单一热更新所有者**：每个 Host 只由自己的 `settingService.onDidUpdate` 驱动；UI 不再直接对
  agent 调 `syncAppRuntimePreferences`。
- **压缩分区归属不变**：仍读写本机；不接 `settings-scope`。

## 7. 失败语义

| 失败                                 | 表现                                                                  |
| ------------------------------------ | --------------------------------------------------------------------- |
| 远端设备离线 / attachment 未就绪     | 跳过该设备，不重试风暴；设备上线时由 D3② 补推                         |
| 远端 `settingService.update` 失败    | 记 warn 日志，跳过该设备；本机设置不回滚；下次时机重试                |
| 远端 `setting.json` 损坏（解析失败） | 沿用 `settingService` 已有的隔离 + 重建逻辑；重建后下次对齐写入权威值 |
| 本机设置写入失败                     | 现有错误处理不变；不下发                                              |
| fanout 自身异常                      | 记日志吞掉，不得影响设置页保存路径                                    |

## 8. 迁移边界

- 不做数据迁移。现有云机 `setting.json` 的值在首次对齐时被本机覆盖，这正是「一份」的语义。
- 不纳入：模型 Provider 配置（Provisioning 单向同步，既有设计）、记忆开关（记忆内容是设备级，
  已接 `settings-scope`）、项目级配置。
- `useSettingService.update` 里对 `zcodeAgentService` 的直调保留：写入窗口靠它即时生效，不等
  D5 订阅的异步读盘；D5 负责覆盖非 UI 写入路径。两条路径最终状态相同，不冲突。
  `botsService` 那条与跨窗口广播接收端的同步也都保留（广播覆盖非写入窗口的 Host，见 D6）。

## 9. 实施清单

1. `packages/shared/src/app-runtime-preferences.ts`：新增 `GLOBAL_EXECUTION_SETTING_KEYS` 与
   `resolveGlobalExecutionSettingsPatch`。
2. `packages/services/src/node.ts`：在 `settingService` 构造后订阅 `onDidUpdate`，命中键集合时从
   `settingService.get()` 组装 `ZCodeAgentAppRuntimePreferences` 并调用 `zcodeAgentService
.syncAppRuntimePreferences`。本机与远端 Host 同源生效。
3. `packages/ui/src/hooks/useGlobalExecutionSettingsFanout.ts`（新）：订阅本机设置快照与设备在线
   状态，按 D3/D4 对每台设备比对并写入；读取远端设置用 `ensureSourceSettingsServices`。
4. `packages/ui/src/Root.tsx`：挂载 fanout。
5. `packages/ui/src/hooks/useSettingService.ts`：保持不变（写入窗口直调 + 广播接收端同步 + bots
   同步都保留，分别覆盖写入窗口、非写入窗口、bot 绑定项目三条目标）；D5/D6 的 Host 订阅与广播是
   对它的补充而不是替换。
6. `packages/ui/src/settings/ContextCompactionSection.tsx`：保持本机读写，补「对所有设备生效」说明。
7. `packages/ui/src/settingsPageHelpers.tsx`：执行侧 6 项加同组说明；界面显示类开关标注「仅本机」。
8. 测试：键集合完整性；`resolveGlobalExecutionSettingsPatch` 的归一（含 `bufferTokens: null`）；
   fanout 的比对/跳过/补推（用假 attachment）；Host 订阅的键过滤。

## 10. 验收

1. 本机开「轮末压缩 + 提前量 10000」，火山云机 `setting.json` 在数秒内出现同样字段；云机新建
   会话读到新策略。
2. 云机离线时本机改设置，云机重连后自动补齐，无需再次操作。
3. 云机上正在跑的会话收到热更新（交互类 4 项），无需重启；`toolSearchMode` / 原生搜索增强在下一个新会话生效。
4. 云机本地把某字段改回默认，本机再改一次任意执行偏好，云机被拉回一致。
5. 设置页在云机 tab 下显示的仍是同一份值，且不存在「按设备配置压缩」的入口。
6. 手机远控打开设置页看不到类别一分区。

## 11. 部署与验收边界

这份改动落在桌面 App 与 services 源码；**运行中的桌面 App 与云机上的打包版仍是旧代码**，不会自动获得下发能力。完整端到端验收（本机改设置 → 云机 setting.json 变化 → 云机活跃会话热更新）要求：①桌面端重新构建/加载新代码；②云机 Source 升级到含本改动的版本（旧版 settingService 无 onDidUpdate 订阅，副本写入只影响新建会话，不热更新存量会话）。这两步属于部署动作，不在本 spec 的实施范围内。

已验证部分（2026-11-24）：火山 ECS 的 `/root/.zcode-rayn/v2/setting.json` 存在且可写；缺省键（如 `compactionBufferTokens`）缺席时 fanout 的 diff 视其为差异并补齐。

## 12. 后续

- 若未来出现新的「全局执行偏好」字段（目前 `sessionRuntimePreferences` 已覆盖），只需加入
  `GLOBAL_EXECUTION_SETTING_KEYS`；若新增字段无法热更新，在 D5 的订阅里补一条按需同步。
- 记忆开关维持设备级：若产品决定「记忆开关也全局」，那是另一条迁移（记忆内容仍在设备上，开关与
  内容语义分离），不在本 spec 内。
