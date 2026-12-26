# reasoning-translation 契约

思考内容显示层翻译的 Host 侧服务。完整行为规格见 `packages/ui/spec/reasoning-translation.md`。

## 职责

- 把一段文本翻成目标语言，返回纯文本。
- 端点协议、超时、长度上限、错误分类、同文本并发去重。
- 读取服务配置（凭据 / 区域 / 自建地址）并判定「需配置」。

## 不负责

- 分段、启发式判定、译文视图与开关：都在 renderer（`packages/ui/src/v4/reasoningTranslation`）。
- 持久化译文：译文不落盘，不进会话存储，不进模型上下文。
- 凭据的加密与落盘细节：交给 `ICredentialService`。

## 接口

| 方法                                                        | 说明                                                                                                                                  |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `getCapabilities()`                                         | `available` 表示本 Host 是否有出站通道；`providers[].ready` / `missingFields` 供设置页显示「需配置」；`maxTextChars` 供 renderer 切分 |
| `translate({ requestId, text, targetLanguage, provider? })` | 失败以 `{ ok: false, code }` 返回，不抛异常                                                                                           |
| `cancel({ requestId })`                                     | 只结束本次调用方的等待，不替其它并发调用方取消                                                                                        |
| `saveProviderConfiguration({ provider, values })`           | 只写不读；空值表示保持原值                                                                                                            |
| `clearProviderConfiguration({ provider })`                  | 清除该服务全部配置，回到「需配置」                                                                                                    |

## 支持的服务

`microsoft`（默认，免 Key）/ `google` / `deepl` / `azure` / `libretranslate` /
`baidu` / `tencent` / `aliyun`。字段清单在 `packages/shared/src/reasoningTranslation.ts`，
Host 与设置页共用同一份。

凭据键名：`reasoning-translation.<provider>.<field>`，只存在 Host 的 `ICredentialService`。

## 失败码

`empty_text` / `input_too_long` / `unsupported_language` / `configuration_required` /
`rate_limited` / `timeout` / `network` / `invalid_response` / `response_too_large` /
`unavailable` / `cancelled`

`configuration_required` 在发请求之前产生（缺必填字段），或由端点 401/403 与鉴权错误码映射而来，
UI 据此引导用户去设置里补凭据。

## 不变式

- 只发文本与语言 tag，不发 sessionId、workspace、用户标识。
- 日志只记字符数、耗时、目标语言、服务与失败码，不记原文、响应正文与凭据。
- 端点失败不自动切换服务。
- 每个 provider 只做端点协议、响应解析与语言 tag 映射；超时、限额、去重、取消统一在服务层。
