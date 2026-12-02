/**
 * 会话级临时上下文窗口覆盖（spec: core/spec/session-context-window-override.md）。
 *
 * 运行时全部窗口消费点（自动压缩/局部压缩/降档压缩的策略合成、每次请求的输出预算、
 * 用量事件、上下文组成）都读 `Model.properties.contextWindow`，因此覆盖的唯一落点是
 * `createRuntimeModel` 出口：换掉模型句柄的窗口属性，其余成员透传。这样"表盘分母 =
 * 压缩口径 = 请求预算口径"始终保持同一来源，不会出现两套窗口事实。
 *
 * 覆盖只活在 runtime 内存：不持久化、不进事件流、跨进程丢失；切模型（provider/model
 * 身份变化）由 `setSessionModelSelection` / `applySubmissionExecutionState` /
 * `emitModelSelected` 三处清除点幂等清空。
 */
import type { Model, ModelEvent, ModelOptions, ModelRequest } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

/** 只替换 `properties.contextWindow` 的模型句柄；其余成员全部透传到内层模型。 */
class ContextWindowOverriddenModel implements Model {
  readonly requestCapabilities?: Model["requestCapabilities"];
  readonly providerId: Model["providerId"];
  readonly modelId: Model["modelId"];
  readonly displayName?: string;
  readonly properties: Model["properties"];
  readonly optionSpecs: Model["optionSpecs"];
  readonly options: Model["options"];
  private readonly inner: Model;

  constructor(inner: Model, contextWindow: number) {
    this.inner = inner;
    this.requestCapabilities = inner.requestCapabilities;
    this.providerId = inner.providerId;
    this.modelId = inner.modelId;
    this.displayName = inner.displayName;
    this.properties = Object.freeze({ ...inner.properties, contextWindow });
    this.optionSpecs = inner.optionSpecs;
    this.options = inner.options;
  }

  bind(options?: ModelOptions): Model {
    const bound = this.inner.bind(options);
    // 重新绑定 options 不改变窗口身份；覆盖必须延续到绑定后的句柄。
    return bound === this.inner
      ? this
      : withContextWindowOverride(bound, this.properties.contextWindow);
  }

  generateText(request: ModelRequest): ReturnType<Model["generateText"]> {
    return this.inner.generateText(request);
  }

  streamText(request: ModelRequest): AsyncIterable<ModelEvent> {
    return this.inner.streamText(request);
  }
}

/** 给模型句柄套上会话窗口覆盖；调用方保证 `contextWindow` 为正整数。 */
export function withContextWindowOverride(model: Model, contextWindow: number): Model {
  return new ContextWindowOverriddenModel(model, contextWindow);
}

/**
 * 归一化覆盖值：`null`/非有限数/非正数一律视为"未覆盖"（fail-safe：宁可回到模型窗口，
 * 也不落到用户没要求过的值）；正整数向下取整。
 */
export function normalizeContextWindowOverride(tokens: number | null): number | null {
  if (tokens === null || !Number.isFinite(tokens) || tokens <= 0) {
    return null;
  }
  return Math.floor(tokens);
}

/** 应用/清除会话级临时窗口覆盖；切模型或进程重启即失效。 */
export function setContextWindowOverride(
  this: AgentRuntimeInternal,
  tokens: number | null,
): void {
  this.sessionContextWindowOverride = normalizeContextWindowOverride(tokens);
}

/**
 * 会话窗口状态：模型窗口取**未包裹**的 factory 句柄（注册表配置值），生效窗口 = 覆盖优先。
 * 命令层据此判定 noop（请求值 == 生效值）与做 UI 回显，不复制窗口解析逻辑。
 */
export function getContextWindowState(this: AgentRuntimeInternal): {
  modelWindow: number | null;
  effectiveWindow: number | null;
} {
  const override = normalizeContextWindowOverride(this.sessionContextWindowOverride ?? null);
  const selection = this.sessionModelSelection;
  let modelWindow: number | null = null;
  if (selection) {
    try {
      const model = this.modelFactory({ selection });
      const window = model.properties.contextWindow;
      modelWindow =
        typeof window === "number" && Number.isFinite(window) && window > 0
          ? Math.floor(window)
          : null;
    } catch {
      // 选择可能已随账号/目录变化失效；探测失败按"未知窗口"处理，不挡住其它读取。
      modelWindow = null;
    }
  }
  return { modelWindow, effectiveWindow: override ?? modelWindow };
}
