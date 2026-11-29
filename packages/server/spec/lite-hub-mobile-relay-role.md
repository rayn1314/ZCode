# Lite Hub 手机 relay role 安全边界

- 主责包：`packages/server`（Lite/Hub 侧 device role 宿主）
- 跨包影响：`packages/desktop`（relay V2 / device transport / attachment 白名单）、`packages/services`（凭据与设置）、`packages/shared`（协议与 endpoint 规则）、`packages/zcode-server-cli`（Lite 启停与审计）
- 相关：`docs/architecture/federated-node-hub-state-and-migration-plan.md`（2026-11-30 裁决：显式开启、默认关）、`docs/web-remote-control/relay-v2-pairing.md`、`docs/architecture/unified-zcode-lite-server-multi-server-plan.md`
- 前置审计：2026-11-30 安全评审（SEC-001…SEC-011，证据见文末对照表）

## 背景与问题

目标形态：桌面关机后，手机仍能直连云机上的 Lite/Node，控制该机器上的会话与任务。
实现上复用 Relay V2 的 `device` role 与现有 attachment/Controller 链路，不另造手机协议。

安全评审结论：**现有桌面「手机附件」的权限等价于本机 shell 用户**，而 Lite 失去了桌面侧
若干前提（系统凭据库、交互用户在场、窗口边界、单进程注册）。直接把桌面实现搬到云机会得到
一台「同账号任意手机可 shell」的机器；同时 relay 是可信中间人，删除 SID 不是撤销。
因此本 spec 先钉死边界，再谈实现。

## 威胁模型（摘要）

| 主体              | 能力                                                     | 本 spec 的处理                                    |
| ----------------- | -------------------------------------------------------- | ------------------------------------------------- |
| relay             | 可读 JWT / 一次性 token / 全部 payload，可注入帧、可踢线 | 只允许自建/受控 relay；v1 不承诺端到端加密        |
| 同账号任意手机    | 用账号 JWT 申请 terminal token 并配对                    | 本地显式开启 + workspace allowlist + 首次配对确认 |
| JWT 窃取者        | 枚举设备、申请 token、横向控制在线 Node                  | Node 不默认持有账号 JWT；优先设备级受限 token     |
| 同机其他进程/用户 | 无鉴权的 `/api/*`、`/ws/host`                            | 默认 loopback + 强制 auth token；能力端点仅本机   |
| 云机管理员/快照   | 可读盘上的凭据密钥                                       | 明确告知风险；密钥用系统能力或至少私有文件        |

## 设计决策

### D1｜复用 `device` role，不新增 role

Lite 注册 relay 时仍走 `{ role: "device" }`，手机仍是 `terminal`。不新增 `lite`/`hub` role：
假 relay、auth gate fixture、手机页面协议都按两 role 写死；新增 role 会让测试「看起来能连」
但配对对象错位。Lite 只是 device 宿主的另一个实现。

### D2｜默认关；开启必须是一次本地人类授权

新增独立的启用记录（不复用 `webRemoteControlLastEnabledContext` 作为开关）：

```ts
interface LiteRelayRoleGrant {
  enabled: boolean;
  userId: string;
  endpointOrigin: string;
  nodeId: string;
  /** 显式允许手机打开的 workspace；空集合 = 不暴露任何 workspace。 */
  workspaceAllowlist: string[];
  /** v1 固定 false：不向手机暴露 Terminal / File / Credential / Setting / OAuth / 插件写。 */
  shellEquivalentAccess: false;
  enabledAt: number;
  enabledBy: "cli-tty" | "local-ui";
}
```

- 只有本地 TTY 的 CLI（二次确认 + 明示风险）或仅绑定 loopback 的本地 UI 能置 `enabled=true`。
  必须校验 Origin/CSRF/Host；禁止 `/ws`、`/ws/host`、attachment RPC、relay payload、
  手机 Setting 写入、单独环境变量开启。
- 不自动恢复：`enabled` 与 `{userId, endpointOrigin, nodeId}` 绑定，任一变化立即回到 disabled。
- 开启时打印/展示授权范围；默认只暴露用户显式选择的一个 workspace。

### D3｜凭据：不接受入站 JWT，不把 Provisioning 副本当「已登录」

- 禁止从手机、relay、浏览器、HTTP header/query、attachment RPC 接收并存储账号 JWT。
- 若使用 Provisioning 下发的 `zcodejwttoken`：标记 `source: "provisioned"`，只进凭据库，
  不进 settings/日志/状态/二维码；启动时校验它与 `user_info` 的 userId 一致；账号变化即清除；
  禁用 device role 时删除或停用。
- 长期方案是设备级受限 token（仅允许 relay device role），需要账号侧配合；在落地前，
  spec 与开启提示必须把「Node 持有账号 JWT」写成已知风险。
- JWT / 一次性 token 永不进入 settings、二维码、审计、telemetry、错误消息。

### D4｜单 Node 单 owner：跨进程 lease

- 设备身份绑定 `{nodeId, userId, endpointOrigin, deviceMid}`；同 MID 重复注册会产生新 SID
  （relay 事实），因此本地必须保证同一时刻只有一个注册者。
- 在 run dir 建 lease 文件（pid + boot id + nodeId + 心跳）；第二个实例必须 fail closed，
  `/status` 显示 `disabled: another-instance-owns-device`，不得并行注册或覆盖 SID。
- 注册前只清「同 origin、同 userId、且已离线」的旧 SID；删除在线 SID 会拿到 `3005`，
  必须视为「未撤销」。SID 不是认证因子。

### D5｜暴露面 deny-by-default

Lite 不复用 `WEB_REMOTE_REPLAYABLE_ALLOWED_CHANNELS`。v1 只开放：

- `Conversation` / `Session` 的只读与用户输入（发送、停止、权限响应）；
- `Task` 列表/置顶/归档/未读（限定 allowlist workspace）；
- `Controller` 订阅（任务与 workspace fact）。

v1 明确不开放：`Credential` 读写、`Setting.update/updateDataBaseDir/saveUserInstructions`、
`OAuth` 写、`McpSync` 写、`Hooks` 写、插件/技能/命令安装、`Terminal`、`File`、
`platform-request` 的 MCP/临时附件/工作区创建、`workspace-create-request`。
allowlist 按 workspace key 精确校验手机传入值，跨 workspace 一律拒绝。

### D6｜撤销 = 本地 kill switch；删除 SID 只是清理

固定顺序：停止接受新连接 → 关闭 relay socket → 释放全部 attachment/terminal owner →
清除 grant 与关联凭据 → 尽力删除离线 SID → 写审计。

- 账号登出/切换立即执行，且不得用旧 JWT 再注册；沿用桌面 `notifyAuthStateChanged`
  的「先撤销旧代再等待」时序。
- `AUTH_FAILED` 后自动重注册最多一次；第二次失败即停止并显示「设备被撤销」。
- 产品若需要「远程撤销某台 Node」，必须增加账号侧 blacklist/设备角色白名单；
  relay 删除挡不住仍持有 JWT 的 Node。

### D7｜网络与 endpoint

- Lite 默认只绑定 loopback；非 loopback 必须同时满足：显式 `ZCODE_SERVER_AUTH_TOKEN`、
  TLS、来源 IP allowlist。
- `/api/rpc-host-capability` 必须要求鉴权且仅本机；网络客户端不得换取 `trusted-host-relay`。
- ingress token 不进 query 或长期 cookie；若保留 query 引导，一次性换发
  `Secure; HttpOnly; SameSite=Strict` 短期 cookie，并设置 `Referrer-Policy: no-referrer`。
- relay/endpoint 只允许 `https`/`wss`；拒绝 loopback、私网、链路本地、保留地址与重定向。

### D8｜审计

独立审计文件（0600，与 debug 日志分开）记录：启用/禁用（谁、何时、范围、userId 哈希、
nodeId）、注册/删除 SID 与 relay code、配对成功、KICKED、auth-required、revoked、
bridge open/close、拒绝事件（越权 workspace、非法 endpoint、凭据缺失/账号不匹配）。
禁止记录 JWT、一次性 token、payload 正文、文件内容；SID 只记末 6 位。

## 状态机

```text
disabled --本地人类授权--> enabled-unconfigured --有凭据+lease--> registering
registering --成功--> waiting-pairing --手机配对--> paired
waiting-pairing/paired --KICKED(第一次)--> reconnecting --2~5s--> waiting-pairing/paired
reconnecting --60s 内第二次 KICKED--> session-conflict（停止，释放 attachment）
任意状态 --账号/endpoint/nodeId 变化--> disabled
任意状态 --kill switch/登出--> disabled（先释放连接与 attachment）
```

## 失败语义

| 条件                                | 状态                                     | 动作                           | 禁止                             |
| ----------------------------------- | ---------------------------------------- | ------------------------------ | -------------------------------- |
| 默认/未授权                         | `disabled`                               | 零 relay HTTP、零注册、零 push | 不因有 JWT/Provisioning 自动开启 |
| enabled 但无凭据                    | `enabled-unconfigured` / `auth-required` | 不注册、不建连、不显示二维码   | 不用空 JWT 重试                  |
| grant 与账号/endpoint/nodeId 不匹配 | `disabled`                               | 要求重新授权                   | 不继承旧 grant                   |
| 非本地入口尝试开启                  | `forbidden`                              | 拒绝并审计                     | 不写配置                         |
| 注册后身份保存失败                  | `relay-unavailable`（不可重试）          | 尽力删除新 SID，结束启动       | 不进入退避重注册                 |
| relay 4xx / 非法响应                | `relay-unavailable`（不可重试）          | 停止自动重连，提示用户         | 不切 endpoint、不降级 http/ws    |
| relay 5xx / 网络断开                | `relay-unavailable`（可重试）            | 指数退避 + jitter，上限 30s    | 不无限快速重试                   |
| 第一次 KICKED                       | `reconnecting`                           | 2~5s 随机后重连                | 不立即抢连、不重注册 SID         |
| 60s 内第二次 KICKED                 | `session-conflict`                       | 停止，释放 attachment，审计    | 不回前台自动恢复                 |
| 越权 workspace                      | 拒绝                                     | 返回 `workspace-not-available` | 不跨 Node 回退                   |
| lease 丢失                          | `disabled: another-instance-owns-device` | 停止 transport，不删 SID       | 不并行注册                       |
| endpoint 非 https/私网              | `fatal-config`                           | 拒绝启动                       | 不发 JWT                         |

## 所有权与不变式

1. 一个 NodeId 同一时刻只有一个 device transport owner（lease）。
2. 手机只复用既有 Host/Controller attachment；不为手机新建 Agent、Local Host 或远程会话。
3. SID、JWT、一次性 token 都不进入 workspace identity、项目目录或任务目录。
4. grant 只由本地人类入口写入；任何网络/RPC 入口都不能改 `enabled`。
5. 暴露面由 Lite 自己的 allowlist 决定，不复用桌面的宽白名单。
6. 撤销以本地 kill switch + 凭据失效为准；relay 删除只清理展示。
7. 目录/任务摘要可离线展示，但所有写命令必须回到在线 Host 并做 online 校验。

## 迁移边界

- 不改 relay V2 协议与 `device`/`terminal` role；不加字段。
- 桌面现有手机远控行为不变；Lite 是独立宿主，默认关闭。
- 不引入端到端加密；若 relay 不可信，必须先完成配对密钥协议再上线。
- 不改变 `packages/server` 现有 stdio/http 入口默认值前，先完成 D7 的 fail-closed 迁移。

## 验收（实现时必须补）

- 契约：`role` 固定 `device`；未知 role 被拒；错误码 schema 覆盖。
- transport：401/5xx/网络错误映射、KICKED 两次停止、心跳超时重连、close 清理定时器。
- manager：feature gate 关闭时零 transport；开启才创建；stop 归零；不新建 Host。
- Lite/Host 集成：关闭时 relay 端点零连接；开启后只注册 device；手机复用既有 Host。
- E2E：配对、任务列表、发送、断线恢复；关闭开关时不可配对。
- 安全回归：越权 workspace 拒绝；`/api/rpc-host-capability` 无鉴权拒绝；endpoint 私网拒绝。

## 关键假设（可事后否决）

1. relay 是可信第一方（自建/受控）；若否，需要端到端配对密钥，v1 不成立。
2. v1 不向手机开放 Terminal/File；若产品必须保留，必须把「手机 = 本地 shell 用户」写进开启提示。
3. Lite 是单实例单用户；共享主机/多实例需要额外的每用户目录与 ACL 方案。
4. Node 可以持有 provisioned JWT（带来源标记与账号校验）；若产品接受「每次重启人工登录」，
   可改为仅内存持有，风险显著下降。

## 审计证据对照

| 缺陷                          | 位置                                                                                     | 结论                                                                      |
| ----------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| SEC-001 权限过宽              | `packages/desktop/src/host/windowHostAttachmentRpcPolicy.ts:19-74`                       | 桌面白名单含 Credential/Setting/OAuth/McpSync/Hooks/Plugins/Terminal/File |
| SEC-002 关键端点缺鉴权        | `packages/server/src/http.ts:316-327,345-363,432`                                        | 无 token 时 `/api/rpc-host-capability` 可换取 trusted host                |
| SEC-003 relay 可信中间人      | `packages/desktop/src/main/web-remote-relay/webRemoteControlV2Http.ts:29-40`             | 无端到端认证                                                              |
| SEC-004 SID 删除≠撤销         | `docs/web-remote-control/relay-v2-pairing.md:22`；`webRemoteControlTransport.ts:172-181` | 下次启动自动重注册                                                        |
| SEC-005 platform-request 注入 | `packages/shared/src/validation.ts:501-506`                                              | args 为 unknown，可写 MCP command                                         |
| SEC-006 Node 持有账号 JWT     | `packages/services/src/model-provider/providerProvisioningTarget.ts:76-129`              | Provisioning 下发 `zcodejwttoken`                                         |
| SEC-007 http/私网 endpoint    | `packages/shared/src/zcodeEndpoint.ts:138-148,235-250`                                   | 允许 http 并映射 ws                                                       |
| SEC-011 越权 workspace        | `packages/desktop/src/main/web-remote-relay/webRemoteControlActionRequests.ts:26-34`     | 手机自报 workspacePath 未绑定 bridge                                      |
