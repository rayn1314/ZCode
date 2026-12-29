# 圆桌工作台（A 阶段 UI）

侧栏「圆桌工作台」区、建桌/加入弹窗、圆桌工作区（统筹会话 + 详情右栏 + 成员预览/直接回复）与项目级待办同步都收敛在本模块。业务事实唯一来源是 Host 的 `sessionCoordinationService`；UI 只保存选中桌、预览/直接回复目标、多选草稿、侧栏折叠等本地状态，以及断线时保留的最近投影快照。

- `RoundtableProjectSync`（`useRoundtableProjectSync`）：挂载在壳层，按 4s（页面可见时）拉取能力、组列表与逐桌快照；能力缺失/关闭/后台不可用时禁用创建与写操作并说明原因；断线保留最近快照并标 `disconnected`；离开工作台时按 `requestId` / `interactionId` 去重发送一次平台通知，初始/重连基线只刷新角标。
- `RoundtableSidebarSection`：位于项目会话列表上方；隐藏绑定中的统筹会话（只列在圆桌区），成员仍在普通列表且行菜单可「回到圆桌」。多选草稿仅本地，创建/加入使用稳定 `operationId`，超时先 `getOperation` 查结果再允许重试。侧栏显隐是本机 UI 偏好（默认显示）；隐藏后统筹会话回到普通列表，圆桌功能和远端事实不受影响。
- `RoundtableWorkspace`：选中桌后替换主会话区，统筹对话直接绑定 `leaderSessionId` 的真实 `SessionPane`；右栏（宽屏）或抽屉/底部面板（窄屏/手机）承载「等我处理」「成员」「文件变更」。成员点击进入 `observe` 只读预览；「直接回复」切到真实 `interactive` 会话，顶部常驻「回到统筹」。
- 预览复用 `SessionPane` 的 `observe` 能力矩阵，并在 `SessionPane` 内补禁写保护：不渲染 composer/队列/交互弹窗/恢复重发，不写跟进模式配置，不触发工作树交接写入。
- 文件变更按工作树分组；共用目录标「共享工作树」不猜作者，跨工作树同路径标「可能冲突」；点文件在模块内按该工作树目录查询只读 diff（复用现有 `DiffViewer`），不改全局 Git 侧栏。
- D 阶段集成与落地：快照 `integration` 缺省时视为旧 Host，不伪造区块；`integrationAvailable` 缺省按 false。`integrationPure.ts` 把计划/候选/输入/落地状态与领域原因全部映射为 i18n key（未知回退通用文案，不暴露内部 code）并推导动作可用性；`RoundtableIntegrationPanel` 展示计划、成员提交、候选冲突文件与落地记录；`RoundtableIntegrationDialogs` 提供授权、撤权、冲突决策（接受建议/要求返修/取消集成）与取消确认，写操作复用 `runRoundtableOperation` 幂等并在成功后刷新快照。旧 Host 缺集成写接口时只读；结束桌保留历史投影。文案 `roundtable.integration.*` / `roundtable.landing.*` 覆盖 10 locale。
