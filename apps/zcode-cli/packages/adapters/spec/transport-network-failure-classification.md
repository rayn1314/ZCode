# 无 HTTP 状态码的传输层错误分类（socket / 内层可重试语义）

涉及包：`adapters`（本 spec 主责）。相关规则见 [中转站业务错误的瞬态判定](./provider-business-transient-classification.md)。

## 背景与问题

模型请求在 fetch 阶段失败时，AI SDK 的 `handleFetchError` 会把底层系统错误（如 `write EPIPE`，`cause = { errno: -32, code: "EPIPE", syscall: "write" }`）包装成无 `statusCode`、`isRetryable: true` 的 `AI_APICallError`。
流式请求中它以 `error` chunk 进入 adapter，`detectProviderBusinessFinishError` 扫描嵌套 `code` 时会把 `EPIPE` 当成 provider 业务码，重建成 `ProviderBusinessError(providerCode="EPIPE")`。

旧分类链路有三个缺口：

1. `isNetworkFailure` 白名单只包含 `ECONNRESET / ECONNREFUSED / EAI_AGAIN / ENOTFOUND / ENETUNREACH / EHOSTUNREACH / UND_ERR_SOCKET / UND_ERR_CONNECT_TIMEOUT`，缺少 `EPIPE`、`ECONNABORTED`、`ENOTCONN` 等 socket 读写/连接错误。
2. `ProviderBusinessError` 包装覆盖了内层 `AI_APICallError.isRetryable === true`，未登记的 `providerCode` 落进 `reason=unknown, retryable=false` 的终止兜底。
3. 外层 `code` 被包装码（`PROVIDER_BUSINESS_ERROR`、`model_request_failed` 等）占据后，通用网络分支的 `getErrorCode` 读不到内层 socket 错误。

结果：一次 `write EPIPE` 直接 `turn.failed`，已有 `maxAttempts=11` 的重试预算一次都没用上；同一天的 `read ECONNRESET` 因命中白名单可以正常重试并恢复。

## 设计决策

1. **传输层网络错误码统一收在一处**（`failure-inspection.ts` 的 `NETWORK_FAILURE_CODES`）：
   `ECONNRESET`、`ECONNREFUSED`、`ECONNABORTED`、`EPIPE`、`ENOTCONN`、`EAI_AGAIN`、`ENOTFOUND`、`EHOSTDOWN`、`EHOSTUNREACH`、`ENETDOWN`、`ENETRESET`、`ENETUNREACH`、`UND_ERR_SOCKET`、`UND_ERR_CLOSED`、`UND_ERR_DESTROYED`、`UND_ERR_CONNECT_TIMEOUT`。
   `isNetworkFailure` 与嵌套错误链扫描共用这份名单，避免每遇到一个新 errno 再补一次白名单。
2. **判据同时看结构，不只看单个外层 code**：`hasTransportNetworkFailure` 沿 `cause / errors / error / data / responseBodySummary` 扫描错误图；任意一层出现网络错误码，或记录是系统 socket 调用失败（`errno` 为数字且 `syscall` 属于 `connect / write / read / send / recv / getaddrinfo`），都视为传输层失败。`AggregateError`、以及 `ProviderBusinessError.responseBodySummary` 中残留的原始 `SystemError` 都能命中。
3. **内层 `AI_APICallError.isRetryable` 不被包装覆盖**：`ProviderBusinessError` 没有 HTTP 失败状态码（`effectiveStatusCode === undefined`，HTTP 200 视作无状态）且未命中显式业务码映射 / 400 / 401 / 403 / 404 / 429 / 5xx 分支时，若嵌套错误里存在 `name === "AI_APICallError"` 且 `isRetryable === true`，归为 `reason=network_error, retryable=true`。
4. **显式状态语义与显式拒绝优先**：
   - 400/422、401/403、404、已登记业务码映射、429 重置窗口等分支仍先于传输层兜底返回；带 `statusCode: 400/422` 的 socket 原因错误保持 `retryable=false`。
   - 响应头带 `x-should-retry: false` 时，除既有 retry-after 抑制外，新增的传输层 / 内层标记 / provider 标记兜底不得再判可重试；已登记业务码映射（如 1305）仍按映射语义走本地退避，既有契约不变。
5. **不改变 `ProviderBusinessError` 包装本身**：`detectProviderBusinessFinishError` 继续保留 provider 原文 message；SSE 已发出可见输出不重放等既有守卫不变，只在分类层补全传输层语义。
6. **共享影响**：MCP 的 `countNetworkFailures` 复用 `isNetworkFailure`，EPIPE 等 socket 错误同样计入网络失败，语义一致。

## 行为

- 无 HTTP 状态码、错误链中带 `EPIPE`（或上述其它传输层错误码 / 系统 socket 失败）时：`code=model_request_failed`、`reason=network_error`、`retryReason=network_error`、`retryable=true`，进入既有退避与 `maxAttempts` 重试循环。
- 该规则同时适用于：
  - 直接抛出/拒绝的 `AI_APICallError`、系统 `Error`、`AggregateError`；
  - SSE `error` chunk 经 `detectProviderBusinessFinishError` 重建的 `ProviderBusinessError(providerCode="EPIPE" 等)`；
  - `ProviderBusinessError` / `AiSdkModelAdapterError` 包装层下嵌套的原始错误。
- 包装层未登记业务码且无 HTTP 状态码、但内层 `AI_APICallError.isRetryable === true`：同样归为 `network_error` 可重试。
- 显式 `statusCode: 400/422` 的错误即使 `cause.code=EPIPE` 或内层标记可重试，仍 `reason=invalid_request, retryable=false`。
- `x-should-retry: false` 时：传输层兜底结论为 `retryable=false`，retry-after 仍被忽略（`retryAfterMs=undefined`）。
- `exceptionKind` 随 `reason=network_error` 归为 `transport`，不再记为 `provider_business`；`unrecognizedCodeStreak` 不再因传输层 code 递增。

## 所有权与不变式

- 唯一分类真源：`classifyModelFailure`（`failure-classifier.ts`）。错误码名单与嵌套错误扫描归 `failure-inspection.ts`；provider 业务码判定归 `failure-provider-business-codes.ts`；runner 只消费分类结果，不新增旁路判断。
- 优先顺序固定为：取消 / 本地配置 → 显式业务码映射与状态码分支 → 传输层网络证据 / 内层可重试标记 → 末位兜底。后层不得覆盖前层。
- `ProviderBusinessError` 包装结构、重试退避曲线、重试预算与 SSE 可见输出边界保持不变。

## 失败语义

- 重试耗尽后仍按既有链路报错，message 保留 provider / 原始错误原文（如 `Cannot connect to API: write EPIPE`）。
- 被 `x-should-retry: false` 或 400/422 等显式状态拒绝的错误不消耗重试预算。
- 未识别且无传输层证据的业务码仍落 `reason=unknown, retryable=false`，不扩大重试范围。

## 迁移边界

- 不改 `ProviderBusinessError` 字段、重试次数、退避公式、SSE 重放守卫和 compact 专用 stale 判定；compact 既有 `EPIPE` 重试行为保持。
- 远端 server 需升级到包含本改动的 bundle 后生效，无需协议、持久化或配置迁移。
