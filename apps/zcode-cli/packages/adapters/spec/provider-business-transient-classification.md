# 中转站业务错误的瞬态判定（可重试 / 终止）

涉及包：`adapters`（本 spec 主责）。

## 背景与问题

中转站（OpenAI 兼容网关）习惯用 **HTTP 200** 把上游失败包在 SSE body 里：
`{"error":{"code":"daycard_retry_deadline","type":"upstream_timeout","message":"等待上游恢复超时，请稍后重试"}}`。
分类器只认 `code` 的显式登记表，未登记的码一律落到兜底分支（`reason=unknown, retryable=false`），
于是一次上游抖动就终止整轮，用户必须手动重发。

2026-11-06 至 11-07 用两台机器的 CLI 日志（本机 38.8 万行 + WSL 57.2 万行，合计 96 万行）
做了一次全量对账，真实出现过 16 个 `providerCode`，其中三类判定与语义不符：

| 类别                 | 实例（实测次数）                                                                                                                              | 语义                             | 旧行为                               |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | ------------------------------------ |
| 瞬态却判终止         | `daycard_retry_deadline`(2)、`gateway_concurrency_limit`(3)、`upstream_stream_read_error`(2)                                                  | 上游瞬断 / 网关并发满 / SSE 读断 | unknown + 不重试                     |
| 长窗口配额却判可重试 | `TOO_MANY_REQUESTS`（周窗口 604800s，10 次）、`RATE_LIMITED`（每日 100 次）、`bad_response_status_code`（`DAILY_TOKEN_LIMIT_EXCEEDED`，8 次） | 日/周额度耗尽                    | 重试 11 次约 6 分钟，必然失败        |
| 方向对但归因错       | 403 的 `insufficient_user_quota` / `plan_allowance_exhausted` / `daycard_not_active`                                                          | 配额不足 / 未开通                | 记成 `auth_failed`，把用户引向改密钥 |

本轮修前两类里的**可修部分**；第三类涉及 UI 文案与 i18n，另立任务。

## 设计决策

1. **显式登记优先，语义家族次之，type 兜底最后。** 三个判据层的优先级固定，后层不覆盖前层：
   1. `PROVIDER_BUSINESS_CODE_MAPPINGS` 精确码；
   2. `<池名>_retry_deadline` 后缀家族（池名随站点变，后缀语义固定）；
   3. 上游声明的 `type`/`error_type`（`TRANSIENT_UPSTREAM_ERROR_TYPES`）。
2. **同名不同义必须分账**（本轮最需要小心的地方）：
   - `*_concurrency_limit`：网关按 key 计的并发（`gateway_concurrency_limit`）等一个槽位就能过 → 可重试；
     套餐级并发闸 `3008/3009/3010` 是账号套餐上限，重试只会放大风控 → 保持不重试，**不动**。
   - `upstream_stream_read_error`（SSE 读断，瞬态）vs `upstream_error`（502 上游过载，已是可重试 server error）：
     两者不同源，各自登记，不能互相套用。
   - `type` 层只登记各家语义一致的取值；`api_error` 这类随厂商漂移的取值不进表。
3. **429 的长窗口判定只认原文里的显式重置时刻。** 不按「daily / 每日」这类措辞猜：
   措辞会漂移，时刻不会。判据是「重置时刻 − 现在 > 重试窗口（10 分钟）」——
   主对话重试预算 11 次、单次封顶 60s，最坏约 6 分钟，窗口外的重置必然够不到。
4. **重置时刻解析收敛成一份实现**（`failure-quota-reset.ts`），workflow 的配额停止记录与主对话的
   限流裁决共用。顺带修掉一个既有偏差：原文带 `Z` / `+08:00` 时曾一律按北京时间解释，
   会把 UTC 时刻读差 8 小时，而 workflow 拿这个时刻自动续跑。
5. **瞬态语义词可能出现在 code 位。** 有的网关只填 `code`（无 `type`），取值却是 `service_unavailable`
   / `timeout` / `network_error` 这类通用语义词；因此 code 查不到登记时，再用同一张瞬态语义表查一次
   （词汇相同，语义一致）。
6. **原文自述「服务暂时不可用」是末位证据。** 业务码与 type 都没有可用语义时，若 provider 原文含
   「暂时不可用 / 服务不可用 / 服务繁忙 / 系统繁忙 / temporarily unavailable / service unavailable」之一，
   判瞬态可重试。刻意**不含**只写「请重试」的原文——配额类终止错误也常这么写；
   宁可漏判成可重试（最多多等一轮退避），不可把终止语义误当瞬态。

## 行为

- `<池名>_retry_deadline`（大小写不敏感）、`gateway_concurrency_limit` → `retryable: true`（前者 timeout，后者 rate limited）。
- `upstream_stream_read_error` → `retryable: true`，`reason=network_error`。
- 未登记码若 `type` 命中瞬态表（`upstream_timeout` / `overloaded*` / `server_error` / `internal_error` /
  `service_unavailable` / `timeout` / `rate_limit_error` / `network_error` 等）→ 按该 type 分类，可重试。
- 未登记码**本身**是上述瞬态语义词（`code=service_unavailable` / `code=timeout` 等）→ 同样可重试。
- 业务码与 type 都无可用语义、但原文自述服务不可用 → `reason=server_error`，可重试，`message` 保留原文。
- 429（业务错误与普通错误两条路径）若原文给出窗口外的重置时刻 → `retryable: false`，
  `message` 保留 provider 原文（含重置时刻），让用户知道何时恢复。
- HTTP 200 只作传输层状态，不进分类结果的 `statusCode`（沿用 `normalizeHttpFailureStatus`）。
- 已发出可见输出的流不重放：沿用 `canRetryStreamFailure` 的既有守卫。

## 失败语义

- 重试耗尽后仍按既有链路报错，文案保留 provider 原文（映射不覆写 `message`）。
- 读不到重置时刻的日/周额度类 429（例如原文只给 `2026-11-01` 日期不给时刻，或只说
  `daily token limit exceeded`）**保持可重试**：宁可多等 6 分钟，也不把真限流误判成终止。
- workflow 流量走 `resolveWorkflowModelFailurePolicy`：本轮的瞬态映射让它落进内重试，
  由 stall 通知兜底，与 5xx / 传输层超时同档。

## 迁移边界

- 不改 `ProviderBusinessError` 结构、不改重试预算、不改分类器其余分支。
- 若将来某个 `*_retry_deadline` 或 type 取值其实表达终止语义（账号被封等），
  显式登记进 `PROVIDER_BUSINESS_CODE_MAPPINGS` 覆盖后两层——显式表永远优先。
- 未解决（本轮不做）：**只有 `type` 没有 `code`、且原文不含服务不可用措辞的 200 信封**
  仍识别不成业务错误（`readProviderBusinessFailureFromBody` 要求非零 code 或 `success:false`，
  这是刻意的「只认 code」纪律）。实测 16 个码全部带 code，故按现状保留；
  这类信封若原文自述服务不可用，仍可由末位措辞判据兜住。
- 远端（SSH / 远端 server）无需额外改动：模型层代码随 server bundle 部署到远端执行，
  但远端须升级到包含本改动的 bundle 才生效。
