import path from "node:path";
import AdmZip from "adm-zip";
import { PackError } from "./errors";
import type { ResourcePack } from "./types";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const AUDIO_EXTENSIONS = new Set([
  ".mp3",
  ".wav",
  ".ogg",
  ".flac",
  ".opus",
  ".m4a",
]);
const FILE_EXTENSIONS = new Set([
  ".json",
  ".md",
  ".txt",
  ...IMAGE_EXTENSIONS,
  ...AUDIO_EXTENSIONS,
]);
const MAX_FILES = 2000;
const MAX_BYTES = 128 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function resolveArchivePath(
  rel: string,
  files: Set<string>,
  label: string,
): string {
  const normalized = path.posix.normalize(rel.replaceAll("\\", "/"));
  if (
    normalized.startsWith("/") ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    !files.has(normalized)
  ) {
    throw new PackError(`${label} 指向的文件不存在：${rel}`);
  }
  return normalized;
}

function validateRelPath(rel: string): string {
  const normalized = path.posix.normalize(rel.replaceAll("\\", "/"));
  if (
    normalized.startsWith("/") ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../") ||
    /^[a-zA-Z]:/.test(normalized)
  ) {
    throw new PackError("压缩包内包含非法路径");
  }
  return normalized;
}

function validateStickerData(
  files: Map<string, Buffer>,
  content: Record<string, unknown>,
): void {
  const names = new Set(files.keys());
  const stickersRel = resolveArchivePath(
    readString(content.stickers),
    names,
    "content.stickers",
  );
  let data: unknown;
  try {
    data = JSON.parse(files.get(stickersRel)!.toString("utf8"));
  } catch {
    throw new PackError("stickers.json 不是合法 JSON");
  }
  if (
    !isRecord(data) ||
    !Array.isArray(data.characters) ||
    !Array.isArray(data.stickers)
  ) {
    throw new PackError("stickers.json 结构不正确");
  }
  for (const sticker of data.stickers) {
    if (!isRecord(sticker)) throw new PackError("stickers.json 的条目不正确");
    const fileRel = resolveArchivePath(
      readString(sticker.file),
      names,
      "stickers[].file",
    );
    if (!IMAGE_EXTENSIONS.has(path.extname(fileRel).toLowerCase())) {
      throw new PackError("stickers[].file 不是图片");
    }
  }
}

function validateTtsData(
  files: Map<string, Buffer>,
  content: Record<string, unknown>,
): void {
  if (content.tts === undefined) return;
  if (!isRecord(content.tts)) throw new PackError("content.tts 结构不正确");
  if (!Array.isArray(content.tts.references)) {
    throw new PackError("content.tts.references 结构不正确");
  }
  const names = new Set(files.keys());
  for (const ref of content.tts.references) {
    if (!isRecord(ref)) throw new PackError("tts 参考音频条目不正确");
    resolveArchivePath(readString(ref.file), names, "tts[].file");
    resolveArchivePath(readString(ref.prompt), names, "tts[].prompt");
  }
}

export function readPackArchive(
  buffer: Buffer,
  pack: ResourcePack,
): Map<string, Buffer> {
  let archive: AdmZip;
  try {
    archive = new AdmZip(buffer);
  } catch {
    throw new PackError("资源包不是合法的 ZIP");
  }

  const files = new Map<string, Buffer>();
  const names = new Set<string>();
  let declaredTotal = 0;
  let actualTotal = 0;
  let count = 0;

  for (const entry of archive.getEntries()) {
    if (entry.isDirectory) continue;
    count += 1;
    if (count > MAX_FILES) throw new PackError("压缩包内文件过多");
    const name = validateRelPath(entry.entryName);
    if (names.has(name)) throw new PackError(`压缩包内文件名重复：${name}`);
    names.add(name);
    if (name.split("/").some((part) => part.startsWith("."))) {
      throw new PackError("压缩包内不应包含隐藏文件");
    }
    const ext = path.extname(name).toLowerCase();
    const isLicense = !name.includes("/") && /^license(?:\.|$)/i.test(name);
    if (!FILE_EXTENSIONS.has(ext) && !isLicense) {
      throw new PackError(`不支持的文件类型：${name}`);
    }
    declaredTotal += Number(entry.header.size) || 0;
    if (declaredTotal > MAX_BYTES) throw new PackError("压缩包解压后体积过大");
    const data = entry.getData();
    actualTotal += data.length;
    if (actualTotal > MAX_BYTES) throw new PackError("压缩包解压后体积过大");
    files.set(name, data);
  }

  if (!files.has("pack.json")) throw new PackError("资源包缺少 pack.json");
  if (
    ![...files.keys()].some(
      (name) => !name.includes("/") && /^license(?:\.|$)/i.test(name),
    )
  ) {
    throw new PackError("资源包缺少 LICENSE");
  }

  let manifest: unknown;
  try {
    manifest = JSON.parse(files.get("pack.json")!.toString("utf8"));
  } catch {
    throw new PackError("pack.json 不是合法 JSON");
  }
  if (!isRecord(manifest) || manifest.schemaVersion !== 1) {
    throw new PackError("pack.json schemaVersion 不正确");
  }
  if (
    readString(manifest.id) !== pack.id ||
    readString(manifest.kind) !== pack.kind ||
    readString(manifest.version) !== pack.version
  ) {
    throw new PackError("pack.json 与索引中的 id、类型或版本不一致");
  }
  if (typeof manifest.title !== "string" || !manifest.title.trim()) {
    throw new PackError("pack.json 缺少 title");
  }
  if (typeof manifest.license !== "string" || !manifest.license.trim()) {
    throw new PackError("pack.json 缺少 license");
  }
  if (!isRecord(manifest.content)) {
    throw new PackError("pack.json content 结构不正确");
  }

  const avatarRel = resolveArchivePath(
    readString(manifest.avatar),
    names,
    "pack.json avatar",
  );
  if (!IMAGE_EXTENSIONS.has(path.extname(avatarRel).toLowerCase())) {
    throw new PackError("pack.json avatar 不是图片");
  }
  if (pack.kind === "persona") {
    resolveArchivePath(
      readString(manifest.content.persona),
      names,
      "content.persona",
    );
    for (const key of ["style", "emotions"] as const) {
      if (manifest.content[key] === undefined) continue;
      resolveArchivePath(
        readString(manifest.content[key]),
        names,
        `content.${key}`,
      );
    }
    validateTtsData(files, manifest.content);
  } else {
    validateStickerData(files, manifest.content);
  }

  return files;
}
