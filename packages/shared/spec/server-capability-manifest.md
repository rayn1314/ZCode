# 服务端能力清单与内容身份门禁

涉及包：`packages/shared`（主责：兼容清单契约、协议面指纹与判定）、`packages/server`、`packages/zcode-server-cli`（上报清单）、`packages/desktop`（连接期判定与 UI 状态）、`packages/ui`（不支持时的提示与入口降级）

## 背景与问题

**事故一（2026-11-24，同号不同内容）**：桌面客户端是含 `setSubagentModelOverride` 的构建
（提交 `8cf40e1a`，11-22），云机部署的是 11-13 构建的 server，两者 `productVersion`
**同为 3.18.2**。兼容门禁（`packages/shared/src/source-server/compatibility.ts`）只比较 semver，
同号恒判兼容，连接一路放行。结果是客户端发出旧 server 不认识的命令被网关拒绝，UI 只捕获到
通用错误、弹出「保存失败，请重试」，用户无从得知真实原因是版本过旧；同时因为版本号没变，
重新打包多少次都不会提示升级。

根因不是某条命令漏适配，而是**版本号不承载内容身份**：客户端与 server 是两个独立产物、
各自构建，semver 相同不代表命令集相同。

**事故二（2026-11-27，commit 当硬门禁把远端判死）**：第一版修法用 `buildId = commit` 做门禁。
合入上游 v4.0.0 后实测：云机现役 4.0.0 产物烘的是 `19212f0a`，客户端代码已到 `7a8c182b`，
但两个提交之间只改了构建脚本、锁文件与设置默认值，**协议面完全一致**。按 commit 硬拦的话，
用户每次重新打包客户端都会连不上云机，必须先传一份上百 MB 的服务端归档才能恢复——把「提示
更新」变成了「强制停机」。

结论：判定要分层。**能不能对话**看命令集（协议面）；**是不是旧构建**看 commit。前者是硬门禁，
后者只能是可连接的软提示。

## 设计决策

1. **硬门禁用协议面指纹，不用版本号也不用 commit。**
   `protocolSurface = fingerprint(sorted(命令名集合))`，来源是命令表
   `packages/shared/src/zcode-protocol-v4/command.ts` 的 `commandPayloadSchemas`。
   - 命令增删 = 会打断对话的唯一共同机制，命中即覆盖事故一的真实场景；
   - 零维护：新增命令自动进入指纹，不需要任何人手工登记一份清单；
   - 不取 schema 内部结构（需稳定序列化 zod 对象，跨构建不可靠）；
   - 不引 `node:crypto`：shared 是公共包，用内置 FNV-1a 双种子拼 16 位十六进制，避免消费方
     是浏览器环境时炸掉。
2. **commit 只做「有新构建」的软提示。** `buildId` 保留同为增量字段，`staleBuild` 判定
   只影响 `updateAvailable`，不影响 `compatible`。这样用户仍会被提醒远端不是同一份构建
   （原始诉求：重新打包要能提示），但不会被拦在门外。
3. **缺字段退回 semver，不把旧端一律判死。** 旧产物没有 `protocolSurface` 时按原有语义判定。
   这是刻意的过渡策略：已经部署的旧 server 无法上报它不认识的字段。
4. **方向只由共享判定给出。** `upgradeTarget` 统一在 `evaluateSourceServerCompatibility` 计算
   （semver 高者留下、同号指向 server）；桌面端不得再就地推导。旧写法 `newerEndpoint ===
"controller" ? "server" : "controller"` 在同号时会把方向错指成 controller。
5. **UI 沿用既有状态机。** 硬拦 → `needs-upgrade` + `updateAvailability: "required"`；
   构建陈旧 → `updateAvailability: "available"` 且仍然可连接。不新造状态。
6. **不另造能力协商通道，顺着上游 v4.0.0 已有的两层扩展。**
   - `hostCapabilities`（hello 参数）：**Host 声明自己会什么**，逐功能布尔
     （`genUiContext`、`historyFirst`、`residentRowsRange`、`worktreeCwd`…）；
   - `runtime/capabilities`：**CLI 声明自己会什么**（`zcodeRuntimeCapabilitiesSchema`）。
     两者是人工维护的、按功能粒度的开关；本清单是自动生成的、按命令集合粒度的整体判定，
     解决「集合差集」问题。二者互补，不重复。

## 行为

- `createCompatibilityManifest(productVersion, minCompatibleVersion, buildId, protocolSurface)`
  默认取 `ZCODE_VERSION` / `ZCODE_MIN_COMPATIBLE_VERSION` / `ZCODE_BUILD_ID`（commit）/
  `ZCODE_PROTOCOL_SURFACE`（运行时由打包进来的命令表算出，不需要新增构建 define）。
- `/api/server-info` 的 `compatibility` 自动带上两个新字段（两个 server 入口共用
  `ZCODE_COMPATIBILITY_MANIFEST`）。
- 判定矩阵：

  | 两端 protocolSurface | 两端 buildId | 结论                                            |
  | -------------------- | ------------ | ----------------------------------------------- |
  | 都有且相同           | 相同         | 兼容，无提示                                    |
  | 都有且相同           | 不同         | **兼容**，提示有新构建（`available`，仍可连接） |
  | 都有且不同           | 任意         | 不兼容，硬拦（`required`），方向按 semver       |
  | 任一方缺失           | 相同/缺失    | 按 semver 判定，无提示                          |
  | 任一方缺失           | 不同         | 按 semver 判定；兼容时提示有新构建              |

- 旧 server（无 `protocolSurface`）连接行为不变；4.0 之前的旧版本仍由 semver 下限拦。
- 上游 4.0 合入后根版本为 `4.0.0` 且无 `zcodeCompatibility` 覆盖，因此
  `minCompatibleVersion = 4.0.0`：**3.18.2 云机现在会被 semver 层硬拦并提示更新**，
  这正是事故一缺失的那个提示；更新到 4.0.0 后即进入协议面精确判定。

## 所有权与不变式

- **单一判定入口**：兼容性判定只在 `packages/shared/src/source-server/compatibility.ts`；
  desktop 与 server 不得各自实现一份，也不得就地推导 `upgradeTarget`。
- **指纹单一来源**：`packages/shared/src/source-server/protocol-surface.ts` 只从命令表派生，
  手工维护的清单一律视为漂移。
- **不新增第三套版本来源**：`productVersion` / `minCompatibleVersion` / `buildId` 同源于
  构建元数据（bundler define），`protocolSurface` 同源于打包进来的命令表。
- **旧端不因新字段失败**：清单读入路径必须容忍未知字段（`server-remote.ts` 的读入 schema
  用 `.strip()`），写入侧仍 strict，防止意外字段泄漏。
- **模块求值顺序不能承载语义**：`server-remote.ts` 对兼容清单使用 `z.lazy`，因为
  `compatibility → protocol-surface → command → … → source-server/contracts → server-remote`
  是一条真实存在的环。依赖「谁先 import」的正确性视为缺陷。

## 失败语义

- 协议面不一致 → `needs-upgrade` / `updateAvailability: "required"` / 具体 `upgradeTarget`，
  `retryable: false`（重连不会自愈，必须先更新）。
- 仅 commit 不同 → `updateAvailability: "available"`，`compatible: true`，连接继续。
- 缺 `protocolSurface` 的旧 server → 按 semver 判定，不主动判死。
- `buildId` 缺失（无法取 commit）→ 不参与陈旧判定，只走 semver 与协议面。

## 迁移与边界

- **过渡期状态**：云机现役 4.0.0（`19212f0a`）只有 `buildId`、没有 `protocolSurface`，
  新客户端会判为「兼容 + 有新构建」。重新部署一次带本字段的服务端后进入精确判定。
- **不做**：schema 结构级哈希、逐命令能力位、发布流程强校验（另立任务）。
- **不做**：为生产态补内容寻址部署。生产态仍靠版本号排序；因此发布 server 时若新增命令，
  协议面指纹会自动变化并在连接期报出来，但「该次发布是否提升版本号」仍需发布检查清单约束。
- 语义级改动（同名命令改了行为）不在本判定范围内，需要双端测试或版本门禁兜。
