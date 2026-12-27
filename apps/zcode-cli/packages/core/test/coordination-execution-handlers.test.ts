import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CoreErrorType,
  createFileSystemError,
  createSessionId,
  createTurnId,
  type ExecutionPort,
  type ExecutionRequest,
  type ExecutionResult,
  type ExecutionShellSelection,
  type FileSystemPort,
} from "@zcode/contracts";
import type { CoordBridgeRunLeaderCommandInput, CoordinationClientPort } from "@zcode/shared";
import { bashHandler } from "../src/tool/handlers/bash.js";
import { writeHandler } from "../src/tool/handlers/write.js";
import { editHandler } from "../src/tool/handlers/edit.js";
import { applyPatchHandler } from "../src/tool/handlers/apply-patch.js";
import type { ToolExecutionContext } from "../src/tool/types.js";

function createTestFileSystem(initial: Record<string, string>) {
  const files = new Map(Object.entries(initial));
  const writes: string[] = [];
  const missing = (path: string) =>
    createFileSystemError({ code: "not_found", path, message: "not found" });
  const port = {
    async stat(request: { path: string }) {
      const content = files.get(request.path);
      if (content === undefined) throw missing(request.path);
      const sizeBytes = Buffer.byteLength(content, "utf8");
      return {
        path: request.path,
        kind: "file" as const,
        sizeBytes,
        mtimeMs: 1,
        revision: { id: "rev-1", mtimeMs: 1, sizeBytes },
      };
    },
    async readTextFile(request: { path: string }) {
      const content = files.get(request.path);
      if (content === undefined) throw missing(request.path);
      const sizeBytes = Buffer.byteLength(content, "utf8");
      return {
        path: request.path,
        content,
        encoding: "utf8" as const,
        lineEndings: "LF" as const,
        bytesRead: sizeBytes,
        sizeBytes,
        truncated: false,
        revision: { id: "rev-1", mtimeMs: 1, sizeBytes },
      };
    },
    async writeTextFile(request: { path: string; content: string }) {
      files.set(request.path, request.content);
      writes.push(request.path);
      return {
        path: request.path,
        bytesWritten: Buffer.byteLength(request.content, "utf8"),
        revision: { id: `rev-${writes.length + 1}`, mtimeMs: 1, sizeBytes: 0 },
      };
    },
    async removeFile(request: { path: string }) {
      const removed = files.delete(request.path);
      return { path: request.path, removed };
    },
    async listDirectory(request: { path: string }) {
      return { path: request.path, entries: [] };
    },
  };
  return { port: port as unknown as FileSystemPort, files, writes };
}

function handlerContext(overrides: Partial<ToolExecutionContext>): ToolExecutionContext {
  const workingDirectory = overrides.workingDirectory ?? overrides.workspaceRoot ?? process.cwd();
  return {
    toolCallId: "call_coord_exec",
    traceId: "trace_coord_exec",
    spanId: "span_coord_exec",
    abortSignal: new AbortController().signal,
    workingDirectory,
    workspaceRoot: workingDirectory,
    sessionId: createSessionId("sess_coord_exec"),
    turnId: createTurnId("turn_coord_exec"),
    runtimeScope: "main",
    ...overrides,
  };
}

function isPermissionDeniedError(error: unknown): boolean {
  return (
    error instanceof Error && (error as { type?: string }).type === CoreErrorType.PermissionDenied
  );
}

test("C6 写入 handler 执行边界：存在受管副本根时以它为基准并同源拒绝越界", async () => {
  const base = mkdtempSync(join(tmpdir(), "zcode-coord-handlers-"));
  try {
    const workspace = join(base, "workspace");
    const copyRaw = join(base, "managed-copy");
    mkdirSync(workspace);
    mkdirSync(copyRaw);
    const realWorkspace = realpathSync(workspace);
    const copyRoot = realpathSync(copyRaw);

    // Write：相对路径落到受管副本内；越界在 handler 层同样被拒（兜住绕过钩子的调用）。
    {
      const fs = createTestFileSystem({});
      const context = handlerContext({
        workingDirectory: realWorkspace,
        workspaceRoot: realWorkspace,
        coordinationExecutionRoot: copyRoot,
        fileSystemPort: fs.port,
      });
      await writeHandler({ file_path: "rel/created.txt", content: "hello" }, context);
      assert.deepEqual(fs.writes, [join(copyRoot, "rel", "created.txt")]);

      await assert.rejects(
        writeHandler({ file_path: "../escape.txt", content: "bad" }, context),
        isPermissionDeniedError,
      );
      await assert.rejects(
        writeHandler({ file_path: ".env", content: "TOKEN=1" }, context),
        isPermissionDeniedError,
      );
    }

    // Edit：相对路径新建同样以受管副本为基准；越界被拒。
    {
      const fs = createTestFileSystem({});
      const context = handlerContext({
        workingDirectory: realWorkspace,
        workspaceRoot: realWorkspace,
        coordinationExecutionRoot: copyRoot,
        fileSystemPort: fs.port,
      });
      await editHandler(
        { file_path: "rel/edit-created.txt", old_string: "", new_string: "created" },
        context,
      );
      assert.deepEqual(fs.writes, [join(copyRoot, "rel", "edit-created.txt")]);

      await assert.rejects(
        editHandler(
          { file_path: "../escape-edit.txt", old_string: "", new_string: "bad" },
          context,
        ),
        isPermissionDeniedError,
      );
    }

    // ApplyPatch：相对路径新增文件落到受管副本；越界补丁在解析目标路径时被拒。
    {
      const fs = createTestFileSystem({});
      const context = handlerContext({
        workingDirectory: realWorkspace,
        workspaceRoot: realWorkspace,
        coordinationExecutionRoot: copyRoot,
        fileSystemPort: fs.port,
      });
      await applyPatchHandler(
        {
          patch_text: "*** Begin Patch\n*** Add File: rel/patch-created.txt\n+hello\n*** End Patch",
        },
        context,
      );
      assert.deepEqual(fs.writes, [join(copyRoot, "rel", "patch-created.txt")]);

      await assert.rejects(
        applyPatchHandler(
          {
            patch_text: "*** Begin Patch\n*** Add File: ../escape-patch.txt\n+bad\n*** End Patch",
          },
          context,
        ),
        isPermissionDeniedError,
      );
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("C7 Bash handler 执行边界：存在受管副本根时经 Host 桥前台执行，且不回写会话 cwd", async () => {
  const base = mkdtempSync(join(tmpdir(), "zcode-coord-bash-"));
  try {
    const workspace = join(base, "workspace");
    const copyRaw = join(base, "managed-copy");
    mkdirSync(workspace);
    mkdirSync(copyRaw);
    const realWorkspace = realpathSync(workspace);
    const copyRoot = realpathSync(copyRaw);

    let localCalls = 0;
    let localCaptured: ExecutionRequest | undefined;
    const executionPort: ExecutionPort = {
      async run(request) {
        localCalls += 1;
        localCaptured = request;
        const now = new Date();
        return {
          status: "completed",
          exitCode: 0,
          stdout: { text: "ok", bytes: 2, truncated: false },
          stderr: { text: "", bytes: 0, truncated: false },
          durationMs: 1,
          timedOut: false,
          cancelled: false,
          startedAt: now,
          completedAt: now,
          resolvedCwd: copyRoot,
        } satisfies ExecutionResult;
      },
    };

    const bridgeCalls: Array<{
      input: CoordBridgeRunLeaderCommandInput;
      signal?: AbortSignal;
    }> = [];
    const coordination = {
      stateCache: { leaderCommandViaHost: true },
      bridge: {
        async runLeaderCommand(
          input: CoordBridgeRunLeaderCommandInput,
          options?: { signal?: AbortSignal },
        ) {
          bridgeCalls.push({ input, signal: options?.signal });
          return {
            status: "exited" as const,
            exitCode: 0,
            stdout: "bridge-ok",
            stderr: "",
            processTreeExited: true,
            startedAt: 1_000,
            finishedAt: 1_050,
          };
        },
      },
    } as unknown as CoordinationClientPort;

    const controller = new AbortController();
    const workingDirectories: string[] = [];
    const output = await bashHandler(
      { command: "pwd", timeout: 10 },
      handlerContext({
        workingDirectory: realWorkspace,
        workspaceRoot: realWorkspace,
        coordinationExecutionRoot: copyRoot,
        coordination,
        abortSignal: controller.signal,
        executionPort,
        setWorkingDirectory: (cwd) => {
          workingDirectories.push(cwd);
        },
      }),
    );
    assert.equal(localCalls, 0, "受管副本内禁止回落到本地 ExecutionPort");
    assert.equal(bridgeCalls.length, 1);
    assert.deepEqual(bridgeCalls[0]?.input.argv, ["bash", "-c", "pwd"]);
    assert.equal(bridgeCalls[0]?.input.cwd, ".");
    assert.equal(bridgeCalls[0]?.input.timeoutMs, 1_000, "超时下限钳到 1s");
    assert.equal(bridgeCalls[0]?.input.timeoutMs <= 3_600_000, true);
    assert.equal(bridgeCalls[0]?.signal, controller.signal, "中止信号透传");
    assert.equal(output.stdout.includes("bridge-ok"), true);
    assert.deepEqual(workingDirectories, [], "受管副本执行不回写会话 cwd");

    // legacy-shell 缺 path 时回落到 /bin/sh。
    await bashHandler(
      { command: "pwd" },
      handlerContext({
        workingDirectory: realWorkspace,
        workspaceRoot: realWorkspace,
        coordinationExecutionRoot: copyRoot,
        coordination,
        executionPort,
        bashShellSelection: {
          dialect: "legacy-shell",
          source: "auto",
          display: { name: "sh" },
        } as ExecutionShellSelection,
      }),
    );
    assert.deepEqual(bridgeCalls[1]?.input.argv, ["/bin/sh", "-c", "pwd"]);

    // 拒绝场景：后台、关沙箱、旧 Host 无握手、异构 shell、超长命令，全部在本地拦下且不发起桥调用。
    const legacyCoordination = {
      stateCache: { leaderCommandViaHost: false },
      bridge: coordination.bridge,
    } as unknown as CoordinationClientPort;
    const rejectedCases: Array<{ input: unknown; context: Partial<ToolExecutionContext> }> = [
      {
        input: { command: "pwd", run_in_background: true },
        context: { coordinationExecutionRoot: copyRoot, coordination },
      },
      {
        input: { command: "pwd", dangerouslyDisableSandbox: true },
        context: { coordinationExecutionRoot: copyRoot, coordination },
      },
      {
        input: { command: "pwd" },
        context: { coordinationExecutionRoot: copyRoot, coordination: legacyCoordination },
      },
      {
        input: { command: "pwd" },
        context: { coordinationExecutionRoot: copyRoot },
      },
      {
        input: { command: "pwd" },
        context: {
          coordinationExecutionRoot: copyRoot,
          coordination,
          bashShellSelection: {
            dialect: "cmd",
            source: "auto",
            display: { name: "cmd.exe" },
          } as ExecutionShellSelection,
        },
      },
      {
        input: { command: "pwd" },
        context: {
          coordinationExecutionRoot: copyRoot,
          coordination,
          bashShellSelection: {
            dialect: "git-bash",
            source: "auto",
            display: { name: "Git Bash" },
          } as ExecutionShellSelection,
        },
      },
      {
        input: { command: "x".repeat(4_001) },
        context: { coordinationExecutionRoot: copyRoot, coordination },
      },
    ];
    const beforeRejected = bridgeCalls.length;
    for (const rejected of rejectedCases) {
      await assert.rejects(
        bashHandler(
          rejected.input,
          handlerContext({
            workingDirectory: realWorkspace,
            workspaceRoot: realWorkspace,
            executionPort,
            ...rejected.context,
          }),
        ),
        isPermissionDeniedError,
      );
    }
    assert.equal(bridgeCalls.length, beforeRejected);
    assert.equal(localCalls, 0);

    // 对照：没有受管副本根时沿用本地 ExecutionPort 与会话 cwd，并允许写回会话 cwd。
    await bashHandler(
      { command: "pwd" },
      handlerContext({
        workingDirectory: realWorkspace,
        workspaceRoot: realWorkspace,
        executionPort,
        setWorkingDirectory: (cwd) => {
          workingDirectories.push(cwd);
        },
      }),
    );
    assert.equal(localCaptured?.cwd, realWorkspace);
    // 会话 cwd 边界策略照旧：命令落在工作区外时 reset 回 workspaceRoot。
    assert.deepEqual(workingDirectories, [realWorkspace]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
