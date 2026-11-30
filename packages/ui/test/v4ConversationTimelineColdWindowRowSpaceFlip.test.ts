// 冷打开行身份空间翻转（spec: apps/zcode-cli/packages/bootstrap/spec/cold-open-window-first.md §A/§B）：
// 窗口态首帧的行号在**负数空间**（纯预览），后台补全后同一订阅收到权威全序 snapshot，整份
// 替换。虚拟列表的 item key 是 turnId、行高也只按 turnId 记，rowId 从不进入坐标空间——所以
// 换行号空间本身是几何空操作。翻转只作废**位置态**（prepend 锚点基线）；turnId 键控的
// **测高缓存是内容态，跨空间继续有效**，清掉它会让未测行回落成「一屏高」（clientHeight）
// 兜底估计，整份行起点按错误高度重建——这才是「视口跳变」的真凶。
//
// 本文件刻意用**真实** @tanstack/react-virtual / virtual-core 测量链（不 mock measurement
// 数组）：mock 掉 virtualizer 就只验证了自己手写的一套算术，恰好把「测高缓存被清」这件事
// 藏起来。器具基于 v4ConversationTimelineScrollMemory.test.ts 的最小 DOM，补齐真实测量链
// 需要的 offsetWidth/offsetHeight、scrollTo、isConnected、documentElement 与 timers。
//
// 回归契约：
//   1. 翻转 commit 上，两侧都存在的 turn 行高保持翻转前的实测值（不回落成兜底估计）；
//   2. 视口顶部所在 turn 的视口内偏移在翻转前后不变；
//   3. 锚 turn 不在权威尾窗里时保持当前视口位置，不回落贴底。

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TID_V4_TIMELINE } from "@zcode/shared";
import type { ConversationRow, UserInputRow } from "@zcode/shared/zcode-protocol-v4";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import { clearChatSessionScrollMemoryForTest } from "@/lib/chatSessionScrollMemory.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import type { ConversationRowRenderContext } from "@/v4/conversationRowContext.js";
import { ConversationTimeline } from "@/v4/ConversationTimeline.js";

interface CapturedMeasurement {
  end: number;
  index: number;
  key: string;
  lane: number;
  size: number;
  start: number;
}

interface CapturedVirtualizer {
  getTotalSize: () => number;
  getVirtualItemForOffset: (offset: number) => CapturedMeasurement | null | undefined;
  getVirtualItems: () => CapturedMeasurement[];
  measurementsCache: CapturedMeasurement[];
}

const capture = vi.hoisted(() => ({ instance: null as CapturedVirtualizer | null }));
const layout = vi.hoisted(() => ({
  clientHeight: 300,
  clientWidth: 800,
  defaultRowHeight: 100,
  liveTailHeight: 0,
  rowHeights: new Map<string, number>(),
}));

// 只包一层捕获真实实例，测量链仍是 @tanstack/virtual-core 原实现。
vi.mock("@tanstack/react-virtual", async () => {
  const actual =
    await vi.importActual<typeof import("@tanstack/react-virtual")>("@tanstack/react-virtual");
  return {
    ...actual,
    useVirtualizer: (options: Parameters<typeof actual.useVirtualizer>[0]) => {
      const instance = actual.useVirtualizer(options);
      capture.instance = instance as unknown as CapturedVirtualizer;
      return instance;
    },
  };
});

vi.mock("@/v4/ConversationTurnGroup.js", async () => {
  const React = await import("react");
  return {
    ConversationTurnGroup: () => React.createElement("div"),
  };
});

vi.mock("@/v4/ConversationTurnNavigator.js", () => ({
  ConversationTurnNavigator: () => null,
}));

vi.mock("@/v4/useConversationTimelineFind.js", () => ({
  useConversationTimelineFind: () => undefined,
}));

type TestEventHandler = (event: Record<string, unknown>) => void;
type TestElement = Element & {
  __attrs: Map<string, string>;
  __listeners: Map<string, TestEventHandler[]>;
  childNodes: TestElement[];
  parentNode: TestElement | null;
  scrollTo: (options: { behavior?: string; top?: number }) => void;
  scrollTop: number;
};

let nextFrameId = 1;
const animationFrames = new Map<number, FrameRequestCallback>();
const scheduledMicrotasks: Array<() => void> = [];
const nativeQueueMicrotask = globalThis.queueMicrotask;
let mountedRoot: Root | null = null;
let nextTimerId = 1;
const pendingTimers = new Map<number, () => void>();

/** 行元素的行高由 turnId 决定（测高回调读 getBoundingClientRect().height）。 */
function elementHeight(element: TestElement): number {
  const turnId = element.__attrs.get("data-turn-id");
  if (turnId === undefined) return layout.clientHeight;
  return layout.rowHeights.get(turnId) ?? layout.defaultRowHeight;
}

/** 滚动容器内容高度 = 虚拟历史区高度 + 位于其后的 live tail（浏览器里由 DOM 撑出来）。 */
function contentHeight(): number {
  return Math.max((capture.instance?.getTotalSize() ?? 0) + layout.liveTailHeight, 0);
}

function maxScrollTop(): number {
  return Math.max(contentHeight() - layout.clientHeight, 0);
}

function createMinimalElement(ownerDocument: Document, tagName = "div"): TestElement {
  let scrollTop = 0;
  const element = {
    __attrs: new Map<string, string>(),
    __listeners: new Map<string, TestEventHandler[]>(),
    addEventListener: (type: string, handler: TestEventHandler) => {
      element.__listeners.set(type, [...(element.__listeners.get(type) ?? []), handler]);
    },
    appendChild: (child: TestElement) => {
      child.parentNode = element as unknown as TestElement;
      element.childNodes.push(child);
      return child;
    },
    childNodes: [] as TestElement[],
    dispatchEvent: (event: Event) => {
      const forwardedEvent = {
        bubbles: event.bubbles,
        cancelBubble: event.cancelBubble,
        currentTarget: element,
        defaultPrevented: event.defaultPrevented,
        preventDefault: () => event.preventDefault(),
        stopPropagation: () => event.stopPropagation(),
        target: element,
        timeStamp: event.timeStamp,
        type: event.type,
      };
      for (const handler of element.__listeners.get(event.type) ?? []) {
        handler(forwardedEvent);
      }
      return !event.defaultPrevented;
    },
    getBoundingClientRect: () => {
      const height = elementHeight(element as unknown as TestElement);
      return {
        bottom: height,
        height,
        left: 0,
        right: layout.clientWidth,
        top: 0,
        width: layout.clientWidth,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      };
    },
    getAttribute: (name: string) => element.__attrs.get(name) ?? null,
    insertBefore: (child: TestElement, beforeChild?: TestElement | null) => {
      child.parentNode = element as unknown as TestElement;
      const index = beforeChild ? element.childNodes.indexOf(beforeChild) : -1;
      if (index >= 0) element.childNodes.splice(index, 0, child);
      else element.childNodes.push(child);
      return child;
    },
    nodeName: tagName.toUpperCase(),
    nodeType: 1,
    ownerDocument,
    parentNode: null as TestElement | null,
    querySelector: () => null,
    querySelectorAll: (selector: string) => {
      if (selector === ":scope > [data-index]") {
        return element.childNodes.filter((child) => child.getAttribute("data-index") !== null);
      }
      return [];
    },
    removeAttribute: (name: string) => element.__attrs.delete(name),
    removeChild: (child: TestElement) => {
      element.childNodes = element.childNodes.filter((item) => item !== child);
      child.parentNode = null;
      return child;
    },
    removeEventListener: (type: string, handler: TestEventHandler) => {
      element.__listeners.set(
        type,
        (element.__listeners.get(type) ?? []).filter((item) => item !== handler),
      );
    },
    scrollTo: (options: { behavior?: string; top?: number }) => {
      // 浏览器里程序化滚动同样会派发 scroll 事件；virtual-core 的 offset observer
      // 靠它把 scrollOffset 拉回真实值，否则后续 resizeItem 会按陈旧 offset 补偿。
      element.scrollTop = options?.top ?? 0;
      element.dispatchEvent(new Event("scroll"));
    },
    setAttribute: (name: string, value: string) => {
      element.__attrs.set(name, String(value));
    },
    style: {},
    tagName: tagName.toUpperCase(),
  };
  Object.defineProperties(element, {
    clientHeight: { get: () => elementHeight(element as unknown as TestElement) },
    clientWidth: { get: () => layout.clientWidth },
    isConnected: { get: () => true },
    offsetHeight: { get: () => elementHeight(element as unknown as TestElement) },
    offsetWidth: { get: () => layout.clientWidth },
    scrollHeight: { get: () => Math.max(contentHeight(), layout.clientHeight) },
    scrollTop: {
      get: () => Math.min(Math.max(scrollTop, 0), maxScrollTop()),
      set: (value: number) => {
        // 与浏览器一致：赋值与内容收缩都按当前内容高度钳制。
        scrollTop = Math.min(Math.max(Number(value) || 0, 0), maxScrollTop());
      },
    },
  });
  return element as unknown as TestElement;
}

function installMinimalDom(): TestElement {
  const documentMock = {
    addEventListener: () => {},
    createElement: (tagName: string) =>
      createMinimalElement(documentMock as unknown as Document, tagName),
    createElementNS: (_namespace: string, tagName: string) =>
      createMinimalElement(documentMock as unknown as Document, tagName),
    createTextNode: (nodeValue: string) => ({
      nodeType: 3,
      nodeValue,
      ownerDocument: documentMock,
      parentNode: null,
    }),
    documentElement: null as unknown,
    nodeType: 9,
    removeEventListener: () => {},
  } as unknown as Document & { defaultView?: unknown };
  documentMock.documentElement = createMinimalElement(documentMock, "html");
  // 刻意不提供 onscrollend：virtual-core 才会走 debounce 收口 isScrolling，
  // 测高门禁（!isScrolling）因此需要 set/clearTimeout 与显式 flush。
  const windowMock = {
    addEventListener: () => {},
    cancelAnimationFrame: (frameId: number) => animationFrames.delete(frameId),
    clearInterval: () => {},
    clearTimeout: (timerId: number) => {
      pendingTimers.delete(timerId);
    },
    document: documentMock,
    HTMLElement: function HTMLElement() {},
    HTMLIFrameElement: function HTMLIFrameElement() {},
    Node: function Node() {},
    queueMicrotask: (callback: () => void) => scheduledMicrotasks.push(callback),
    removeEventListener: () => {},
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      const frameId = nextFrameId;
      nextFrameId += 1;
      animationFrames.set(frameId, callback);
      return frameId;
    },
    setInterval: () => 0,
    setTimeout: (callback: () => void) => {
      const timerId = nextTimerId;
      nextTimerId += 1;
      pendingTimers.set(timerId, callback);
      return timerId;
    },
  };
  documentMock.defaultView = windowMock;
  Object.assign(globalThis, {
    document: documentMock,
    HTMLElement: windowMock.HTMLElement,
    HTMLIFrameElement: windowMock.HTMLIFrameElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    Node: windowMock.Node,
    queueMicrotask: windowMock.queueMicrotask,
    window: windowMock,
  });
  return createMinimalElement(documentMock, "div");
}

function findByTestId(node: TestElement, testId: string): TestElement | null {
  if (node.getAttribute("data-testid") === testId) return node;
  for (const child of node.childNodes) {
    if (child.nodeType !== 1) continue;
    const match = findByTestId(child, testId);
    if (match) return match;
  }
  return null;
}

function flushAnimationFrame(): void {
  const frameIds = [...animationFrames.keys()];
  for (const frameId of frameIds) {
    const callback = animationFrames.get(frameId);
    if (!callback) continue;
    animationFrames.delete(frameId);
    callback(0);
  }
}

function flushScheduledMicrotasks(): void {
  while (scheduledMicrotasks.length > 0) {
    scheduledMicrotasks.shift()?.();
  }
}

/** 一次性放掉 pending 的 debounce 定时器（scroll 收口 isScrolling）。 */
function flushTimers(): void {
  const callbacks = [...pendingTimers.values()];
  pendingTimers.clear();
  for (const callback of callbacks) callback();
}

/** 每轮 act 结束后 React 会冲刷 commit；多跑几轮让「估高 → 测高 → 重排」收敛。 */
function settle(rounds = 6): void {
  for (let round = 0; round < rounds; round += 1) {
    act(() => {
      flushAnimationFrame();
      flushTimers();
      flushScheduledMicrotasks();
    });
  }
}

function dispatchScroll(element: TestElement): void {
  element.dispatchEvent(new Event("scroll"));
}

/** React 把 wheel 委托在根容器上：沿父链把捕获/冒泡监听都喂一遍，等价真实捕获。 */
function dispatchWheel(element: TestElement, deltaY: number): void {
  const event = {
    bubbles: true,
    cancelBubble: false,
    currentTarget: element,
    defaultPrevented: false,
    deltaMode: 0,
    deltaX: 0,
    deltaY,
    preventDefault: () => {},
    stopPropagation: () => {},
    target: element,
    timeStamp: Date.now(),
    type: "wheel",
  };
  const path: TestElement[] = [];
  let current: TestElement | null = element;
  while (current) {
    path.push(current);
    current = current.parentNode;
  }
  for (const currentTarget of path.reverse()) {
    event.currentTarget = currentTarget;
    for (const handler of currentTarget.__listeners.get("wheel") ?? []) handler(event);
  }
  for (const currentTarget of path) {
    event.currentTarget = currentTarget;
    for (const handler of currentTarget.__listeners.get("wheel") ?? []) handler(event);
  }
}

function userInputRow(rowId: number): UserInputRow {
  return {
    rowId,
    turnId: `turn-${rowId}`,
    createdAt: 1_700_000_000_000 + rowId,
    createdAtSeq: rowId,
    kind: "userInput",
    origin: "realUser",
    text: `message ${rowId}`,
    attachments: [],
  };
}

function turnRow(rowId: number, turnId: string): UserInputRow {
  return { ...userInputRow(1), rowId, turnId, createdAtSeq: rowId, text: `message ${rowId}` };
}

const rowContext: ConversationRowRenderContext = {
  codePreviewSettings: DEFAULT_CODE_PREVIEW_SETTINGS,
  sessionId: "session-1",
  theme: "system",
  workspacePath: "/workspace",
};

function renderTimeline(
  root: Root,
  sessionKey: string,
  scrollMemoryKey: string | null,
  rows: readonly ConversationRow[],
): void {
  root.render(
    createElement(
      ZCodeIntlProvider,
      { initialLocale: "zh-CN" },
      createElement(ConversationTimeline, {
        rows,
        totalCount: rows.length,
        sessionKey,
        scrollMemoryKey,
        rowContext,
      }),
    ),
  );
}

const KEY = "workspace::pane:a::session:cold";

/** 视口顶部所在 unit 的 turn key 与视口内偏移（负值 = 该行起点在视口顶之上）。 */
function viewportAnchor(timeline: TestElement): { key: string; offset: number } | null {
  const instance = capture.instance;
  if (!instance) return null;
  const item = instance.getVirtualItemForOffset(timeline.scrollTop);
  return item ? { key: String(item.key), offset: item.start - timeline.scrollTop } : null;
}

/** 读某个 turn 在当前（强制重算后的）坐标空间里的行高。 */
function rowSize(turnId: string): number | undefined {
  const instance = capture.instance;
  if (!instance) return undefined;
  // getVirtualItems() 会触发 getMeasurements()，读到的才是本 commit 的起点与行高。
  instance.getVirtualItems();
  return instance.measurementsCache.find((measurement) => measurement.key === turnId)?.size;
}

const ROW_HEIGHTS: Record<string, number> = {
  "turn-e1": 100,
  "turn-e2": 120,
};

const LONG_TURN_COUNT = 20;
const LONG_TURN_HEIGHT = 200;

/** 窗口态：LONG_TURN_COUNT 个 turn 的负数行号（纯预览空间）；最后一个 turn 作为 live tail。 */
const ROWS_WINDOW = Array.from({ length: LONG_TURN_COUNT }, (_, index) =>
  turnRow(-1_000_000 + index * 1_000, `turn-w${index}`),
);
/** 权威态：同一批 turn 换成全序行号，前面多两个更早的 turn（行起点因此整体下移）。 */
const ROWS_AUTHORITATIVE = [
  turnRow(11, "turn-e1"),
  turnRow(12, "turn-e2"),
  ...Array.from({ length: LONG_TURN_COUNT }, (_, index) =>
    turnRow(1_000 + index, `turn-w${index}`),
  ),
];
/** 权威尾窗整体位移、锚 turn 缺席的场景（内容仍高于一屏，才有「原地不动」可言）。 */
const ROWS_WITHOUT_ANCHOR = Array.from({ length: LONG_TURN_COUNT }, (_, index) =>
  turnRow(2_000 + index, `turn-x${index}`),
);

beforeEach(() => {
  clearChatSessionScrollMemoryForTest();
  layout.clientHeight = 300;
  layout.clientWidth = 800;
  layout.defaultRowHeight = LONG_TURN_HEIGHT;
  layout.liveTailHeight = 0;
  layout.rowHeights.clear();
  for (const [turnId, height] of Object.entries(ROW_HEIGHTS)) {
    layout.rowHeights.set(turnId, height);
  }
  capture.instance = null;
  nextFrameId = 1;
  nextTimerId = 1;
  animationFrames.clear();
  pendingTimers.clear();
  scheduledMicrotasks.length = 0;
});

afterEach(() => {
  act(() => {
    flushScheduledMicrotasks();
    mountedRoot?.unmount();
    flushScheduledMicrotasks();
  });
  mountedRoot = null;
  animationFrames.clear();
  pendingTimers.clear();
  scheduledMicrotasks.length = 0;
  globalThis.queueMicrotask = nativeQueueMicrotask;
  delete (globalThis as { document?: unknown }).document;
  delete (globalThis as { window?: unknown }).window;
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown }).IS_REACT_ACT_ENVIRONMENT;
});

describe("冷打开行身份空间翻转（窗口态 → 权威态）", () => {
  /** 打开窗口态会话，滚过整段历史把各行测出来，再停在离底阅读位置（turn-w12）。 */
  function mountWindowStateWithUserScroll() {
    const container = installMinimalDom();
    mountedRoot = createRoot(container);
    act(() => renderTimeline(mountedRoot!, "session-cold", KEY, ROWS_WINDOW));
    settle();
    const timeline = findByTestId(container, TID_V4_TIMELINE)!;
    expect(timeline).not.toBeNull();

    // 逐段滚过：每段都真实测高，离开视口后尺寸留在 turnId 键控的测高缓存里。
    for (const top of [0, 400, 800, 1_200, 1_600, 2_000, 2_400]) {
      act(() => {
        dispatchWheel(timeline, top === 0 ? 120 : -60);
        timeline.scrollTop = top;
        dispatchScroll(timeline);
      });
      settle(3);
    }
    expect(timeline.getAttribute("data-following")).toBe("false");

    const anchor = viewportAnchor(timeline);
    expect(anchor).not.toBeNull();
    // 翻转前：远处（已离开视口）的 turn 也已经用实测高度排好，不是「一屏高」兜底估计。
    expect(rowSize("turn-w0")).toBe(LONG_TURN_HEIGHT);
    expect(rowSize("turn-w5")).toBe(LONG_TURN_HEIGHT);
    return { container, timeline, anchor: anchor! };
  }

  it("翻转不重建行起点：共享 turn 的行高与视口锚点偏移保持不变", () => {
    const { timeline, anchor } = mountWindowStateWithUserScroll();

    act(() => renderTimeline(mountedRoot!, "session-cold", KEY, ROWS_AUTHORITATIVE));
    settle();

    // 内容态保留：两侧都在、但此刻不在视口里的 turn，行高仍是实测值。清掉测高缓存
    // 会让它们回落成 clientHeight（300）这类「一屏高」估计，整份行起点按错误高度重建。
    expect(rowSize("turn-w0")).toBe(LONG_TURN_HEIGHT);
    expect(rowSize("turn-w5")).toBe(LONG_TURN_HEIGHT);
    expect(rowSize("turn-w8")).toBe(LONG_TURN_HEIGHT);

    // 位置态重锚定：视口顶部仍是翻转前那一轮，视口内偏移不变。
    const flipped = viewportAnchor(timeline);
    expect(flipped).not.toBeNull();
    expect(flipped!.key).toBe(anchor.key);
    expect(Math.abs(flipped!.offset - anchor.offset)).toBeLessThanOrEqual(1);
    expect(timeline.getAttribute("data-following")).toBe("false");
  });

  it("锚 turn 不在权威尾窗里：保持当前视口位置，不回落贴底", () => {
    const { timeline } = mountWindowStateWithUserScroll();
    expect(timeline.scrollTop).toBeGreaterThan(0);

    act(() => renderTimeline(mountedRoot!, "session-cold", KEY, ROWS_WITHOUT_ANCHOR));
    settle();

    // 贴底会把用户从阅读位置甩到会话末尾，是一次巨幅跳变；这里必须留在原位，
    // 且不能把滚动权交回「跟随」（回落贴底伴随 commitFollowing(true)）。
    expect(capture.instance!.getTotalSize()).toBeGreaterThan(layout.clientHeight);
    expect(timeline.getAttribute("data-following")).toBe("false");
    expect(timeline.scrollTop).toBeLessThan(maxScrollTop());
  });

  it("内容高度瞬时空一帧再恢复：不得把阅读位置留在第一条消息", () => {
    const { timeline } = mountWindowStateWithUserScroll();
    const before = timeline.scrollTop;
    expect(before).toBeGreaterThan(0);

    // 行窗口瞬时空一帧（投影交接/编辑重发会短暂走到 rows=[]）：可滚动范围归零，
    // 浏览器把 scrollTop 夹到 0，并派发一次「落点在尽头」的 scroll 事件。
    act(() => renderTimeline(mountedRoot!, "session-cold", KEY, []));
    settle();
    act(() => dispatchScroll(timeline));

    // 行回来：必须按 turnId 锚点把视口找回原阅读位置，而不是停在第一条消息；
    // 夹取也不能被误判成用户上滚而解除跟随或写进滚动记忆。
    act(() => renderTimeline(mountedRoot!, "session-cold", KEY, ROWS_WINDOW));
    settle();

    expect(timeline.getAttribute("data-following")).toBe("false");
    expect(timeline.scrollTop).toBeGreaterThan(0);
    expect(Math.abs(timeline.scrollTop - before)).toBeLessThanOrEqual(2);
  });
});
