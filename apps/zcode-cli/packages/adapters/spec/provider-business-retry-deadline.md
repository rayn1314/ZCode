# 中转站「上游重试窗口耗尽」业务码改为可重试

涉及包：`adapters`（本 spec 主责）。

## 背景与问题

部分 OpenAI-compatible 中转站把「向上游渠道转发后，等上游恢复等到自己的重试窗口耗尽」包装成业务码，
用 **HTTP 200** 从 SSE body 里返回：

```json
{
  "error": {
    "code": "daycard_retry_deadline",
    "message": "等待上游恢复超时，请稍后重试",
    "type": "upstream_timeout"
  }
}
```

实测（2026-11-06，`new-provider-16` 咸鱼站，CLI 日志 `turn.failed`）：分类结果为
`reason=unknown, retryable=false, responseStatus=200`，主对话在 `attempt:1` 即终止整轮，用户必须手动重发。

根因在 `getProviderBusinessCodeMapping`：该码不在 `PROVIDER_BUSINESS_CODE_MAPPINGS` 里，分类器落到
`classifyProviderBusinessFailure` 末尾的兜底分支（HTTP 200 既不是 4xx/429 也不是 5xx），
统一记成 unknown + 不可重试。这个兜底本身是刻意设计（防止确定性坏错误死循环重试），
问题只在于「这个码的语义其实是瞬态的」没有被登记。

## 设计决策

1. **按语义家族识别，而不是逐个站点登记。** 这类业务码命名固定为 `<池名>_retry_deadline`，
   前缀是站点自己的路由池（`daycard`/`monthlycard`…），后缀 `_retry_deadline` 才表达语义：
   上游瞬断、重试窗口耗尽。因此在 `getProviderBusinessCodeMapping` 里加后缀匹配，
   换一个中转站不必再补一行登记。
2. **映射为可重试的超时**（`model_request_timeout` / `timeout` / `retryReason=timeout`）：
   与既有的 `isRetryableProviderBusinessTimeoutFailure`（provider 业务错误里包着传输层超时）保持同一归类，
   遥测归因同样落 `network`，与现状一致。
3. **只动「未收录兜底」这一条路径**：显式登记表优先命中，命中即返回原映射；后缀匹配只在查不到时生效，
   不给已登记码带来任何行为变化。

## 行为

- `code` 以 `_retry_deadline` 结尾（大小写不敏感）的业务错误 → `retryable: true`，
  由既有 attempt 循环按退避重试（主对话 `maxAttempts=11`），不再一次失败就终止整轮。
- HTTP 200 只作传输层状态，不写进分类结果的 `statusCode`（沿用 `normalizeHttpFailureStatus` 现状）。
- 其它未登记业务码 → 行为完全不变（unknown + 不可重试）。
- 已发出可见输出的流不会重放：沿用 `canRetryStreamFailure` 里
  「`emittedRetryBoundaryEvent` 后绝不重发，交给 core 的 stream recovery」既有守卫。

## 失败语义

- 重试耗尽后仍按既有链路报错，错误文案保留 provider 原文（映射未覆写 `message`）。
- 中转站持续返回该码时，主对话在 `maxAttempts` 内耗尽并终止本轮；workflow 流量走
  `resolveWorkflowModelFailurePolicy`，该 reason 不在 stop 集合里，因此保持内重试、
  由 stall 通知兜底——与 5xx / 传输层超时同档。

## 迁移边界

- 不改 `ProviderBusinessError` 结构、不改分类器其余分支、不改重试预算。
- 若将来发现某个 `*_retry_deadline` 码其实表达终止语义（例如账号被封），要把它显式登记进
  `PROVIDER_BUSINESS_CODE_MAPPINGS` 覆盖后缀匹配——显式表优先。
- 远端（SSH / 远端 server）场景无需额外改动：模型层代码随 server bundle 部署到远端执行，
  重试发生在远端进程内；但远端须升级到包含本改动的 bundle 才生效。
