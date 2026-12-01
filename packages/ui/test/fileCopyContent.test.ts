import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { FileCopySource } from "@/file-menu/contract.js";
import { MAX_FILE_COPY_BYTES, readFileCopyText } from "@/file-menu/fileCopy.js";

function readSource(path: string) {
  return readFileSync(resolve(process.cwd(), path), "utf8");
}

function sourceFor(bytes: Uint8Array): FileCopySource {
  return {
    stat: async () => ({ type: "file", size: bytes.byteLength, mtimeMs: 1 }),
    readFileRange: async ({ offset, length }) => bytes.slice(offset, offset + length),
  };
}

describe("readFileCopyText", () => {
  it("按 UTF-8 解码原始字节", async () => {
    const bytes = new TextEncoder().encode("# 标题\n正文内容 ✅");
    await expect(readFileCopyText(sourceFor(bytes), "/a.md")).resolves.toBe("# 标题\n正文内容 ✅");
  });

  it("剥掉 UTF-8 BOM", async () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("hello")]);
    await expect(readFileCopyText(sourceFor(bytes), "/a.txt")).resolves.toBe("hello");
  });

  it("超过 50 MiB 时透传 file_too_large", async () => {
    const source: FileCopySource = {
      stat: async () => ({ type: "file", size: MAX_FILE_COPY_BYTES + 1, mtimeMs: 1 }),
      readFileRange: async () => new Uint8Array(),
    };
    await expect(readFileCopyText(source, "/big.bin")).rejects.toThrow("file_too_large");
  });

  it("分块读取后拼出完整文本", async () => {
    const text = "x".repeat(1024 * 1024 + 10);
    const bytes = new TextEncoder().encode(text);
    const source = sourceFor(bytes);
    let calls = 0;
    const counting: FileCopySource = {
      stat: source.stat,
      readFileRange: async (params) => {
        calls += 1;
        return source.readFileRange(params);
      },
    };
    await expect(readFileCopyText(counting, "/chunk.txt")).resolves.toBe(text);
    expect(calls).toBe(2);
  });
});

describe("复制内容入口挂载", () => {
  it.each([
    "packages/ui/src/OpenSplitButton.tsx",
    "packages/ui/src/components/ai-elements/message.tsx",
    "packages/ui/src/workspace-file-tree/WorkspaceFileTreeRowView.tsx",
  ])("%s 挂载了 FileCopyContentMenuItem", (path) => {
    const source = readSource(path);

    expect(source).toContain("FileCopyContentMenuItem");
  });

  it("OpenSplitButton 右键与下拉两处都挂载了复制内容", () => {
    const source = readSource("packages/ui/src/OpenSplitButton.tsx");

    expect(source.match(/<FileCopyContentMenuItem/g)).toHaveLength(2);
  });
});
