import { assertValidAutomationScheduleRule } from "#src/session/automationCronValidation.js";
export { InvalidAutomationScheduleRuleError } from "#src/session/automationErrors.js";
import type {
  ProjectExecutionSnapshot,
  ZCodeAutomation,
  ZCodeAutomationCreateParams,
  ZCodeAutomationRun,
  ZCodeAutomationUpdateParams,
} from "@zcode/shared";
import { remoteHostIdFromWorkspaceIdentity, resolveWorkspaceKey } from "@zcode/shared";
import { AutomationRepo } from "#src/session/automationRepo.js";
import {
  assertValidAutomationIntervalCarrier,
  forceIntervalCarrierRecurring,
} from "#src/session/automationIntervalCarrier.js";
export { InvalidAutomationIntervalCarrierError } from "#src/session/automationIntervalCarrier.js";
import {
  buildIntervalScheduleRule,
  buildRelativeDelaySchedule,
  computeInitialAutomationNextRunAt,
  computeAutomationNextRunAt,
  inferMinuteIntervalScheduleRule,
  isValidCronExpr,
  scheduleRuleDefinition,
} from "#src/session/automationCron.js";

/** 写/单查操作的 workspace 归属；用于跨 workspace 隔离校验。 */
export interface AutomationWorkspaceScope {
  workspacePath: string;
  workspaceIdentity?: string;
}

/** 创建时解析项目执行快照的目标上下文。 */
export interface PrepareProjectExecutionTarget {
  /** 行目标的 workspace 身份；远端 projectId 必须用它确定所属 Host。 */
  workspaceIdentity?: string;
}

/**
 * automation 目标项目的 Host 归属：`projectId` 只在**它所属 Host 的项目表**里有意义。
 * 远端身份统一交给 `remoteHostIdFromWorkspaceIdentity` 解析，禁止在本机表里兜底解析，
 * 也不手写 identity 字符串切分（Workspace Identity 约束）。
 */
export function resolveAutomationProjectHostId(params: {
  workspaceIdentity?: string | null;
  /** 当前服务所属的 Host；缺省 `local`。 */
  ownerHostId?: string | null;
}): string {
  const ownerHostId = params.ownerHostId?.trim() || "local";
  const workspaceIdentity = params.workspaceIdentity?.trim();
  if (!workspaceIdentity) return ownerHostId;
  return remoteHostIdFromWorkspaceIdentity(workspaceIdentity) ?? ownerHostId;
}

/** scope → workspaceKey；缺省返回 undefined（不加归属过滤，供 scheduler/host 跨 workspace 用）。 */
function resolveScopeKey(scope?: AutomationWorkspaceScope): string | undefined {
  if (!scope?.workspacePath) return undefined;
  return resolveWorkspaceKey({
    workspacePath: scope.workspacePath,
    workspaceIdentity: scope.workspaceIdentity,
  });
}

import {
  InvalidAutomationMaxRunsUpdateError,
  InvalidAutomationRelativeDelayError,
  InvalidCronExprError,
} from "#src/session/automationErrors.js";
import {
  applyTemplateUpdate,
  assertAutomationDeadlineInFuture,
  assertCreateAutomationShape,
  isTemplateAutomation,
  toTemplateCreateParams,
} from "#src/session/automationTaskShape.js";
// 错误类型仍从本模块导出，保持既有 import 路径与 node.ts 的 re-export 不变。
export * from "#src/session/automationErrors.js";

/**
 * automation 管理服务：包 AutomationRepo，负责 cron 语义（校验 / 下次时间计算）+ 生命周期重算。
 * 仓库只做存储；这里承载「create 时算 next_run_at」「改 cron_expr 重算」「改 recurring/max_runs 重算生命周期」
 * 「restart 重算」等 cron 相关业务，供 UI 管理面 / RPC 调用。
 */
export class AutomationService {
  constructor(
    private readonly repo: AutomationRepo = new AutomationRepo(),
    private readonly prepareProjectExecution?: (
      projectId: string,
      target?: PrepareProjectExecutionTarget,
    ) => Promise<ProjectExecutionSnapshot>,
  ) {}

  async create(params: ZCodeAutomationCreateParams): Promise<ZCodeAutomation> {
    const createdAt = Date.now();
    const relativeDelayMinutes = params.relativeDelayMinutes;
    if (
      relativeDelayMinutes !== undefined &&
      (!Number.isInteger(relativeDelayMinutes) ||
        relativeDelayMinutes < 1 ||
        relativeDelayMinutes > 525_600)
    ) {
      throw new InvalidAutomationRelativeDelayError("delayMinutes 必须是 1-525600 的整数");
    }
    if (relativeDelayMinutes !== undefined && params.recurring) {
      throw new InvalidAutomationRelativeDelayError("相对延迟任务必须设置 recurring=false");
    }
    if (relativeDelayMinutes !== undefined && params.maxRuns !== undefined) {
      throw new InvalidAutomationRelativeDelayError("相对延迟任务固定只运行一次，不能设置 maxRuns");
    }
    if (relativeDelayMinutes !== undefined && params.scheduleRule) {
      throw new InvalidAutomationRelativeDelayError("不能同时提交 delayMinutes 和 scheduleRule");
    }
    // 纯任务模板（无 cron）：判定与互斥/截止校验集中在 automationTaskShape。
    const isTemplate = assertCreateAutomationShape(params, createdAt);
    const intervalUnit = params.intervalUnit;
    const interval = params.interval;
    assertValidAutomationIntervalCarrier({
      intervalUnit,
      interval,
      scheduleRule: params.scheduleRule,
      relativeDelayMinutes,
      recurring: params.recurring,
      maxRuns: params.maxRuns,
    });
    // carrier 只用于本次归一化，不能透传到 repository 形成未定义的持久化字段。
    const {
      relativeDelayMinutes: _relativeDelayMinutes,
      intervalUnit: _intervalUnit,
      interval: _interval,
      ...persistedParams
    } = params;
    // 模型只知道日期时会自行猜测当前时刻，把“3 分钟后”算成两小时后或过去时间。
    // 相对时间必须由领域层基于真实 Date.now() 建立锚点，不能信任模型换算的绝对 cron。
    const relativeNormalizedParams =
      relativeDelayMinutes === undefined
        ? persistedParams
        : {
            ...persistedParams,
            ...buildRelativeDelaySchedule(relativeDelayMinutes, createdAt),
            recurring: false,
          };
    // 会话侧自定义重复 carrier 归一化：把 intervalUnit+interval + 兼容 cron 组装成权威 scheduleRule，
    // 真实间隔由 scheduleRule 承载，cronExpr 仅作展示。锚点用服务端真实创建时刻（同 relativeDelay）。
    const normalizedParams =
      intervalUnit !== undefined && interval !== undefined
        ? {
            ...relativeNormalizedParams,
            // carrier 必须无限循环，避免旧客户端 / 内部调用写出首次派发即完成的矛盾状态。
            recurring: true,
            maxRuns: undefined,
            scheduleRule: buildIntervalScheduleRule(
              intervalUnit,
              interval,
              relativeNormalizedParams.cronExpr,
              createdAt,
            ),
          }
        : relativeNormalizedParams;
    if (!isTemplate && !isValidCronExpr(normalizedParams.cronExpr)) {
      throw new InvalidCronExprError(normalizedParams.cronExpr);
    }
    // computeScheduleRuleNextRunAt 曾静默修正 interval=0，并在超大间隔下返回 null，
    // 使非法规则仍被持久化为 active。写库前必须在领域层拒绝，不能依赖 UI 选择器兜底。
    if (normalizedParams.scheduleRule) {
      assertValidAutomationScheduleRule(normalizedParams.scheduleRule);
    }
    // 标准 `*/N` cron 会对齐墙钟刻度，11:46 创建“每 10 分钟”会在 11:50
    // 提前触发。产品语义是从创建时刻计时，因此缺少显式规则时在领域层补上分钟锚点。
    // 用户显式选了开始时间时，推进基准就是那个时刻而不是创建时刻。
    const scheduleRule = normalizedParams.scheduleRule
      ? {
          ...normalizedParams.scheduleRule,
          anchorAt: normalizedParams.scheduleRule.startAt ?? createdAt,
        }
      : isTemplate
        ? undefined
        : inferMinuteIntervalScheduleRule(normalizedParams.cronExpr, createdAt);
    const createParams = scheduleRule ? { ...normalizedParams, scheduleRule } : normalizedParams;
    // 模板任务没有调度：跳过 cron 校验与 nextRunAt 计算，仅手动运行。
    if (isTemplate)
      return this.repo.create(toTemplateCreateParams(createParams), { nextRunAt: null });
    // 五段 cron 不含年份；一次性固定月日任务若在创建过程中刚错过目标分钟，
    // 普通 nextRun 会滚到下一年。首次计算只补偿小于一分钟的跨分钟误差，陈旧目标在写库前拒绝。
    const nextRunAt = computeInitialAutomationNextRunAt(createParams, createdAt);
    const endedBeforeFirstRun =
      createParams.endAt !== undefined && (nextRunAt ?? Infinity) > createParams.endAt;
    // 未绑定会话时由项目解析给出执行快照；绑定会话时只补 hostId（见下方分支）。
    let execution: Partial<ProjectExecutionSnapshot> | undefined;
    if (createParams.projectId) {
      if (createParams.targetTaskId) {
        // 绑定既有会话时执行落点只由 targetTaskId 决定，派发不读取项目主目录 / 不新建会话；
        // 项目解析（主目录缺失、Host 离线）与本次任务无关，跳过以免阻断本可正常触发/立即运行的任务。
        // hostId 仍按 workspace 身份归属派生，与未绑定路径共用同一套 Host 解析口径。
        execution = {
          hostId: resolveAutomationProjectHostId({
            workspaceIdentity: createParams.workspaceIdentity,
          }),
        };
      } else {
        if (!this.prepareProjectExecution) throw new Error("project.creation-unavailable");
        // 目标身份决定 projectId 在哪个 Host 的项目表里解析：远端目标不能当本机项目解析。
        execution = await this.prepareProjectExecution(
          createParams.projectId,
          createParams.workspaceIdentity
            ? { workspaceIdentity: createParams.workspaceIdentity }
            : undefined,
        );
      }
    }
    // 执行快照缺身份不得覆盖调用方告知的远端目标身份，否则会落成无法打开的裸路径行。
    const mergedExecution =
      execution && execution.workspaceIdentity === undefined && createParams.workspaceIdentity
        ? { ...execution, workspaceIdentity: createParams.workspaceIdentity }
        : execution;
    return this.repo.create(
      { ...createParams, ...mergedExecution },
      {
        nextRunAt: endedBeforeFirstRun ? null : nextRunAt,
        ...(endedBeforeFirstRun ? { lifecycleStatus: "completed" as const } : {}),
      },
    );
  }

  async list(scope?: {
    workspacePath?: string;
    workspaceIdentity?: string;
  }): Promise<ZCodeAutomation[]> {
    return this.repo.list(scope);
  }

  async hasTaskBinding(scope: {
    workspacePath: string;
    workspaceIdentity?: string;
    targetTaskId: string;
  }): Promise<boolean> {
    return this.repo.hasTaskBinding(scope);
  }

  async get(
    automationId: string,
    scope?: AutomationWorkspaceScope,
  ): Promise<ZCodeAutomation | null> {
    return this.repo.get(automationId, resolveScopeKey(scope));
  }

  async update(
    automationId: string,
    params: ZCodeAutomationUpdateParams,
    scope?: AutomationWorkspaceScope,
  ): Promise<ZCodeAutomation | null> {
    const workspaceKey = resolveScopeKey(scope);
    const existing = await this.repo.get(automationId, workspaceKey);
    if (!existing) return null;

    if (params.scheduleRule) assertValidAutomationScheduleRule(params.scheduleRule);

    assertAutomationDeadlineInFuture(params.deadlineMs, Date.now());

    // 会话侧自定义重复 carrier 校验：intervalUnit+interval 必须配对且限定为 1–200，并与直传 scheduleRule 互斥。
    const { intervalUnit, interval, scheduleRule: directScheduleRule, ...restParams } = params;
    // `undefined` 表示不修改，`null` 表示显式清除已有规则；两者不能在解构后混为一谈。
    // 用 `??` 合并会把 `scheduleRule: null` 当作未传，导致用户无法恢复普通 cron 调度。
    const hasDirectScheduleRule = directScheduleRule !== undefined;
    assertValidAutomationIntervalCarrier({
      intervalUnit,
      interval,
      scheduleRule: hasDirectScheduleRule ? directScheduleRule : undefined,
      recurring: restParams.recurring,
      maxRuns: restParams.maxRuns,
    });
    const hasIntervalCarrier = intervalUnit !== undefined && interval !== undefined;

    // 把 maxRuns=null 转成 undefined 后又按一次性任务上限 1 计算，
    // 会将已运行过的有限次任务静默改成 completed。清空上限必须与切换无限循环原子提交。
    if (!hasIntervalCarrier && restParams.maxRuns === null && restParams.recurring !== true) {
      throw new InvalidAutomationMaxRunsUpdateError();
    }

    const nextRecurring = hasIntervalCarrier ? true : (restParams.recurring ?? existing.recurring);
    if (nextRecurring && typeof restParams.maxRuns === "number") {
      throw new InvalidAutomationMaxRunsUpdateError("无限循环任务不能设置有限次数 maxRuns");
    }

    // 有限任务只提交 recurring=true 时，旧 maxRuns 会被 repo.update 原样保留，
    // 形成“无限循环 + 有限上限”的矛盾隐藏状态。领域层统一补 null，兼容旧客户端并原子清除旧上限；
    // 同时顺手修复历史上已经存在的同类脏数据。
    const normalizedParams: ZCodeAutomationUpdateParams = hasIntervalCarrier
      ? forceIntervalCarrierRecurring(restParams)
      : nextRecurring &&
          restParams.maxRuns === undefined &&
          (restParams.recurring === true || existing.maxRuns !== undefined)
        ? { ...restParams, maxRuns: null }
        : restParams;

    const options: {
      nextRunAt?: number | null;
      lifecycleStatus?: ZCodeAutomation["lifecycleStatus"];
      resetRetry?: boolean;
    } = {};

    // 改 cron_expr：校验 + 以 now 重算 next_run_at + 清 retry 态。
    // 空 cron = 清除调度（转纯任务模板，仅手动运行）。
    const becomesTemplate = isTemplateAutomation(normalizedParams.cronExpr ?? existing.cronExpr);
    const cronChanged =
      normalizedParams.cronExpr !== undefined && normalizedParams.cronExpr !== existing.cronExpr;
    if (
      normalizedParams.cronExpr !== undefined &&
      !becomesTemplate &&
      !isValidCronExpr(normalizedParams.cronExpr)
    ) {
      throw new InvalidCronExprError(normalizedParams.cronExpr);
    }
    const updatedAt = Date.now();
    const effectiveCron = normalizedParams.cronExpr ?? existing.cronExpr;
    // 会话侧长间隔 carrier 归一化：把 intervalUnit+interval + 兼容 cron 组装成权威 scheduleRule。
    // carrier 场景必须重新锚定（anchorAt=updatedAt），后续 explicitScheduleRule 的「规则未变保留旧锚点」
    // 判断对 carrier 无意义——carrier 提交即代表用户要重设间隔，统一走本次保存重新计时。
    const carrierScheduleRule = hasIntervalCarrier
      ? buildIntervalScheduleRule(intervalUnit, interval, effectiveCron, updatedAt)
      : undefined;
    const effectiveDirectScheduleRule = hasDirectScheduleRule
      ? directScheduleRule
      : carrierScheduleRule;
    const normalizedWithSchedule: ZCodeAutomationUpdateParams =
      effectiveDirectScheduleRule !== undefined
        ? { ...normalizedParams, scheduleRule: effectiveDirectScheduleRule }
        : normalizedParams;
    if (effectiveDirectScheduleRule) {
      assertValidAutomationScheduleRule(effectiveDirectScheduleRule);
    }
    // 「定义未变」= 频率参数与开始时刻都没改；只有这种保存才保留旧锚点。
    // startAt 不在 scheduleRuleDefinition 的展示字段里，必须单独比较，否则改开始时间不会重新计时。
    const unchangedScheduleDefinition = Boolean(
      existing.scheduleRule &&
      effectiveDirectScheduleRule &&
      scheduleRuleDefinition(existing.scheduleRule) ===
        scheduleRuleDefinition(effectiveDirectScheduleRule) &&
      (existing.scheduleRule.startAt ?? null) === (effectiveDirectScheduleRule.startAt ?? null),
    );
    const explicitScheduleRule = effectiveDirectScheduleRule
      ? {
          ...effectiveDirectScheduleRule,
          // 规则内容没变只是保存其它字段时保留原锚点；真正修改频率或开始时间才重新计时。
          // 开始时间本身就是推进基准，显式给了就锚在那里，否则从本次保存开始。
          anchorAt: unchangedScheduleDefinition
            ? (existing.scheduleRule?.anchorAt ?? updatedAt)
            : (effectiveDirectScheduleRule.startAt ?? updatedAt),
        }
      : effectiveDirectScheduleRule;
    // cron 改变但调用方没有显式 scheduleRule 时，旧规则不能继续覆盖新 cron；分钟间隔以本次
    // 修改时间重新锚定，其它 cron 则清空旧规则并恢复日历 cron 语义。
    const inferredScheduleRule =
      cronChanged && effectiveDirectScheduleRule === undefined
        ? inferMinuteIntervalScheduleRule(effectiveCron, updatedAt)
        : undefined;
    const effectiveScheduleRule =
      effectiveDirectScheduleRule === undefined
        ? cronChanged
          ? inferredScheduleRule
          : existing.scheduleRule
        : (explicitScheduleRule ?? undefined);
    let updateParams =
      cronChanged && effectiveDirectScheduleRule === undefined
        ? { ...normalizedWithSchedule, scheduleRule: inferredScheduleRule ?? null }
        : effectiveDirectScheduleRule === undefined
          ? normalizedWithSchedule
          : { ...normalizedWithSchedule, scheduleRule: explicitScheduleRule ?? null };
    if (
      cronChanged ||
      normalizedParams.endAt !== undefined ||
      effectiveDirectScheduleRule !== undefined
    ) {
      // 转模板（空 cron）：清除调度与重试态、保持 active，并强制 recurring=false。
      if (becomesTemplate) updateParams = applyTemplateUpdate(options, updateParams);
      else {
        options.nextRunAt = computeAutomationNextRunAt(
          { cronExpr: effectiveCron, scheduleRule: effectiveScheduleRule },
          updatedAt,
        );
        options.resetRetry = true;
      }
    }

    const effectiveEndAt =
      normalizedParams.endAt === undefined ? existing.endAt : (normalizedParams.endAt ?? undefined);
    if (
      effectiveEndAt !== undefined &&
      (options.nextRunAt ?? existing.nextRunAt ?? Infinity) > effectiveEndAt
    ) {
      options.nextRunAt = null;
      options.lifecycleStatus = "completed";
    } else if (
      normalizedParams.endAt !== undefined &&
      (existing.lifecycleStatus === "completed" || existing.lifecycleStatus === "failed")
    ) {
      options.lifecycleStatus = "active";
    }

    // 改 recurring / max_runs：重算生命周期。
    if (normalizedParams.recurring !== undefined || normalizedParams.maxRuns !== undefined) {
      const nextMaxRuns =
        normalizedParams.maxRuns === undefined
          ? existing.maxRuns
          : (normalizedParams.maxRuns ?? undefined);
      // runCount 是 Card 的累计展示数，包含 manual run；若用它重算有限计划，
      // 用户只要手动执行过就可能在编辑 maxRuns 时把任务提前改成 completed。
      const scheduledRunCount = await this.repo.getScheduledRunCount(automationId, workspaceKey);
      if (scheduledRunCount === null) return null;
      // 与 markDispatched 口径一致：有限次任务未显式设 max_runs 时按一次性任务(上限 1)处理。
      const reachedMax = !nextRecurring && scheduledRunCount >= (nextMaxRuns ?? 1);
      if (reachedMax) {
        options.lifecycleStatus = "completed";
      } else if (
        existing.lifecycleStatus === "completed" ||
        existing.lifecycleStatus === "failed"
      ) {
        // 原为终态，编辑后又变得可跑 → 复活为 active 并重算 next_run_at。
        options.lifecycleStatus = "active";
        if (options.nextRunAt === undefined) {
          options.nextRunAt = computeAutomationNextRunAt(
            {
              cronExpr: effectiveCron,
              scheduleRule: effectiveScheduleRule,
            },
            updatedAt,
          );
        }
      }
    }

    return this.repo.update(automationId, updateParams, options, workspaceKey);
  }

  async delete(automationId: string, scope?: AutomationWorkspaceScope): Promise<boolean> {
    return this.repo.delete(automationId, resolveScopeKey(scope));
  }

  /** 暂停 / 恢复。 */
  async setEnabled(
    automationId: string,
    enabled: boolean,
    scope?: AutomationWorkspaceScope,
  ): Promise<void> {
    return this.repo.setEnabled(automationId, enabled, resolveScopeKey(scope));
  }

  /** 执行轮自暂停（CronPauseSelf）：只暂停当前 workspace 内 active 的任务，返回是否生效。 */
  async pause(automationId: string, scope?: AutomationWorkspaceScope): Promise<boolean> {
    return this.repo.pause(automationId, resolveScopeKey(scope));
  }

  /** 失败任务手动重跑：回 active、清计数，按 cron 重算下次时间。 */
  async restart(automationId: string, scope?: AutomationWorkspaceScope): Promise<void> {
    const workspaceKey = resolveScopeKey(scope);
    const existing = await this.repo.get(automationId, workspaceKey);
    if (!existing) return;
    // completed 是有限次计划自然耗尽后的终态，不能被旧 UI/RPC restart 复活；
    // 只有 failed 代表可恢复异常，允许用户手动重排下一次运行。
    if (existing.lifecycleStatus !== "failed") return;
    const nextRunAt = computeAutomationNextRunAt(existing);
    return this.repo.restart(automationId, { nextRunAt }, workspaceKey);
  }

  /** 立即运行：创建供当前 host 直接派发的 manual run，不修改原 cron 计划。 */
  async runNow(
    automationId: string,
    scope?: AutomationWorkspaceScope,
  ): Promise<{ automation: ZCodeAutomation; run: ZCodeAutomationRun } | null> {
    const workspaceKey = resolveScopeKey(scope);
    const existing = await this.repo.get(automationId, workspaceKey);
    if (!existing) return null;
    return this.repo.runNow(automationId, { now: Date.now() }, workspaceKey);
  }

  async listRuns(
    automationId: string,
    scope?: AutomationWorkspaceScope,
  ): Promise<ZCodeAutomationRun[]> {
    return this.repo.listRuns(automationId, resolveScopeKey(scope));
  }
  async deleteRun(runId: string, scope?: AutomationWorkspaceScope): Promise<void> {
    return this.repo.deleteRun(runId, resolveScopeKey(scope));
  }
}
