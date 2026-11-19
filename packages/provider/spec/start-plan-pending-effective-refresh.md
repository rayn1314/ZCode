# Start Plan 待生效到点自动刷新

涉及包：`provider`（主责）、`services`（消费方，无需改动）。

## 背景与问题

Start Plan 的账号可用性来自 `billing/balance` 查询。套餐在 `effective_at` 之前返回
`status: "pending"`（`effectiveAt` 为 Unix 秒），之后服务端才创建额度桶并把模型写进白名单。

`AccountProviderService` 没有 TTL、没有定时器，刷新只由外部事件驱动（启动、配置写入、
凭据变化、provisioning、手动刷新）。因此：

- 套餐到点后，本机 Host 与远端 server 的账号快照都停留在到点前的 `pending`，直到下一次
  外部触发。
- 远端环境（SSH/WSL server）收不到本机设置页的「刷新」——该刷新只作用于本机 Host 的
  `ProviderRuntime`。用户表现为：设置页能刷新出新模型，聊天输入框的模型列表必须重启客户端
  （重连触发 provisioning initialSync）才出现套餐。

## 设计决策

把「到点重查」放到账号事实的所有者 `AccountProviderService` 内部，而不是 UI：

- 本机 Host 与远端 server 共用同一份服务实现，各环境在自己的进程里到点重查自己的账号，
  天然覆盖远端，不需要跨环境路由。
- 快照更新经既有 `onDidChange` → Registry → `IModelSelectionService` 事件链推给 UI，
  聊天输入框与设置页共享同一条链路，无需新增订阅。
- 不在 UI 层排定时器：设置页不常驻，聊天侧的模型目录不持有排期数据，在 UI 层做必然漏场景。

## 行为

1. 每发布一份新的账号快照（`#runRefreshLoop` 中 `#snapshot = latest`）后，扫描
   `snapshot.states`：
   - 取 `availability === "pending"` 且 `effectiveAt` 为正数的状态；
   - 若存在，按最小 `effectiveAt` 排一个定时器，触发时执行一次 `refresh("scheduled-effective")`；
   - 若不存在，清除现有定时器。
2. 到点时刻按秒精度处理：延迟 = `effectiveAt * 1000 - Date.now() + 1000`，避免早于服务端
   生效边界触发。
3. 定时器延迟超过 `2^31 - 1` ms（约 24.8 天）时分段唤醒，醒来看当前快照重排。
4. 快照 revision 未变化（`latest.revision === revision`）时不重排，保留已排的定时器。
5. 定时器 `unref()`（若运行环境支持），不让它影响进程退出，也不阻塞测试进程退出。

## 所有权与不变式

- 排期数据仍只存在于 `AccountProviderState.effectiveAt`（resolver 已有字段），本服务不新增
  第二份状态、不持久化。
- 本服务仍是账号快照的唯一发布者；定时器只触发一次普通 `refresh`，与外部触发的刷新走同一
  条 `#requestRefresh` → `#runRefreshLoop` 路径，幂等边界不变。
- 自动刷新失败走既有 `onDidRefreshError` 与 last-known-good 语义，不吞错、不发布新状态。

## 失败语义

- 刷新失败：错误经 `onDidRefreshError` 发布，快照保留 last-known-good；失败不发布新快照，
  排期不会自动重来，因此在定时器内部按固定间隔（60 秒）做**有界重试**，最多 3 次，成功即停。
  超过上限后留给下一次外部事件或进程重启重新判定。
- 到点后服务端仍未建桶：resolver 不再返回 `pending`（`effectiveAt` 已不在未来），自动排期
  结束；UI 进入既有「到点未同步」形态，由用户手动刷新兜底。本方案不做无界重试。
- 进程重启：启动时的首次 resolve 若仍在排期内会重新排期；已过点则直接得到到点后的结果。

## 迁移边界

- 不改变 pending 状态下 `builtinModelIds` 清空的既有语义。
- 不改变设置页「刷新权益」按钮及手工刷新路径。
- 无数据迁移、无协议变更。
