import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createPackage, extractFile, getRawHeader } from "@electron/asar";
import { describe, expect, it } from "vitest";
import {
  neutralizeArchiveSourceMappingCommentsInPlace,
  neutralizeSourceMappingUrlComments,
  removeSourceMapFilesInDirectory,
  stripSourceMappingUrlComments,
  stripSourceMappingUrlCommentsInDirectory,
} from "../scripts/packaged-sourcemap-cleanup.mjs";

describe("packaged sourcemap cleanup", () => {
  it("应删除 JS/CSS 里的 sourceMappingURL 注释但保留普通内容", () => {
    expect(
      stripSourceMappingUrlComments(
        [
          "const answer = 42;",
          "//# sourceMappingURL=index.js.map",
          "body{color:red}",
          "/*# sourceMappingURL=index.css.map */",
        ].join("\n"),
      ),
    ).toBe(["const answer = 42;", "body{color:red}"].join("\n"));
  });

  it("应递归清理发布资源目录里的 sourcemap 文件和路径注释", () => {
    const rootDir = mkdtempSync(resolve(tmpdir(), "zcode-sourcemap-cleanup-test-"));
    try {
      const nestedDir = resolve(rootDir, "nested");
      mkdirSync(nestedDir, { recursive: true });
      const jsFile = resolve(nestedDir, "index.js");
      const cssFile = resolve(rootDir, "style.css");
      const mapFile = resolve(nestedDir, "index.js.map");
      const jsonFile = resolve(rootDir, "package.json");

      writeFileSync(jsFile, "console.log('ok');\n//# sourceMappingURL=index.js.map\n");
      writeFileSync(cssFile, ".x{color:red}\n/*# sourceMappingURL=style.css.map */");
      writeFileSync(mapFile, "{}");
      writeFileSync(jsonFile, '{"sourceMappingURL":"keep"}');

      expect(stripSourceMappingUrlCommentsInDirectory(rootDir)).toEqual({
        filesChanged: 2,
        referencesRemoved: 2,
      });
      expect(removeSourceMapFilesInDirectory(rootDir)).toEqual({ filesRemoved: 1 });

      expect(readFileSync(jsFile, "utf8")).toBe("console.log('ok');\n");
      expect(readFileSync(cssFile, "utf8")).toBe(".x{color:red}");
      expect(readFileSync(jsonFile, "utf8")).toBe('{"sourceMappingURL":"keep"}');
      expect(existsSync(mapFile)).toBe(false);
    } finally {
      rmSync(rootDir, { force: true, recursive: true });
    }
  });

  it("应等长中和 sourceMappingURL 注释并保留换行", () => {
    const source = [
      "const answer = 42;\r\n",
      "//# sourceMappingURL=index.js.map\r\n",
      "/*# sourceMappingURL=index.css.map */\n",
      'const keep = "sourceMappingURL=not-a-comment";\n',
    ].join("");
    const neutralized = neutralizeSourceMappingUrlComments(source);
    expect(neutralized).toHaveLength(source.length);
    expect(neutralized).toBe(
      [
        "const answer = 42;\r\n",
        " ".repeat("//# sourceMappingURL=index.js.map".length) + "\r\n",
        " ".repeat("/*# sourceMappingURL=index.css.map */".length) + "\n",
        'const keep = "sourceMappingURL=not-a-comment";\n',
      ].join(""),
    );
  });

  it("应原位中和 app.asar 内 packed 文件的 sourceMappingURL，不改变大小与 header", async () => {
    const rootDir = mkdtempSync(resolve(tmpdir(), "zcode-asar-in-place-test-"));
    try {
      const sourceDir = resolve(rootDir, "src");
      mkdirSync(sourceDir, { recursive: true });
      const mainJs = [
        'console.log("ok");',
        "//# sourceMappingURL=main.js.map",
        'const keep = "sourceMappingURL=not-a-comment";',
        "",
      ].join("\n");
      const css = "body{color:red}\r\n/*# sourceMappingURL=style.css.map */\r\n";
      writeFileSync(resolve(sourceDir, "main.js"), mainJs);
      writeFileSync(resolve(sourceDir, "style.css"), css);
      writeFileSync(resolve(sourceDir, "index.js"), 'console.log("no reference");\n');
      const archivePath = resolve(rootDir, "app.asar");
      await createPackage(sourceDir, archivePath);

      const sizeBefore = statSync(archivePath).size;
      const headerBefore = getRawHeader(archivePath).headerString;

      expect(
        neutralizeArchiveSourceMappingCommentsInPlace({ archivePath, readRawHeader: getRawHeader }),
      ).toEqual({ hasMapEntries: false, filesPatched: 2, referencesRemoved: 2 });

      expect(statSync(archivePath).size).toBe(sizeBefore);
      expect(getRawHeader(archivePath).headerString).toBe(headerBefore);
      expect(extractFile(archivePath, "main.js").toString("latin1")).toBe(
        [
          'console.log("ok");',
          " ".repeat("//# sourceMappingURL=main.js.map".length),
          'const keep = "sourceMappingURL=not-a-comment";',
          "",
        ].join("\n"),
      );
      expect(extractFile(archivePath, "style.css").toString("latin1")).toBe(
        "body{color:red}\r\n" + " ".repeat("/*# sourceMappingURL=style.css.map */".length) + "\r\n",
      );
      expect(extractFile(archivePath, "index.js").toString("utf8")).toBe(
        'console.log("no reference");\n',
      );

      // 幂等：第二次处理不再命中，也不改写归档。
      expect(
        neutralizeArchiveSourceMappingCommentsInPlace({ archivePath, readRawHeader: getRawHeader }),
      ).toEqual({ hasMapEntries: false, filesPatched: 0, referencesRemoved: 0 });
      expect(statSync(archivePath).size).toBe(sizeBefore);
    } finally {
      rmSync(rootDir, { force: true, recursive: true });
    }
  });

  it("检测到 packed .map 条目时返回 hasMapEntries，交由回退路径删除文件", async () => {
    const rootDir = mkdtempSync(resolve(tmpdir(), "zcode-asar-map-entry-test-"));
    try {
      const sourceDir = resolve(rootDir, "src");
      mkdirSync(sourceDir, { recursive: true });
      const mainJs = 'console.log("ok");\n//# sourceMappingURL=main.js.map\n';
      writeFileSync(resolve(sourceDir, "main.js"), mainJs);
      writeFileSync(resolve(sourceDir, "main.js.map"), "{}");
      const archivePath = resolve(rootDir, "app.asar");
      await createPackage(sourceDir, archivePath);
      const sizeBefore = statSync(archivePath).size;

      expect(
        neutralizeArchiveSourceMappingCommentsInPlace({ archivePath, readRawHeader: getRawHeader }),
      ).toEqual({ hasMapEntries: true, filesPatched: 0, referencesRemoved: 0 });
      // 不能只中和注释而留下 .map 文件：原归档必须保持原样，由调用方走 extract/repack 删除。
      expect(statSync(archivePath).size).toBe(sizeBefore);
      expect(extractFile(archivePath, "main.js").toString("utf8")).toBe(mainJs);
    } finally {
      rmSync(rootDir, { force: true, recursive: true });
    }
  });
});
