# 远端项目「连接」入口收敛（项目层 = 设备层 + 工作区层）

- 主责包：`packages/ui`
- 跨包影响：`packages/desktop`（Host 侧 `connectHost` 端口与 main 直连通道的职责差异）、`packages/services`（`remote-projects` 的成员连接契约）。
- 相关契约：`packages/ui/src/project-sidebar/CONTRACT.md`（「组件仅读取 Source/attachment 状态并发送原重连命令，不能按路径推断身份」）、`packages/ui/spec/remote-workspace-identity-authority.md`。

## 背景与问题

同一个"把远端项目连上"的动作有三个入口，终态互不相同：

| 入口                     | 实现                                 | 设备通道                                  | 终态                |
| ------------------------ | ------------------------------------ | ----------------------------------------- | ------------------- |
| 设置页设备卡「连接」     | `connectProfile(profileId)`          | `SourceServerConnectionManager.connect()` | 设备在线            |
| 主工作区上方「重新连接」 | `onReconnect(workspaceKey)`          | 完整重连                                  | 设备在线 + 会话恢复 |
| 项目行右键「连接」       | 现拼 workspaceKey 后调同一个重连入口 | 同上                                      | 同上（名义上）      |

设备层存在两条并列通道：

1. `SourceServerConnectionManager.connect()`（经 `connectProfile` / `connectHost` 端口）：承担凭据、安装、升级、身份变更与重连预算，是设置页使用的那条。
2. renderer `connectRemote` → main `createRemoteWorkspaceSession` → window host 直连：只负责一次拨号，不承担上述等待点。

「重新连接」在设备在线时只重建工作区会话，落在通道 2 也能成功；一旦设备离线，它需要自己重建整条设备连接却仍走通道 2，凭据/安装/升级/身份变更这些等待点会被当成普通失败。设置页始终走通道 1，因此看起来"没问题"。

此外，项目行「连接」只在设备离线时出现：设备在线但项目会话未就绪时，该项目行没有任何连接入口，用户只能绕到顶部提示。

## 设计决策

1. **项目层连接 = 设备层 + 工作区层，顺序固定。** 项目行发起连接时先确保设备在线（通道 1），再调用既有完整重连（通道 2 只用于工作区段）。
2. **设备段放在项目行入口，不放重连 owner 内部。** 顶部提示只承担工作区恢复，"有会话就恢复"的语义不变；`reconnectRemoteWorkspaceByKey` 不得自行拨号（既有回归测试守住这一点）。
3. **资产复用，不新增第三条实现。** 设备段用 `remoteProjectService.connectHost(hostId)`（装配端口已对接通道 1 的 retain 路径）；工作区段用 `onReconnectRemoteWorkspace(workspaceKey)`。
4. **入口出现条件与语义对齐。** 设备离线或项目未就绪都显示「连接」，不再只在设备离线时出现。
5. **设备在线判定复用目录投影**（`readDirectory().hosts[].connectionStatus`），不新增连接状态缓存。

## 行为

- 设备离线：先 `connectHost`，成功后按原逻辑重建 workspace 会话并回填 tab。
- 设备在线或正在连接：跳过设备段，只恢复工作区会话；不重复拨号，不打断已有 attachment。
- 设备连接需要交互（凭据缺失、需安装、需升级、身份变更待确认）：错误按既有向导出口处理。
- 设备段失败：错误冒泡给调用方（侧栏 toast、顶部提示 toast），不再静默。
- 项目未在本窗口打开过：仍走 `requestRetainedRemoteProjectConnection`，只连接成员，语义不变。

## 所有权与不变式

- **设备连接状态只归 `SourceServerConnectionManager`。** UI 只读取投影，不缓存、不推断。
- **hostId 从会话身份解析**（`remoteHostIdFromWorkspaceIdentity`），侧栏只传项目根路径，不自行拼接 authority。
- 设备段必须幂等：在线/连接中直接返回。
- 工作区段必须仍由 Root 的完整重连 owner 执行，不得在侧栏内联第二套恢复逻辑。

## 失败语义

| 场景                      | 出口                                     |
| ------------------------- | ---------------------------------------- |
| 设备在线、会话恢复成功    | 与改动前一致                             |
| 设备离线、设备段成功      | 继续恢复会话；整体成功                   |
| 设备段需要交互            | 既有向导出口                             |
| 设备段普通失败            | 冒泡：侧栏 toast，顶部提示 toast         |
| 目录读取失败              | 记录 warn 后跳过设备段，仍尝试工作区恢复 |
| 身份无法解析（无 hostId） | 跳过设备段，按原逻辑继续                 |

## 迁移边界

- 不改渲染层会话身份格式，不改 `remote_project_entries` 与 `settings` 投影。
- 不删除 main 直连通道：新建连接与向导内的显式连接仍使用它。
- 设备离线时不再用通道 2 直接拨号，但错误码与出口保持兼容。
