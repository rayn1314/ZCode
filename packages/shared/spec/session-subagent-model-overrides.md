# 会话级子智能体模型覆盖

涉及包：`packages/shared`（主责，会话配置契约）、`apps/zcode-cli`（core 选型 + bootstrap 命令）、`packages/ui`（右键菜单与弹窗）、`packages/services`（快照投影）

## 背景与问题

子智能体的模型覆盖当前只有环境级两级（user / workspace），存在 `agents-state.json`，由 `createSubagentRuntimeConfigCache` 拼成一份环境快照。用户在不同会话里跑不同类型的任务时，需要「这个会话的子代理用这个模型」，而环境级设置会波及所有会话。

会话级能力已有先例：`sessionConfigStateSchema` 已持久化模型选择、推理档位、协作/权限 mode、plan 与 followup 模式，并随 V4 snapshot 与 `delta.config` 同步。

## 设计决策

1. **覆盖属于会话状态，不属于环境配置。** 写进 `sessionConfigStateSchema` 的稀疏字段，随会话记录存活、随快照/增量同步；不引入第三份 `agents-state.json` 语义。
2. **只做白名单第一版：子智能体模型覆盖。** MCP / 插件 / 技能 / hooks / 凭据等环境资源不开放会话级覆盖（长生命周期副作用与连接语义不成立）。
3. **优先级插在最上层与调用级之间**：

   ```text
   turn override > 调用级 Agent(model) > 会话级覆盖 > 环境级 profile > 父模型
   ```

4. **三态值域。** 覆盖表条目只有 `ModelSelection | null` 两种值；「清除覆盖」用**命令字段缺席**表达：
   - `selection` 为 `ModelSelection`：固定该选型；
   - `selection: null`：本会话忽略环境级 profile、直接继承父模型；
   - `selection` 字段缺席：删除该 agent 的覆盖，回到环境级 profile。

   必须区分「缺席」与 `null`：JSON 里无法用同一值同时表达「删除记录」和「保留一条显式继承记录」。

5. **两条写入各司其职。** session entry `runtime/subagent_model_overrides`（整表覆写一行）是跨进程持久事实；事件 `SubagentModelOverrideChanged` 是投影与日志的可见事实。只写事件不够——事件存储是进程内内存，真重启后读不回来（与 `runtime/model_selection` 同一理由）。
6. **前端落点：会话右键菜单 →「子智能体配置」弹窗。** 弹窗复用设置页的行控件（`SubagentModelOverrideControl`）与候选来源，不新造一套交互。
7. **分叉不继承。** `forkAssistant` / `forkCurrentContext` 只继承分叉点的会话选型与 mode；会话级子智能体覆盖属于「这条会话的偏好」，子会话按自己的环境配置解析（分叉后需要时在弹窗里重新设置）。

## 行为

- 协议命令 `setSubagentModelOverride { agentName, selection?: ModelSelection | null }`，CAS 命令（与 `switchModelConfig` 同一套 `baseRevision` 语义）。同值 / 对不存在的 key 清除 → `config.unchanged` noop ACK。
- core runtime：`setSubagentModelSelectionOverride` 写内存 Map → 落 session entry → 追加 `SubagentModelOverrideChanged` 事件；`getSubagentModelSelectionOverride` 返回三态；`listSubagentModelSelectionOverrides` 供 config 种子整表读取。
- 投影链：`EventReducer` 与 `ProductProjection` 按「缺席即删除」归约 `config.subagentModelSelectionOverrides`；空表时字段整体缺席。
- 冷恢复：`resume` 先读 session entry（真重启后唯一可用），缺失时回退内存事件；随后 `getSessionConfigSeed` 用 runtime Map 整表种入投影。冷打开首帧（runtime 未激活）由 `buildPersistedSessionConfigSeed` 直接读同一 entry。
- 选型：`runExploreAgent` 在调用 `resolveSubagentSelection` 前用会话覆盖替换 `profileSelection`，因此自动落在「调用级之后、环境 profile 之前」。
- 会话覆盖只影响该会话后续 spawn 的子代理；已运行中的子代理不重新选型。
- 删除会话时覆盖随会话记录一起消失。
- 弹窗只列 `supportsModelOverride` 的行（内置 general-purpose / Explore 与插件 agent），与设置页里出现模型覆盖控件的行完全一致；控件默认项「跟随智能体默认」发送清除命令。

## 所有权与不变式

- 不变式 1：会话配置的唯一 owner 是会话记录（V4 `config` 投影）；Host 与 UI 都不得缓存第二份覆盖状态。UI 弹窗自己持有的是连接租约与订阅，不是状态副本。
- 不变式 2：环境级 `agents-state.json` 仍是默认值的权威；会话覆盖是纯叠加层，不回写环境配置。
- 不变式 3：优先级顺序是契约，任何新增选型来源不得插入「调用级」之前。
- 不变式 4：会话级覆盖只在会话执行环境内解析（本地任务走 base Host，远端任务走该 workspace 的连接），不跨环境取模型目录。

## 失败语义

- 命令 CAS 失败 → 按既有 stale revision 处理（弹窗内同样有界重试 3 次）；仍失败则 toast 提示并回滚控件显示。
- 会话级选型在目标环境不存在 → `resolveSubagentSelection` 报 `model-not-found`，不静默回退父模型（沿用现有契约）。
- 目标设备离线 / 连接未就绪 → 弹窗展示离线提示，控件禁用，不借用其它 Host 的服务；`sessionNotFound` 等命令拒绝按原有 ack 语义上报，不伪造成功。
- 落档 entry 写失败 → 只告警不回滚内存与事件：覆盖是可撤销偏好，不该因一次写档失败挡住命令。

## 迁移边界

- 字段 additive，旧快照缺省 = 无覆盖，不需要数据迁移；旧 entry 不存在时 resume 回退事件或空表。
- 不在本 spec 内做环境级的「会话覆盖模板」或跨会话复制。
- 分叉（`forkAssistant` / `forkCurrentContext`）不复制覆盖表；子会话从自己的环境配置起步。若后续需要「带着配置分叉」，应作为独立决策加在 fork 的 runtimeConfig 种子上，而不是在 UI 侧补写。
- 「显式继承父模型」（`selection: null`）当前只在协议与投影层可用，弹窗只暴露「固定模型 / 跟随智能体默认」两种操作。
