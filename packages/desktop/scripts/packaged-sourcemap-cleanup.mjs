import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { extname, resolve } from "node:path";

const SOURCEMAP_REFERENCE_EXTENSIONS = new Set([".js", ".cjs", ".mjs", ".css"]);
// 只清理位于行首的 sourceMappingURL 注释。压缩后的 bundle 可能在模板字符串里内嵌
// 这段文本（例如内嵌 TypeScript 编译器的 emitter 源码），行中匹配会把该行剩余内容整段
// 吞掉，直接产出语法损坏的产物；真实的 sourcemap 注释总是由构建工具单独成行输出。
const SOURCE_MAPPING_URL_LINE_RE = /(?:^|\r?\n)[ \t]*\/\/[#@][ \t]*sourceMappingURL=[^\r\n]*/g;
const SOURCE_MAPPING_URL_BLOCK_RE =
  /(?:^|\r?\n)[ \t]*\/\*[#@][ \t]*sourceMappingURL=[\s\S]*?\*\/[ \t]*/g;

export function stripSourceMappingUrlComments(source) {
  return source.replace(SOURCE_MAPPING_URL_LINE_RE, "").replace(SOURCE_MAPPING_URL_BLOCK_RE, "");
}

function countSourceMappingUrlReferences(source) {
  return (
    (source.match(SOURCE_MAPPING_URL_LINE_RE)?.length ?? 0) +
    (source.match(SOURCE_MAPPING_URL_BLOCK_RE)?.length ?? 0)
  );
}

/**
 * 与 stripSourceMappingUrlComments 匹配同一批注释，但把注释片段（保留 \r/\n 换行）
 * 原地替换为等长空格。用于在 app.asar 里原位覆盖，文件大小、header、offset 都不变，
 * 不需要解包或重打包。
 */
export function neutralizeSourceMappingUrlComments(source) {
  const blankOut = (match) => match.replace(/[^\r\n]/g, " ");
  return source
    .replace(SOURCE_MAPPING_URL_LINE_RE, blankOut)
    .replace(SOURCE_MAPPING_URL_BLOCK_RE, blankOut);
}

/**
 * 原位中和 app.asar 内 packed 的 JS/CSS sourceMappingURL 注释。
 *
 * 为什么不再默认 extract + strip + repack：每次打包 afterPack 都要完整解包 373MB asar
 * 再重打包（命中时约 750MB 写 + 数万小文件），而 .map 文件早已被 electron-builder 的
 * files 规则排除，只剩注释需要清理。asar 是未压缩格式，直接把注释字节换成等长空格即可。
 *
 * 返回 { hasMapEntries, filesPatched, referencesRemoved }；hasMapEntries 为 true 时
 * 说明 header 里存在 packed 的 .map 条目（需要删文件），调用方应回退 extract/pack 路径。
 * unpacked 文件在 app.asar.unpacked，由 resourcesDir 的目录清理处理。
 */
export function neutralizeArchiveSourceMappingCommentsInPlace({ archivePath, readRawHeader }) {
  const rawHeader = readRawHeader(archivePath);
  const dataStart = 8 + rawHeader.headerSize;
  const entries = [];
  let hasMapEntries = false;

  const visit = (node, relativePath) => {
    if (!node || typeof node !== "object") return;
    if (node.files && typeof node.files === "object") {
      for (const [name, child] of Object.entries(node.files)) {
        visit(child, relativePath ? `${relativePath}/${name}` : name);
      }
      return;
    }
    if (node.link !== undefined || node.unpacked === true) return;
    if (relativePath.toLowerCase().endsWith(".map")) {
      hasMapEntries = true;
      return;
    }
    if (!/[.](js|cjs|mjs|css)$/iu.test(relativePath)) return;
    const size = Number(node.size);
    const offset = Number.parseInt(node.offset, 10);
    if (!Number.isFinite(size) || size <= 0 || !Number.isFinite(offset)) return;
    entries.push({ relativePath, size, fileOffset: dataStart + offset });
  };
  visit(rawHeader.header, "");

  if (hasMapEntries) {
    return { hasMapEntries: true, filesPatched: 0, referencesRemoved: 0 };
  }

  const fd = openSync(archivePath, "r+");
  let filesPatched = 0;
  let referencesRemoved = 0;
  try {
    for (const entry of entries) {
      const buffer = Buffer.allocUnsafe(entry.size);
      let bytesRead = 0;
      while (bytesRead < entry.size) {
        const chunk = readSync(
          fd,
          buffer,
          bytesRead,
          entry.size - bytesRead,
          entry.fileOffset + bytesRead,
        );
        if (chunk <= 0) break;
        bytesRead += chunk;
      }
      if (bytesRead !== entry.size) {
        throw new Error(`Short read for ${entry.relativePath} in ${archivePath}`);
      }
      // 先按字节找字面量：绝大多数文件不含 sourceMappingURL，避免整文件转字符串。
      if (buffer.indexOf("sourceMappingURL") === -1) continue;
      // 按 latin1 逐字节映射而不是 UTF-8 解码：非法/非 UTF-8 字节也能 1:1 往返，
      // 等长覆盖不会因替换字符变长，也不会误改非 ASCII 内容。
      const source = buffer.toString("latin1");
      const references = countSourceMappingUrlReferences(source);
      if (references === 0) continue;
      const neutralized = neutralizeSourceMappingUrlComments(source);
      const out = Buffer.from(neutralized, "latin1");
      if (out.length !== entry.size) {
        throw new Error(
          `Sourcemap neutralization changed byte length for ${entry.relativePath} (${entry.size} -> ${out.length})`,
        );
      }
      writeSync(fd, out, 0, out.length, entry.fileOffset);
      filesPatched += 1;
      referencesRemoved += references;
    }
  } finally {
    closeSync(fd);
  }
  return { hasMapEntries: false, filesPatched, referencesRemoved };
}

function walkFiles(rootDir, visitor) {
  if (!existsSync(rootDir)) {
    return;
  }

  for (const entry of readdirSync(rootDir)) {
    const entryPath = resolve(rootDir, entry);
    const stat = statSync(entryPath);
    if (stat.isDirectory()) {
      walkFiles(entryPath, visitor);
      continue;
    }
    if (stat.isFile()) {
      visitor(entryPath);
    }
  }
}

export function stripSourceMappingUrlCommentsInDirectory(rootDir) {
  const summary = { filesChanged: 0, referencesRemoved: 0 };
  walkFiles(rootDir, (filePath) => {
    if (!SOURCEMAP_REFERENCE_EXTENSIONS.has(extname(filePath))) {
      return;
    }
    const source = readFileSync(filePath, "utf8");
    const lineReferenceCount = source.match(SOURCE_MAPPING_URL_LINE_RE)?.length ?? 0;
    const blockReferenceCount = source.match(SOURCE_MAPPING_URL_BLOCK_RE)?.length ?? 0;
    const referencesRemoved = lineReferenceCount + blockReferenceCount;
    if (referencesRemoved === 0) {
      return;
    }

    writeFileSync(filePath, stripSourceMappingUrlComments(source));
    summary.filesChanged += 1;
    summary.referencesRemoved += referencesRemoved;
  });
  return summary;
}

export function removeSourceMapFilesInDirectory(rootDir) {
  const summary = { filesRemoved: 0 };
  walkFiles(rootDir, (filePath) => {
    if (extname(filePath) !== ".map") {
      return;
    }

    unlinkSync(filePath);
    summary.filesRemoved += 1;
  });
  return summary;
}

export async function cleanupPackagedSourcemaps({
  appAsarPath,
  resourcesDir,
  runAsarCommand,
  runTimedSync,
  runTimedAsync,
  replaceAppAsarFromStaging,
  pruneStagingDirectory = null,
  getRawHeader = null,
  logger = console,
}) {
  if (existsSync(appAsarPath)) {
    // 默认走原位等长中和：不解包、不重打包、不产生临时文件。
    // 只有需要删除 asar 内条目（.map 文件或 prune 跨平台包）或调用方未注入 header 读取器时，
    // 才回退到 extract/strip/prune/pack 路径。
    const inPlaceResult =
      pruneStagingDirectory || typeof getRawHeader !== "function"
        ? null
        : runTimedSync("afterPack:sourcemap-cleanup:asar-in-place", () =>
            neutralizeArchiveSourceMappingCommentsInPlace({
              archivePath: appAsarPath,
              readRawHeader: getRawHeader,
            }),
          );
    if (inPlaceResult && !inPlaceResult.hasMapEntries) {
      logger.log(
        `[afterPack] app.asar sourcemap comments neutralized in place files=${inPlaceResult.filesPatched} references=${inPlaceResult.referencesRemoved}`,
      );
    } else {
      mkdirSync(tmpdir(), { recursive: true });
      const stagingDir = mkdtempSync(resolve(tmpdir(), "zcode-app-asar-sourcemap-"));
      try {
        runTimedSync("afterPack:sourcemap-cleanup:asar-extract", () =>
          runAsarCommand(["extract", appAsarPath, stagingDir]),
        );
        const stripSummary = stripSourceMappingUrlCommentsInDirectory(stagingDir);
        const mapSummary = removeSourceMapFilesInDirectory(stagingDir);
        const pruneSummary = pruneStagingDirectory ? await pruneStagingDirectory(stagingDir) : null;
        if (
          stripSummary.referencesRemoved > 0 ||
          mapSummary.filesRemoved > 0 ||
          (pruneSummary?.packagesRemoved ?? 0) > 0
        ) {
          if (pruneSummary?.packagesRemoved > 0) {
            logger.log(
              `[afterPack] removed incompatible platform packages count=${pruneSummary.packagesRemoved}: ${pruneSummary.removedNames.join(", ")}`,
            );
          }
          logger.log(
            `[afterPack] stripped sourceMappingURL references=${stripSummary.referencesRemoved} files=${stripSummary.filesChanged} maps=${mapSummary.filesRemoved}`,
          );
          await runTimedAsync("afterPack:sourcemap-cleanup:asar-pack", () =>
            replaceAppAsarFromStaging({ sourceDir: stagingDir, appAsarPath }),
          );
        } else {
          logger.log("[afterPack] app.asar sourcemap cleanup found no references");
        }
      } finally {
        rmSync(stagingDir, { force: true, recursive: true });
      }
    }
  }

  const stripSummary = stripSourceMappingUrlCommentsInDirectory(resourcesDir);
  const mapSummary = removeSourceMapFilesInDirectory(resourcesDir);
  logger.log(
    `[afterPack] resources sourcemap cleanup references=${stripSummary.referencesRemoved} files=${stripSummary.filesChanged} maps=${mapSummary.filesRemoved}`,
  );
}
