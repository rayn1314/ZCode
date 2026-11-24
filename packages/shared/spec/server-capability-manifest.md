# 服务端能力清单与内容身份门禁

涉及包：`packages/shared`（主责：兼容清单契约与判定）、`packages/server`、`packages/zcode-server-cli`（上报 `buildId` 与命令集）、`packages/desktop`（连接期判定与 UI 状态）、`packages/ui`（不支持时的提示与入口降级）

## 背景与问题

2026-11-24 实测事故：桌面客户端是含 `setSubagentModelOverride` 的构建（提交 `8cf40e1a`，11-22），
云机部署的是 11-13 构建的 server，两者 `productVersion` **同为 3.18.2**。兼容门禁
（`packages/shared/src/source-server/compatibility.ts`）只比较 semver，同号恒判兼容，
连接一路放行。结果是：

- 客户端发出旧 server 不认识的命令，被网关拒绝；
- UI 只捕获到一个通用错误，弹出「保存失败，请重试」，用户无法得知真实原因是版本过旧；
- 用户多次重新打包客户端，因为版本号没变，连接期从不提示升级。

根因不是某条命令漏适配，而是**版本号不承载内容身份**：客户端与 server 是两个独立产物、
各自构建，semver 相同不代表命令集相同。现有握手只有零散的能力布尔（`workflowRunDeltas`
等），新增命令没有统一门禁，UI 也没有「该能力在此环境不可用」的表达。

## 设计决策

1. **版本清单增加内容身份字段，但不破坏旧端解析。**
   `compatibilityManifestSchema` 增可选 `buildId`（构建内容标识，取 `ZCODE_COMMIT` +
   `ZCODE_BUILD_TIME` 的稳定摘要）。schema 保持非 strict 的增量兼容：旧客户端
   （`compatibilityManifestSchema.strip()`）解析新 server 时会丢掉未知字段而不报错；旧 server
   没有该字段时客户端按「未知内容身份」处理，不因此判不兼容。
2. **门禁判据改为「清单交集」，semver 只作为人读版本。**
   在 `evaluateSourceServerCompatibility` 之外新增内容身份层判定：
   - 双方都有 `buildId` 且相同 → 内容一致，兼容；
   - 双方都有 `buildId` 且不同 → **判为需要升级**（`upgradeTarget` 按 semver 定方向，
     semver 相同时默认指向 `server`，因为 server 是后部署的一方）；
   - 任一方缺 `buildId`（旧端）→ 退化为现有 semver 判定，行为不回归。
3. **不引入命令集全量枚举。** 命令集是几十个键、随上游快照频繁变化，逐版本维护一份清单
   维护成本高且容易与实现漂移。用 `buildId` 表达「内容是否同一份构建」已经覆盖
   「旧产物缺新命令」这个真实场景，且零维护。
4. **UI 必须在连接期就说清原因。** 判为需要升级时沿用既有状态机（`needs-upgrade` +
   `updateAvailability: "required"` + `upgradeTarget`），它已经渲染成「需要更新」并给出
   `update-server` 动作，不需要新造状态。
5. **打包链路必须真的能升级。** 判定只是第一步；`buildId` 不同时必须能拿到对应的 server
   归档。开发态走 `development-content-addressed`（probe 带 `includeReleaseIdentity`，
   比对 `installedArchiveSha256`，已实现）；生产态走 `release-versioned`，靠版本号，因此
   **发布 server 时必须让 `productVersion` 与客户端产物内容对应**。本轮不做发布流程改造，
   只登记为边界（见「迁移与边界」）。

## 行为

- `createCompatibilityManifest` 增加 `buildId` 参数，默认取共享版本模块导出的
  `ZCODE_BUILD_ID`（由 `ZCODE_COMMIT` 与 `ZCODE_BUILD_TIME` 派生）；各包 bundler 复用
  既有 `__ZCODE_COMMIT__` / `__ZCODE_BUILD_TIME__` define，不新增构建变量。
- `/api/server-info` 的 `compatibility` 字段自动带上 `buildId`（两个 server 入口共用一个
  `ZCODE_COMPATIBILITY_MANIFEST` 常量，无需分别修改）。
- 桌面连接期：`connectForSource` 在既有 `evaluateSourceServerCompatibility` 之后追加内容
  身份判定；不一致时置 `needs-upgrade` 并抛 `SourceServerUpgradeRequiredError`，与现有
  版本不足路径完全同一条链路，UI 无需改动。
- 开发态内容寻址策略下，SHA 不一致已能触发升级，`buildId` 判定与它结论一致，不重复动作。
- 旧 server（无 `buildId`）连接行为完全不变。

## 所有权与不变式

- **单一判定入口**：兼容性判定只在 `packages/shared/src/source-server/compatibility.ts`，
  desktop 与 server 不得各自实现一份。
- **不新增第三套版本来源**：`productVersion` / `minCompatibleVersion` / `buildId` 同源于
  构建元数据，由 bundler define 注入。
- **判定方向唯一**：`upgradeTarget` 只表示「谁该更新」，不能同时暗示两端都要更新。
- **旧端不因新字段失败**：schema 增量必须是可选的、非 strict 的读入路径（写入侧仍 strict，
  防止意外字段泄漏）。

## 失败语义

- 内容身份不一致 → `needs-upgrade` / `updateAvailability: "required"` / 具体 `upgradeTarget`，
  `retryable: false`（重连不会自愈，必须先更新）。
- 缺 `buildId` 的旧 server → 按 semver 判定，不主动提示升级（避免把旧端一律判死）。
- `buildId` 计算失败（缺 commit/buildTime）→ 退化为 `unknown`，不参与相等性判定。

## 迁移与边界

- **不做**：枚举命令集、逐命令能力位、发布流程强校验（另立任务）。
- **不做**：为生产态补内容寻址部署。生产态仍靠版本号，因此**发布 server 时若客户端有
  新增命令，必须提升版本号**，否则 `buildId` 不一致但仍会走 semver 判定为兼容。这条写入
  发布检查清单是后续任务。
- 存量已连接的旧 server 不受影响；用户重新连接时才会看到升级提示。
