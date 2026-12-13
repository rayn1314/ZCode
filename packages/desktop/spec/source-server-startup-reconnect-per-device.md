# Source Server 启动重连逐设备手动开关

## 背景与问题

启动重连过去由全局开关 `remoteStartupAutoReconnectEnabled` 控制：开启时对所有已保存连接执行静默重连。
UI 描述仍写「最近 7 天内在连线过的设备」，但候选枚举早已移除 7 天过滤（见
`sourceServerDirectory.listStartupReconnectCandidates`），实际是「所有已保存设备全连」。用户无法按设备
决定是否参与启动重连，只能全开或全关。

## 设计决策

- **逐设备手动选择是唯一真相**：新增 `remoteStartupAutoReconnectBySourceServerId`，键为设备身份，值为
  显式的参与意愿。`false` = 启动时跳过该设备；缺失或 `true` = 沿用既有行为参与。不存在按时间、在线
  状态或打开历史的自动推导。
- **所有者**：设置字段归 `AppSettings`（`ISettingService`），与 `remoteConversationWorkspaceBySourceServerId`
  同一存储与合并语义；宿主启动批次是唯一消费方，UI 设备菜单是唯一写入方。
- **旧全局字段**：`remoteStartupAutoReconnectEnabled` 继续保留在协议与校验中（旧设置文件不能被读坏），
  但不再参与任何行为判定；UI 不再提供该开关。

## 行为

- 启动时 `runStartupReconnectBatch` 先读取设置，只排除在逐设备映射中显式为 `false` 的候选；空映射
  保持既有行为，不引入额外门禁。
- UI 在每台设备的「更多」菜单渲染 Checkbox 项「启动时自动重连此设备」，勾选状态直接来自映射；切换后
  立即本地乐观更新，写入失败回滚，操作期间该项禁用。
- 用户显式重连、断线恢复、更新后的重连均不读取该字段；本开关只约束「应用启动时的静默批次」。

## 所有权与不变式

- 同一设备的开关状态只有一个写入路径：`onUpdateSettings` 合并映射后写回；不做多处副本。
- 设备身份键与现有按设备设置一致，使用 `sourceServerId`；URL Server host 沿用其 `host.id`，二者共用
  同一映射但互不覆盖。
- 逐设备映射为空时行为与改动前一致；这是迁移期的兼容默认值，不是新的自动推导规则。

## 失败语义

- 设置写入失败：UI 回滚勾选状态并保留错误提示；启动行为仍按上次成功持久化的映射执行。
- 设置字段缺失或损坏：按 zod schema 归一为缺失，视为没有设备被手动关闭，不抛错、不补迁。

## 迁移边界

- 旧设置里的 `remoteStartupAutoReconnectEnabled` 不再生效；用户在新位置为不想参与的设备逐个关掉。
- 不改 `SourceServerConnectionManager` 的有界补试窗口；被开关排除的设备不进入补试（与整批跳过同语义）。
- 不写数据库迁移；字段随现有 `settings.json` 读写链路自然持久化。
