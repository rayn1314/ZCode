import type {
  MessageId,
  MessagePart,
  MessageWithParts,
  ToolPart,
} from "@zcode/contracts";
import {
  parseReadFileStateMetadata,
  type PersistedReadFileStateMetadata,
  type PersistedReadFileStateTool,
} from "../tool/read-file-state-metadata.js";
import { READ_FILE_UNCHANGED_STUB } from "../tool/handlers/read-text.js";
import {
  normalizeReadFileStateMtimeMs,
  requestedPathField,
  setReadFileStateEntry,
} from "../tool/read-file-state.js";
import type { ReadFileStateMap } from "../tool/types.js";
import { activeSessionMessages } from "./session-history-hydrator.js";

export interface ReadFileStateHydrationResult {
  restoredCount: number;
  skippedUnreadableEditCount: number;
}

type CompletedToolPart = ToolPart & {
  state: ToolPart["state"] & {
    output: unknown;
    status: "completed";
  };
};

export async function hydrateReadFileStateFromSession(input: {
  branchCutAfterMessageId?: MessageId;
  messages: MessageWithParts[];
  /**
   * resume 传 true：恢复出的记录带 restoredFromSession，compaction 补回按读取时间排序。
   * rewind 在同一进程里重建，不传，和 live 记录一样按 mtime 排序。
   */
  markRestoredFromSession?: boolean;
  readFileState: ReadFileStateMap;
  /** rewind 传 true：保留会话开始由 context 写入的记录；resume 由 context 初始化重新写入。 */
  retainContextSeeds?: boolean;
  rewindCreatedMessageId?: MessageId;
  rewindKeptMessageIds?: readonly MessageId[];
  rewindTargetMessageId?: MessageId;
  workingDirectory: string;
  workspaceRoot: string;
}): Promise<ReadFileStateHydrationResult> {
  // 修复原因：rewind 时整表清空会丢掉 MEMORY.md 的 context 记录，而 rewind 不会重新加载
  // context，之后 Write MEMORY.md 报未读。被回退部分读写过它时，记录已被工具记录覆盖，照常清掉。
  for (const [key, entry] of input.readFileState) {
    if (!(input.retainContextSeeds && entry.seededFromContext)) input.readFileState.delete(key);
  }
  const activeMessages = activeSessionMessages(input.messages, {
    branchCutAfterMessageId: input.branchCutAfterMessageId,
    includeCompactPreservedSegment: false,
    rewindCreatedMessageId: input.rewindCreatedMessageId,
    rewindKeptMessageIds: input.rewindKeptMessageIds,
    rewindTargetMessageId: input.rewindTargetMessageId,
  });

  const result: ReadFileStateHydrationResult = {
    restoredCount: 0,
    skippedUnreadableEditCount: 0,
  };

  for (const message of activeMessages) {
    if (message.info.role !== "assistant") continue;

    for (const snapshot of inSnapshotOrder(dedupeParts(message.parts))) {
      if (restoreSnapshot(input.readFileState, snapshot, input.markRestoredFromSession)) {
        result.restoredCount++;
      }
    }
  }

  return result;
}

function restoreReadToolState(
  input: {
    readFileState: ReadFileStateMap;
  },
  part: CompletedToolPart,
  result: ReadFileStateHydrationResult,
): boolean {
  const toolInput = asRecord(part.state.input);
  if (!toolInput) return false;
  if (!isHistoricalFullReadWindow(toolInput as HistoricalReadWindow)) {
    return restoreRangeReadState(input.readFileState, part, result);
  }

  const metadata = parseReadFileStateMetadata(part.state.metadata);
  if (!metadata) return false;
  if (metadata.tool !== "Read") return false;
  if (!isHistoricalFullReadWindow(metadata)) {
    return false;
  }
  setReadFileStateEntry(input.readFileState, metadata);
  return true;
}

function restoreRangeReadState(
  readFileState: ReadFileStateMap,
  part: CompletedToolPart,
  result: ReadFileStateHydrationResult,
): boolean {
  const metadata = parseReadFileStateMetadata(part.state.metadata);
  if (!metadata || metadata.tool !== "Read" || isHistoricalFullReadWindow(metadata)) {
    // 无 freshness metadata 或窗口不一致的 range Read 无法支撑 stale 校验，跨 resume 不恢复。
    result.skippedRangeReadCount++;
    return false;
  }
  // 带 freshness metadata 的 range Read 恢复为 range 条目：stale 校验基于完整文件的
  // mtime/size（与窗口无关），恢复后 Edit 仍受 stale guard 保护，不再误报"没读过"。
  setReadFileStateEntry(readFileState, metadata);
  return true;
}

function restoreMetadataToolState(
  readFileState: ReadFileStateMap,
  { requestedPath, snapshot }: RestorableSnapshot,
  markRestoredFromSession: boolean | undefined,
): boolean {
  const metadata = parseReadFileStateMetadata(part.state.metadata);
  if (!metadata || metadata.tool !== expectedTool) return false;
  if (!isHistoricalFullReadWindow(metadata)) return false;

  // Write/Edit 的历史 tool part 不能在 resume 时读取当前磁盘来“补全”状态；
  // 外部手动保存会被误认证为 agent 已读。这里只恢复成功时持久化的完整快照。
  setReadFileStateEntry(readFileState, metadata);
  return true;
}

// full Read 与 range Read 共用同一条恢复路径：key 由 metadata 的 offset/limit 决定，
// full（均 undefined）自然落回 (1, undefined)，与 runtime 内 Read 的记账 key 一致。
function setReadFileStateEntry(
  readFileState: ReadFileStateMap,
  metadata: PersistedReadFileStateMetadata,
): void {
  readFileState.set(createReadFileStateKey(metadata.path, metadata.offset ?? 1, metadata.limit), {
    path: metadata.path,
    content: metadata.content,
    offset: metadata.offset,
    limit: metadata.limit,
    isPartialView: metadata.isPartialView,
    readAt: new Date(metadata.readAtMs),
    sourceTool: metadata.tool,
    revisionId: metadata.revisionId,
    mtimeMs: normalizeReadFileStateMtimeMs(metadata.mtimeMs),
    sizeBytes: metadata.sizeBytes,
  });
}

interface HistoricalReadWindow {
  limit?: number;
  offset?: number;
}

function isHistoricalFullReadWindow({ offset, limit }: HistoricalReadWindow): boolean {
  return (offset ?? 1) <= 1 && limit === undefined;
}

function dedupeParts(parts: MessagePart[]): MessagePart[] {
  const byId = new Map<string, MessagePart>();
  for (const part of parts) {
    byId.set(part.id, part);
  }
  return [...byId.values()];
}

/**
 * 同一 assistant 内的快照按 `snapshotIndex` 排序，即 live 写入读取状态的顺序。
 *
 * 修复原因：part 在工具开始前按声明顺序落盘、完成时原地更新；工具结果返回的先后也不等于写入先后。
 * 并行的完整 Read 后写入时，live 最后是完整视图，按 part 顺序重放却留下范围视图，重启后同一次完整
 * Read 返回正文而不是 file_unchanged。有一个快照缺 `snapshotIndex`（旧数据）就保持 part 原顺序。
 *
 * 只认 completed tool part 上、由同名工具记录的结构化快照。resume 不从 provider-visible cat-n 文本
 * 恢复；只有带 mtimeMs / revisionId / sizeBytes 的快照才能支撑后续 stale guard。
 *
 * 修复原因：旧数据里返回 file_unchanged 的 Read 也存了快照（当时最新记录的副本）。按它重放会把读取
 * 时间改成这次调用的时间；之前那次真实读取不在 active history 里时，还会恢复出模型看不到原文的视图。
 * 跳过这类结果，由之前那次真实读取恢复。
 */
function inSnapshotOrder(parts: MessagePart[]): RestorableSnapshot[] {
  const snapshots = parts.flatMap((part) => {
    if (!isCompletedToolPart(part)) return [];
    if (part.tool === "Read" && part.state.output === READ_FILE_UNCHANGED_STUB) return [];
    const snapshot = parseReadFileStateMetadata(part.state.metadata);
    return snapshot?.tool === part.tool ? [{ requestedPath: inputFilePath(part), snapshot }] : [];
  });
  if (snapshots.some(({ snapshot }) => snapshot.snapshotIndex === undefined)) return snapshots;
  return snapshots.toSorted(
    (left, right) => (left.snapshot.snapshotIndex ?? 0) - (right.snapshot.snapshotIndex ?? 0),
  );
}

interface RestorableSnapshot {
  snapshot: PersistedReadFileStateMetadata;
  /** 工具输入里 `file_path` 的原始写法；compaction 补回按它再判定一次 deny。 */
  requestedPath?: string;
}

// 修复原因：原始写法原来随快照持久化，这个字段出现之前写下的记录没有它，升级后冷恢复，compaction 补回
// 只按规范化路径判定 deny，相对写法的规则拦不住。tool part 一直存着输入，从这里取，新旧记录相同。
function inputFilePath(part: CompletedToolPart): string | undefined {
  const filePath = part.state.input.file_path;
  return typeof filePath === "string" ? filePath : undefined;
}

function isCompletedToolPart(part: MessagePart): part is CompletedToolPart {
  return part.type === "tool" && part.state.status === "completed" && "output" in part.state;
}
