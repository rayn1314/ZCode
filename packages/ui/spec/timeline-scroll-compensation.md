# v4 时间线虚拟滚动补偿与前插锚定（spec）

涉及包：`packages/ui`（主责）。上游语义见
`apps/zcode-cli/packages/bootstrap/spec/cold-open-window-first.md` §A/§B。

## 背景与问题

自建版切换会话后自动吸底属正常，但用户「首次轻微上滑」时概率性出现幅度异常的
「跳到很上面」，随后自行收敛。根因两处，都在虚拟滚动的滚动补偿上：

1. **测高补偿谓词漏掉跨视口顶边的行**。
   `@tanstack/virtual-core` 的默认谓词是 `item.start < scrollOffset`，判定标准是
   「行起点在视口顶之上」，天然包含正跨过视口顶边的行；本仓库历史实现
   `shouldAdjustVirtualizerForItemSizeChange` 用的是 `itemEnd <= scrollTop`，只补偿
   「整行完全在视口上方」的行。跨顶边行的高度变化会把其下方内容整体推移 Δ，视口
   显示更早内容——即用户看到的跳变，幅度 = Δ。
   暴露链：切换会话 → `heightCache.clear()` + `virtualizer.measure()` 全行回落 72px
   估算高度重测 → following=true 时每次 commit 贴底掩盖抖动 → 首次上滑时 wheel
   capture 立即 `commitFollowing(false)` → 此后所有跨顶边行的测高（含内容异步就绪
   的二次收敛）不再被掩盖 → 概率大、幅度大；收敛完成后「之后正常」。

2. **前插平移量是增量式，会重复计入同帧测高增量**。
   历史实现用 `nextTotalSize - prevTotalSize` 计算 loadOlder 前插后的
   `scrollTop += delta`。若前插 commit 同帧已有测高落地（ref 回调同步测高或 RO 先行
   交付），该测高增量既进了 totalSize 差值，又已被 virtualizer 逐行补偿，平移量被
   重复计入，方向为「显示更晚内容」，与主诉方向相反但仍是真实缺陷。

3. **行身份空间翻转把内容态误当位置态作废**（冷打开首帧 → 后台补全）。
   冷打开先下发尾部窗口预览（行号在负数空间），后台补全完成后同一订阅收到权威全序
   snapshot，整份替换（上游语义见 cold-open-window-first §A）。行号空间换了一轮，
   客户端若按「空间全变了」的直觉把**测高缓存也清掉**，未测行的高度会从真实值回落成
   「一屏高」的兜底估计，整份行起点按错误高度重建；随后按旧 `measurementsCache` 算出的
   scrollTop 落在**另一个坐标空间**里，视口直接落到别的内容上（幅度可达成千像素级）。

## 设计决策

- **测高补偿谓词对齐 tanstack 默认语义**：`itemStart < scrollTop`（含跨视口顶边行）。
  保留仓库自定义的三个开关（following / suppressAdjustment / contentWidthChanging），
  它们表达「此刻不应补偿」的产品语义，优先于几何判定。
- **前插恢复改为绝对目标而非增量**：
  `scrollTop' = next.start - previous.offsetTop`，其中
  `offsetTop = 锚 unit 记录时刻的 measurement.start - 当时的 scrollTop`。
  绝对目标始终对齐「锚 unit 的当前 start」：同帧测高无论先于还是后于平移落地，
  该增量都只计入一次。
- **锚 = 上一 commit 末的窗口首 unit**（`{ key, offsetTop, start }`，`PrependVirtualAnchor`）。
  前插判定 = 该锚在 `measurementsCache` 中的 index > 0（确有更早内容插到它前面）；
  锚不存在（-1）或仍居首（0）都不平移。
- **精确路径优先**：loadOlder 触发瞬间在 `handleScroll` 保存的锚（视口偏移更贴近
  用户触发时刻）优先；无精确锚时回落到 commit 末基线。两条路径共用同一恢复函数
  `prependVirtualAnchorAdjustment`，旧 `prependScrollAdjustment` / `PrependAnchorInput`
  已删除。
- **行身份空间翻转只作废位置态**。虚拟列表的 item key 是 **turnId**（不是 rowId），
  而 virtualizer 的几何只由「行数 / paddingStart / scrollMargin / getItemKey / lanes /
  每行高度」决定，**rowId 从不进入坐标空间**。所以行号换空间**不改变任何一行的几何**：
  - 必须作废：**位置态**——prepend 锚点基线、`virtualizer.measurementsCache`
    （上一次算出的行起点）。
  - 必须保留：**内容态**——turnId 键控的测高缓存（`TimelineRowHeightCache`）。
    测高回答「这轮正文有多高」，与行号无关，跨空间继续有效。
  - 重锚定必须读**翻转后新算出来的** measurement。`virtualizer.measure()` 换掉
    `itemSizeCache`，而 `getMeasurements` 的 memo 依赖正是这个 Map 的引用（不是行数），
    所以 memo 会失效；但 `measurementsCache` 只有在下一次调用 `getMeasurements()` 时才会
    被重写，此刻仍是上一次算出的行起点（行号空间与 turn 集合都可能已经变了）。必须先强制
    重算（`getVirtualItems()` / `getVirtualItemForOffset()` 都会触发 `getMeasurements()`）
    再读锚点 `start`。
  - 锚 turn 在新列表里缺席时**保持当前视口位置**，不回落贴底——贴底是从阅读位置到
    会话末尾的一次巨幅跳变，比「位置略有偏移」更糟。

### 内容高度塌陷：浏览器夹取 + 阅读锚点保持

`overflow-anchor: none` 关掉了浏览器原生滚动锚定，前插补偿只覆盖「上方插入行」。
内容整体变矮时（行窗口瞬时空、编辑投影交接、`totalSize` 收紧），可滚动范围会缩小，
浏览器**静默**把 `scrollTop` 夹到新的最大值——极端情况是 0，视口直接落到第一条消息。
代码里有三个配合点：

1. **夹取不是用户上滚**（`isContentShrinkClamp`）：scroll 事件的落点恰好等于新的
   `maxScrollTop`，且上一笔已入账位置比它还深。真实用户上滚不会满足第二条。夹取按
   `layout` 处理：不改变 following、不写滚动记忆、不用夹取后的落点覆盖几何基线。
   该判定**优先于滚轮/触控板意图的 1.2s TTL**——那个 TTL 恰好覆盖「用户翻几下、
   几秒内补全落地」的真实场景。
2. **行清空不等于 rewind**：`rowCount === 0` 的「重置为跟随」兜底在已有待恢复锚点
   时跳过，否则恢复提交会先贴底、把刚记住的位置冲掉。
3. **阅读锚点保持**：已解除跟随（`!following`）、无触摸/滚动条拖拽、无会话恢复接管时，
   记住被夹取前的 turnId 与视口内偏移（未跟随时的 turnId 跨行号空间稳定），等该 turn
   的 measurement 重新可表示后写回 `start - offsetTop`；锚 turn 已不在窗口（rewind
   删掉了它）则放弃保持，交回常规逻辑。用户一旦真实滚动，`handleScroll` 清空待恢复。

## 行为

- 用户滚动权不变：只有真实用户滚动输入改变 following；测高补偿与前插平移只更新
  几何账目（`lastObservedScrollTopRef`、布局 guard、观察者通知照旧入账）。
- 会话切换后自动吸底不变；首次上滑时跨视口顶边的测高不再推移视口内容。
- loadOlder 前插时，锚 unit 的视口偏移在 commit 前后保持一致（绘制前完成，无闪动）。
- 行身份空间翻转时，用户在窗口态里读到的位置在补全后保持不变（同一锚 turn 的
  视口内偏移不变），既不跳到别处，也不被甩到会话末尾。
- following=true 时兜底前插路径跳过：前插与「用户想待在底部」无关，且基线可能记录
  于贴底动作之前，跳过可避免用陈旧视口偏移做无谓平移；贴底 effect 收尾。

## 所有权与不变式

- 唯一所有者：`ConversationTimeline`。following 状态机在 `timelineScrollAnchor.ts`
  纯函数，几何基线在组件 `prependAnchorRef` / `pendingPrependVirtualAnchorRef`。
- 不变式 1：跨视口顶边（含整行在上方）的行高变化必须等量补偿 scrollTop。
- 不变式 2：锚 unit 的视口偏移 `start - scrollTop` 在前插 commit 前后不得变化；
  **行身份空间翻转 commit** 同属此类（锚 unit 用 turnId 标识，跨空间稳定）。
- 不变式 3：测高补偿判定与平移不得改变 following（滚动权只属于用户输入）。
- 不变式 4：行身份空间翻转不改变任何一行的几何（rowId 不进入坐标空间）；
  翻转只作废位置态，保留内容态（测高缓存）。
- 不变式 5：内容变矮导致的 scrollTop 夹取不得被当成用户滚动；解除跟随的阅读位置
  在内容恢复后按 turnId 恢复（只有用户真实滚动能取消）。

## 失败语义

- 锚 key 不一致、锚不在 `measurementsCache`、任一数值非有限、无滚动容器、
  `pendingDetachedScrollRestoreRef` 拥有当前 commit 的坐标系 → 不平移（返回 null），
  交由底部锚定/滚动记忆恢复逻辑处理。
- 行身份空间翻转时锚 turn 在新列表缺席 → 保持当前视口位置（不跳）；不回落贴底。
- 内容塌陷后被夹取的落点不再写入 `lastObservedScrollTopRef` / 滚动记忆；锚点在内容
  恢复到可表示后才写回，期间位置停在当前可滚动尽头（不做负数/越界写入）。
- 会话切换时重置基线（unit key 跨会话可重复），禁止跨会话误判为前插。
  会话切换**才**清测高缓存（turnId 跨会话不保证唯一）；行身份空间翻转不清。

## 迁移边界

- 仅 v4 `ConversationTimeline` 的滚动补偿；`ModelTrajectoryTimeline` 的
  `shouldAdjustScrollPositionOnItemSizeChange` 独立实现，不受影响。
- 无协议、持久化与跨包接口变更；高度缓存（`TimelineRowHeightCache`）的键与淘汰策略
  不变，只是不再在行身份空间翻转时被清空。
