/* eslint-disable max-lines -- 定时任务管理 store 集中维护多源合并列表、运行历史与按环境路由的写操作，稳定后再拆分。 */
import { create } from "zustand";
import {
  AUTOMATION_CREATE_LIMIT,
  AUTOMATION_CREATE_LIMIT_ERROR_CODE,
  isAutomationCreateLimitError,
  remoteHostIdFromWorkspaceIdentity,
  type ZCodeAutomation,
  type ZCodeAutomationRun,
  type ZCodeAutomationScheduleRule,
  type ModelSelection,
} from "@zcode/shared";
import type { IZCodeAgentService } from "@zcode/services";
import { logger } from "@/logger.js";

// 定时任务管理 store：列表 = 本机库 ∪ 各在线远端库（见
// packages/services/spec/automation-remote-ownership.md D6），写操作按「行的来源环境」路由。

/** 本机环境的稳定 key；远端环境 key 统一用 workspaceIdentity 的 host 段（`remote:ssh:…`）。 */
export const AUTOMATION_LOCAL_ENVIRONMENT_KEY = "local";
/** 行/目标所属环境当前不可用（离线、连接断开、读取失败）。 */
export const AUTOMATION_ENVIRONMENT_OFFLINE_ERROR_CODE = "automation.environment-offline";
/** 行/目标指向一个 UI 不认识的远端环境（项目已从目录移除等），不能静默回落本机。 */
export const AUTOMATION_ENVIRONMENT_UNKNOWN_ERROR_CODE = "automation.environment-unknown";

/** 一个可读写的环境来源：本机恒在，远端只有在线时才带 agentService。 */
export interface AutomationEnvironmentSource {
  key: string;
  /** 展示名：本机「本机」，远端设备名。失败提示里要说清是哪个环境。 */
  label: string;
  online: boolean;
  agentService?: IZCodeAgentService;
}

/** 一次列表加载后每个来源的实际可用性（读失败即 offline，不影响其它来源）。 */
export interface AutomationEnvironmentStatus {
  key: string;
  online: boolean;
  error: string | null;
}

/** 单条 automation 的运行历史缓存（按 automationId 记 loading/data/error）。 */
export interface AutomationRunsEntry {
  status: "loading" | "loaded" | "error";
  runs?: ZCodeAutomationRun[];
  error?: string;
}

export type AutomationRunNowResult =
  | "queued"
  | "duplicate"
  | "hostMismatch"
  | "environmentOffline"
  /** 命中尚未生效的 Start Plan：错误消息携带「将于 X 生效」，UI 直接展示可读时间。 */
  | "effectiveLater"
  | "failed";

export interface CreateAutomationInput {
  projectId?: string | null;
  title: string;
  cronExpr: string;
  prompt: string;
  modelSelection?: ModelSelection;
  mode?: string;
  recurring?: boolean;
  maxRuns?: number;
  catchUpMissed?: boolean;
  endAt?: number;
  scheduleRule?: ZCodeAutomationScheduleRule;
  // 「设为会话目标」三字段：objective 目标描述、deadlineMs 执行截止（未来墙钟）、
  // targetTaskId 承载会话（空=每次触发新建会话执行）。
  objective?: string;
  deadlineMs?: number;
  targetTaskId?: string;
  // 目标项目;缺省用 store 当前列表所在项目。创建整页可在项目下拉里改。
  workspacePath?: string;
  workspaceIdentity?: string;
}

export interface UpdateAutomationInput {
  title?: string;
  cronExpr?: string;
  prompt?: string;
  modelSelection?: ModelSelection | null;
  mode?: string | null;
  recurring?: boolean;
  maxRuns?: number | null;
  catchUpMissed?: boolean;
  endAt?: number | null;
  scheduleRule?: ZCodeAutomationScheduleRule | null;
  scheduleEditedByUser?: boolean;
  // 「设为会话目标」三字段：编辑态显式 null 表示清除对应设置。
  objective?: string | null;
  deadlineMs?: number | null;
  targetTaskId?: string | null;
}

/**
 * 从会话右键菜单发起「为该对话创建定时任务」的一次性意图：
 * 侧栏只记录目标并切到自动化主视图，创建页打开时消费它并把会话预选进「目标会话」。
 */
export interface AutomationCreateTarget {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  /**
   * 会话标题：创建页的默认标题，避免每条从会话发起的任务都叫「未命名定时任务」。
   * 会话无标题时缺省（不传占位文案），表单回落新建默认值。
   */
  title?: string;
}

export interface AutomationManagementState {
  workspacePath: string | null;
  workspaceIdentity: string | null;
  automations: ZCodeAutomation[];
  /** automationId → 行所在环境 key；跨库 id 天然不同，合并时按它路由写操作。 */
  originByAutomationId: Record<string, string>;
  environments: readonly AutomationEnvironmentSource[];
  environmentStatus: Record<string, AutomationEnvironmentStatus>;
  loading: boolean;
  error: string | null;
  // 正在进行的写操作标记，用于禁用对应按钮（如 `automation:delete:<id>`）。
  operationId: string | null;
  runsCache: Record<string, AutomationRunsEntry>;
  initialize: (params: {
    workspacePath: string;
    workspaceIdentity?: string;
    environments: readonly AutomationEnvironmentSource[];
  }) => Promise<void>;
  refresh: () => Promise<void>;
  createAutomation: (
    input: CreateAutomationInput,
    /** 目标环境 key：由表单选中项目所属环境决定，不按当前 tab 猜。 */
    environmentKey: string,
  ) => Promise<ZCodeAutomation | null>;
  updateAutomation: (automationId: string, input: UpdateAutomationInput) => Promise<boolean>;
  deleteAutomation: (automationId: string) => Promise<void>;
  setEnabled: (automationId: string, enabled: boolean) => Promise<void>;
  restartAutomation: (automationId: string) => Promise<void>;
  /** 立即运行一次；queued / duplicate / 环境离线 / 其它失败均由调用方 toast。 */
  runAutomationNow: (automationId: string) => Promise<AutomationRunNowResult>;
  loadRuns: (automationId: string, force?: boolean) => Promise<void>;
  deleteRun: (automationId: string, runId: string) => Promise<void>;
  /** 会话右键菜单 → 「为这个对话创建定时任务」的待消费目标。 */
  pendingCreateTarget: AutomationCreateTarget | null;
  setPendingCreateTarget: (target: AutomationCreateTarget) => void;
  consumePendingCreateTarget: () => AutomationCreateTarget | null;
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

let automationLoadSeq = 0;
const inFlightRunNowAutomationIds = new Set<string>();

function sameWorkspace(
  current: Pick<AutomationManagementState, "workspacePath" | "workspaceIdentity">,
  workspacePath: string,
  workspaceIdentity: string | null,
): boolean {
  return current.workspacePath === workspacePath && current.workspaceIdentity === workspaceIdentity;
}

/**
 * 行/目标所属的环境 key：identity 的 host 段（统一 identity 工具裁剪路径），无 identity 即本机。
 * 行的写通道必须按它而不是当前 tab —— 列表是跨环境合并的，切换 tab 不应改变已有行的归属。
 */
export function automationRowEnvironmentKey(
  workspace: Pick<ZCodeAutomation, "workspacePath" | "workspaceIdentity">,
): string {
  const identity = workspace.workspaceIdentity?.trim();
  if (!identity) return AUTOMATION_LOCAL_ENVIRONMENT_KEY;
  return remoteHostIdFromWorkspaceIdentity(identity) ?? AUTOMATION_LOCAL_ENVIRONMENT_KEY;
}

/** 按来源统计行数：创建上限（20）由服务端按库校验，UI 只能数对应来源，不能拿合并总数卡某一来源。 */
export function countAutomationsByEnvironment(
  automations: readonly ZCodeAutomation[],
  originByAutomationId: Readonly<Record<string, string>>,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const automation of automations) {
    const originKey =
      originByAutomationId[automation.automationId] ?? AUTOMATION_LOCAL_ENVIRONMENT_KEY;
    counts[originKey] = (counts[originKey] ?? 0) + 1;
  }
  return counts;
}

function takeUpdateValue<T>(next: T | null | undefined, previous: T | undefined): T | undefined {
  if (next === undefined) return previous;
  return next ?? undefined;
}

/**
 * 本机旧行（origin=local，目标却是远端身份）重新保存时的迁移载荷。
 * 跨库 automationId 不同，只能 create；把 update 补丁与旧行现值合成一份完整创建参数，
 * 任何未提交字段保持原值，避免「保存到云机后设置丢了一半」。
 */
export function buildAutomationMigrationCreateInput(
  automation: ZCodeAutomation,
  input: UpdateAutomationInput,
): CreateAutomationInput & { workspacePath: string } {
  // hostId 不在这里传：目标 Host 按 projectId + workspaceIdentity 重新解析项目快照，
  // 传旧行的 hostId 只会是个被服务端丢弃的字段（见 automationService.create）。
  return {
    projectId: automation.projectId,
    workspacePath: automation.workspacePath,
    ...(automation.workspaceIdentity ? { workspaceIdentity: automation.workspaceIdentity } : {}),
    title: input.title ?? automation.title,
    cronExpr: input.cronExpr ?? automation.cronExpr,
    prompt: input.prompt ?? automation.prompt,
    recurring: input.recurring ?? automation.recurring,
    maxRuns: takeUpdateValue(input.maxRuns, automation.maxRuns),
    catchUpMissed: input.catchUpMissed ?? automation.catchUpMissed ?? false,
    endAt: takeUpdateValue(input.endAt, automation.endAt),
    scheduleRule: takeUpdateValue(input.scheduleRule, automation.scheduleRule),
    objective: takeUpdateValue(input.objective, automation.objective),
    deadlineMs: takeUpdateValue(input.deadlineMs, automation.deadlineMs),
    targetTaskId: takeUpdateValue(input.targetTaskId, automation.targetTaskId),
    mode: takeUpdateValue(input.mode, automation.mode),
    modelSelection: takeUpdateValue(input.modelSelection, automation.modelSelection),
  };
}

function offlineError(label: string): string {
  return `[${AUTOMATION_ENVIRONMENT_OFFLINE_ERROR_CODE}] ${label}`;
}

function unknownError(key: string): string {
  return `[${AUTOMATION_ENVIRONMENT_UNKNOWN_ERROR_CODE}] ${key}`;
}

function findEnvironment(
  environments: readonly AutomationEnvironmentSource[],
  key: string,
): AutomationEnvironmentSource | undefined {
  return environments.find((environment) => environment.key === key);
}

/** 可用 = 环境声明在线、带通道、且最近一次读取没有把它判为离线。 */
function resolveUsableAgentService(
  state: AutomationManagementState,
  key: string,
): IZCodeAgentService | null {
  const environment = findEnvironment(state.environments, key);
  if (!environment?.agentService || !environment.online) return null;
  if (state.environmentStatus[key]?.online === false) return null;
  return environment.agentService;
}

interface AutomationWriteContext {
  automation: ZCodeAutomation;
  originKey: string;
  agentService: IZCodeAgentService | null;
  workspacePath: string;
  workspaceIdentity: string | null;
}

/** 写操作的路由上下文：行来源环境 + 该环境当前是否可用。 */
function resolveAutomationWriteContext(
  state: AutomationManagementState,
  automationId: string,
): AutomationWriteContext | null {
  const automation = state.automations.find((candidate) => candidate.automationId === automationId);
  if (!automation) return null;
  const originKey = state.originByAutomationId[automationId];
  if (!originKey) return null;
  const workspacePath = automation.workspacePath || state.workspacePath || "";
  if (!workspacePath) return null;
  return {
    automation,
    originKey,
    agentService: resolveUsableAgentService(state, originKey),
    workspacePath,
    workspaceIdentity: automation.workspaceIdentity?.trim() || null,
  };
}

function environmentScope(route: { workspacePath: string; workspaceIdentity: string | null }): {
  workspacePath: string;
  workspaceIdentity?: string;
} {
  return {
    workspacePath: route.workspacePath,
    ...(route.workspaceIdentity ? { workspaceIdentity: route.workspaceIdentity } : {}),
  };
}

async function loadInto(
  set: (partial: Partial<AutomationManagementState>) => void,
  get: () => AutomationManagementState,
  params: {
    workspacePath: string;
    workspaceIdentity: string | null;
    environments: readonly AutomationEnvironmentSource[];
    requestId: number;
  },
): Promise<void> {
  const { workspacePath, workspaceIdentity, environments, requestId } = params;
  // 各来源并行读取；一个来源失败只把它自己标成离线（并记住错误），不能清空整张列表。
  const sources = environments.map((environment) => ({
    environment,
    agentService: environment.online ? environment.agentService : undefined,
  }));
  const results = await Promise.allSettled(
    sources.map((source) =>
      source.agentService
        ? source.agentService.listAllAutomations()
        : Promise.resolve<ZCodeAutomation[]>([]),
    ),
  );

  if (requestId !== automationLoadSeq || !sameWorkspace(get(), workspacePath, workspaceIdentity)) {
    return;
  }

  const environmentStatus: Record<string, AutomationEnvironmentStatus> = {};
  const originByAutomationId: Record<string, string> = {};
  const seenAutomationIds = new Set<string>();
  const merged: ZCodeAutomation[] = [];

  sources.forEach((source, index) => {
    const result = results[index];
    if (!result) return;
    const { environment, agentService } = source;
    if (!agentService) {
      // 离线来源读不到行：不伪造空列表，由界面统一给「未连接」提示。
      environmentStatus[environment.key] = {
        key: environment.key,
        online: false,
        error: null,
      };
      return;
    }
    if (result.status === "rejected") {
      const message = toMessage(result.reason);
      environmentStatus[environment.key] = {
        key: environment.key,
        online: false,
        error: message,
      };
      logger.error("[automations] 环境列表读取失败", {
        environmentKey: environment.key,
        error: message,
      });
      return;
    }
    environmentStatus[environment.key] = { key: environment.key, online: true, error: null };
    for (const automation of result.value) {
      // 跨库 id 天然不同；同一 id 只认先到的来源，避免合并出重复卡片。
      if (seenAutomationIds.has(automation.automationId)) continue;
      seenAutomationIds.add(automation.automationId);
      originByAutomationId[automation.automationId] = environment.key;
      merged.push(automation);
    }
  });

  merged.sort((a, b) => {
    const aTime = a.updatedAt || a.createdAt;
    const bTime = b.updatedAt || b.createdAt;
    if (aTime !== bTime) return bTime - aTime;
    return a.automationId.localeCompare(b.automationId);
  });

  set({
    automations: merged,
    originByAutomationId,
    environmentStatus,
    loading: false,
  });
}

export const useAutomationManagementStore = create<AutomationManagementState>((set, get) => ({
  workspacePath: null,
  workspaceIdentity: null,
  automations: [],
  originByAutomationId: {},
  environments: [],
  environmentStatus: {},
  loading: false,
  error: null,
  operationId: null,
  runsCache: {},
  pendingCreateTarget: null,

  async initialize({ workspacePath, workspaceIdentity, environments }) {
    const normalizedIdentity = workspaceIdentity?.trim() || null;
    const requestId = ++automationLoadSeq;
    const current = get();
    const hasCache =
      current.automations.length > 0 &&
      current.workspacePath === workspacePath &&
      current.workspaceIdentity === normalizedIdentity;
    set({
      workspacePath,
      workspaceIdentity: normalizedIdentity,
      environments,
      // 有缓存时后台刷新、保留列表，避免切 workspace 闪烁；无缓存才显示阻塞 loading。
      loading: !hasCache,
      error: null,
      operationId: null,
      automations: hasCache ? current.automations : [],
      originByAutomationId: hasCache ? current.originByAutomationId : {},
      // 来源清单变了就先清空可用性，避免上一轮在线态被当成这一轮事实。
      environmentStatus: {},
      // 切换 workspace 时清运行历史缓存（历史按 automationId 记，跨 workspace 无意义）。
      ...(hasCache ? {} : { runsCache: {} }),
    });
    await loadInto(set, get, {
      workspacePath,
      workspaceIdentity: normalizedIdentity,
      environments,
      requestId,
    });
  },

  async refresh() {
    const { workspacePath, workspaceIdentity, environments } = get();
    if (!workspacePath) return;
    const requestId = ++automationLoadSeq;
    set({ error: null });
    await loadInto(set, get, {
      workspacePath,
      workspaceIdentity,
      environments,
      requestId,
    });
  },

  async createAutomation(input, environmentKey) {
    const state = get();
    if (!state.workspacePath) return null;
    const environment = findEnvironment(state.environments, environmentKey);
    if (!environment) {
      logger.warn("[automations] create target environment unknown", { environmentKey });
      set({ error: unknownError(environmentKey) });
      return null;
    }
    const agentService = resolveUsableAgentService(state, environmentKey);
    if (!agentService) {
      set({ error: offlineError(environment.label) });
      return null;
    }
    const counts = countAutomationsByEnvironment(state.automations, state.originByAutomationId);
    if ((counts[environmentKey] ?? 0) >= AUTOMATION_CREATE_LIMIT) {
      // 创建入口分散在表单、模板和会话，单独禁用某个按钮仍可绕过。
      // 这里按目标来源计数做快速拒绝，服务层事务继续承担最终一致性校验。
      set({
        error: `[${AUTOMATION_CREATE_LIMIT_ERROR_CODE}] automation limit reached`,
      });
      return null;
    }
    set({ operationId: `automation:create:${input.title}`, error: null });
    try {
      const created = await agentService.createAutomation({
        workspacePath: state.workspacePath,
        ...(state.workspaceIdentity ? { workspaceIdentity: state.workspaceIdentity } : {}),
        ...input,
      });
      await loadInto(set, get, {
        workspacePath: state.workspacePath,
        workspaceIdentity: state.workspaceIdentity,
        environments: state.environments,
        requestId: ++automationLoadSeq,
      });
      return created;
    } catch (error) {
      const message = toMessage(error);
      if (isAutomationCreateLimitError(error)) {
        logger.warn("[automations] create blocked by limit", {
          environmentKey,
          limit: AUTOMATION_CREATE_LIMIT,
        });
      } else {
        logger.error("[automations] create failed", { environmentKey, error: message });
      }
      set({ error: message });
      return null;
    } finally {
      set({ operationId: null });
    }
  },

  async updateAutomation(automationId, input) {
    const state = get();
    if (!state.workspacePath) return false;
    const route = resolveAutomationWriteContext(state, automationId);
    if (!route) {
      set({ error: unknownError(automationId) });
      return false;
    }

    // 本机旧行、目标已是远端身份：本次保存做单行切换（先写云机，成功后再删本机旧行）。
    // 只在用户显式保存时迁移；启停/立即运行仍走本机，因为旧行当前确实由本机点火。
    const targetEnvironmentKey = automationRowEnvironmentKey(route.automation);
    if (
      route.originKey === AUTOMATION_LOCAL_ENVIRONMENT_KEY &&
      targetEnvironmentKey !== AUTOMATION_LOCAL_ENVIRONMENT_KEY
    ) {
      return migrateLocalAutomationToEnvironment(state, route, input, set, get);
    }

    if (!route.agentService) {
      const environment = findEnvironment(state.environments, route.originKey);
      set({ error: offlineError(environment?.label ?? route.originKey) });
      return false;
    }
    set({ operationId: `automation:update:${automationId}`, error: null });
    try {
      await route.agentService.updateAutomation({
        ...environmentScope(route),
        automationId,
        ...input,
      });
      await loadInto(set, get, {
        workspacePath: state.workspacePath,
        workspaceIdentity: state.workspaceIdentity,
        environments: state.environments,
        requestId: ++automationLoadSeq,
      });
      return true;
    } catch (error) {
      logger.error("[automations] update failed", {
        automationId,
        environmentKey: route.originKey,
        error: toMessage(error),
      });
      set({ error: toMessage(error) });
      return false;
    } finally {
      set({ operationId: null });
    }
  },

  async deleteAutomation(automationId) {
    const state = get();
    if (!state.workspacePath) return;
    const route = resolveAutomationWriteContext(state, automationId);
    if (!route) {
      set({ error: unknownError(automationId) });
      return;
    }
    if (!route.agentService) {
      const environment = findEnvironment(state.environments, route.originKey);
      set({ error: offlineError(environment?.label ?? route.originKey) });
      return;
    }
    set({ operationId: `automation:delete:${automationId}`, error: null });
    try {
      await route.agentService.deleteAutomation({
        ...environmentScope(route),
        automationId,
      });
      await loadInto(set, get, {
        workspacePath: state.workspacePath,
        workspaceIdentity: state.workspaceIdentity,
        environments: state.environments,
        requestId: ++automationLoadSeq,
      });
    } catch (error) {
      logger.error("[automations] delete failed", {
        automationId,
        environmentKey: route.originKey,
        error: toMessage(error),
      });
      set({ error: toMessage(error) });
    } finally {
      set({ operationId: null });
    }
  },

  async setEnabled(automationId, enabled) {
    const state = get();
    if (!state.workspacePath) return;
    const route = resolveAutomationWriteContext(state, automationId);
    if (!route) {
      set({ error: unknownError(automationId) });
      return;
    }
    if (!route.agentService) {
      const environment = findEnvironment(state.environments, route.originKey);
      set({ error: offlineError(environment?.label ?? route.originKey) });
      return;
    }
    set({
      operationId: `automation:setEnabled:${automationId}`,
      error: null,
    });
    try {
      await route.agentService.setAutomationEnabled({
        ...environmentScope(route),
        automationId,
        enabled,
      });
      // 编辑页持有打开时的 automation 对象；如果只等 listAllAutomations
      // 回源，菜单文案会在点击暂停/恢复后继续显示旧状态。
      set({
        automations: get().automations.map((automation) =>
          automation.automationId === automationId
            ? {
                ...automation,
                enabled,
                lifecycleStatus: enabled ? "active" : "paused",
              }
            : automation,
        ),
      });
      await loadInto(set, get, {
        workspacePath: state.workspacePath,
        workspaceIdentity: state.workspaceIdentity,
        environments: state.environments,
        requestId: ++automationLoadSeq,
      });
    } catch (error) {
      logger.error("[automations] setEnabled failed", {
        automationId,
        enabled,
        environmentKey: route.originKey,
        error: toMessage(error),
      });
      set({ error: toMessage(error) });
    } finally {
      set({ operationId: null });
    }
  },

  async restartAutomation(automationId) {
    const state = get();
    if (!state.workspacePath) return;
    const route = resolveAutomationWriteContext(state, automationId);
    if (!route) {
      set({ error: unknownError(automationId) });
      return;
    }
    if (!route.agentService) {
      const environment = findEnvironment(state.environments, route.originKey);
      set({ error: offlineError(environment?.label ?? route.originKey) });
      return;
    }
    set({ operationId: `automation:restart:${automationId}`, error: null });
    try {
      await route.agentService.restartAutomation({
        ...environmentScope(route),
        automationId,
      });
      await loadInto(set, get, {
        workspacePath: state.workspacePath,
        workspaceIdentity: state.workspaceIdentity,
        environments: state.environments,
        requestId: ++automationLoadSeq,
      });
    } catch (error) {
      logger.error("[automations] restart failed", {
        automationId,
        environmentKey: route.originKey,
        error: toMessage(error),
      });
      set({ error: toMessage(error) });
    } finally {
      set({ operationId: null });
    }
  },

  async runAutomationNow(automationId) {
    const state = get();
    if (!state.workspacePath) return "failed";
    const route = resolveAutomationWriteContext(state, automationId);
    if (!route) return "failed";
    if (!route.agentService) {
      const environment = findEnvironment(state.environments, route.originKey);
      set({ error: offlineError(environment?.label ?? route.originKey) });
      return "environmentOffline";
    }
    if (inFlightRunNowAutomationIds.has(automationId)) {
      return "duplicate";
    }
    // React 禁用按钮存在一次渲染延迟，连续点击会在 UI 更新前重入。
    // 这里只在当前 RPC 请求期间使用同步内存锁；请求返回后恢复入口，
    // 活动 run 的重复触发继续交由 host single-flight 返回 duplicate。
    inFlightRunNowAutomationIds.add(automationId);
    set({ operationId: `automation:runNow:${automationId}`, error: null });
    try {
      const result = await route.agentService.runAutomationNow({
        ...environmentScope(route),
        automationId,
      });
      if (result.status === "duplicate") {
        return "duplicate";
      }
      await loadInto(set, get, {
        workspacePath: state.workspacePath,
        workspaceIdentity: state.workspaceIdentity,
        environments: state.environments,
        requestId: ++automationLoadSeq,
      });
      return "queued";
    } catch (error) {
      logger.error("[automations] runNow failed", {
        automationId,
        environmentKey: route.originKey,
        error: toMessage(error),
      });
      set({ error: toMessage(error) });
      // 绑定会话的 tasks 行归属不是目标 Host 时，项目存储抛 project.host-mismatch.*，
      // 消息经 CLI/Host/RPC 原样到这里。单独返回原因，避免用户只看到笼统的「触发运行失败」。
      if (toMessage(error).includes("project.host-mismatch")) return "hostMismatch";
      // 立即运行命中尚未生效的 Start Plan：错误码跨 RPC 保留在 message 中（与 create-limit 同惯例）。
      if (toMessage(error).includes("AUTOMATION_MODEL_EFFECTIVE_LATER")) return "effectiveLater";
      return "failed";
    } finally {
      inFlightRunNowAutomationIds.delete(automationId);
      set({ operationId: null });
    }
  },

  async loadRuns(automationId, force = false) {
    const state = get();
    if (!state.workspacePath) return;
    const route = resolveAutomationWriteContext(state, automationId);
    if (!route) return;
    const { runsCache } = state;
    const cached = runsCache[automationId];
    if (!force && cached && cached.status !== "error") return;
    if (!route.agentService) {
      const environment = findEnvironment(state.environments, route.originKey);
      set({
        runsCache: {
          ...get().runsCache,
          [automationId]: {
            status: "error",
            error: offlineError(environment?.label ?? route.originKey),
          },
        },
      });
      return;
    }
    set({
      runsCache: {
        ...get().runsCache,
        [automationId]: { status: "loading" },
      },
    });
    try {
      const runs = await route.agentService.listAutomationRuns({
        ...environmentScope(route),
        automationId,
      });
      if (!sameWorkspace(get(), state.workspacePath, state.workspaceIdentity)) {
        return;
      }
      set({
        runsCache: {
          ...get().runsCache,
          [automationId]: { status: "loaded", runs },
        },
      });
    } catch (error) {
      if (!sameWorkspace(get(), state.workspacePath, state.workspaceIdentity)) {
        return;
      }
      logger.error("[automations] load runs failed", {
        automationId,
        environmentKey: route.originKey,
        error: toMessage(error),
      });
      set({
        runsCache: {
          ...get().runsCache,
          [automationId]: { status: "error", error: toMessage(error) },
        },
      });
    }
  },

  async deleteRun(automationId, runId) {
    const state = get();
    const route = resolveAutomationWriteContext(state, automationId);
    if (!route) {
      set({ error: unknownError(automationId) });
      return;
    }
    if (!route.agentService) {
      const environment = findEnvironment(state.environments, route.originKey);
      set({ error: offlineError(environment?.label ?? route.originKey) });
      return;
    }
    set({ operationId: `automation:deleteRun:${runId}`, error: null });
    try {
      await route.agentService.deleteAutomationRun({
        ...environmentScope(route),
        runId,
      });
      await get().loadRuns(automationId, true);
    } catch (error) {
      logger.error("[automations] delete run failed", {
        runId,
        environmentKey: route.originKey,
        error: toMessage(error),
      });
      set({ error: toMessage(error) });
    } finally {
      set({ operationId: null });
    }
  },

  setPendingCreateTarget(target) {
    set({ pendingCreateTarget: target });
  },

  consumePendingCreateTarget() {
    const target = get().pendingCreateTarget;
    if (target) set({ pendingCreateTarget: null });
    return target;
  },
}));

/**
 * 旧行单行切换：先写目标环境，成功后才删本机旧行。
 * - 目标写失败：本机旧行原样保留，错误如实上抛，不产生「两处各写一半」；
 * - 目标写成功、本机删除失败：记 warn 并保留云机行（事实已迁移），下次列表可能出现两行，
 *   用户可手工删除本机行（spec 已接受这一窗口）。
 */
async function migrateLocalAutomationToEnvironment(
  state: AutomationManagementState,
  route: AutomationWriteContext,
  input: UpdateAutomationInput,
  set: (partial: Partial<AutomationManagementState>) => void,
  get: () => AutomationManagementState,
): Promise<boolean> {
  const targetEnvironmentKey = automationRowEnvironmentKey(route.automation);
  const targetEnvironment = findEnvironment(state.environments, targetEnvironmentKey);
  if (!targetEnvironment) {
    set({ error: unknownError(targetEnvironmentKey) });
    return false;
  }
  const targetAgentService = resolveUsableAgentService(state, targetEnvironmentKey);
  if (!targetAgentService) {
    set({ error: offlineError(targetEnvironment.label) });
    return false;
  }
  const counts = countAutomationsByEnvironment(state.automations, state.originByAutomationId);
  if ((counts[targetEnvironmentKey] ?? 0) >= AUTOMATION_CREATE_LIMIT) {
    set({ error: `[${AUTOMATION_CREATE_LIMIT_ERROR_CODE}] automation limit reached` });
    return false;
  }

  const { automationId } = route.automation;
  set({ operationId: `automation:update:${automationId}`, error: null });
  // 先写目标环境、成功后才删本机旧行：本机行是最后一份可信副本，
  // 目标写入失败时绝不能提前消失，否则用户既丢了归属又看不到错误上下文。
  try {
    try {
      await targetAgentService.createAutomation(
        buildAutomationMigrationCreateInput(route.automation, input),
      );
    } catch (error) {
      logger.error("[automations] migrate to target environment failed", {
        automationId,
        environmentKey: targetEnvironmentKey,
        error: toMessage(error),
      });
      set({ error: toMessage(error) });
      return false;
    }

    const localAgentService = resolveUsableAgentService(state, AUTOMATION_LOCAL_ENVIRONMENT_KEY);
    if (!localAgentService) {
      logger.warn("[automations] 迁移成功但本机旧行无法删除（本机通道不可用）", { automationId });
    } else {
      try {
        await localAgentService.deleteAutomation({
          ...environmentScope(route),
          automationId,
        });
      } catch (error) {
        logger.warn("[automations] 迁移成功但删除本机旧行失败，保留云机行", {
          automationId,
          error: toMessage(error),
        });
      }
    }

    await loadInto(set, get, {
      workspacePath: state.workspacePath ?? "",
      workspaceIdentity: state.workspaceIdentity,
      environments: state.environments,
      requestId: ++automationLoadSeq,
    });
    return true;
  } finally {
    // 失败路径也要清掉 operationId，否则行会一直处于"处理中"直到下一次操作。
    set({ operationId: null });
  }
}
