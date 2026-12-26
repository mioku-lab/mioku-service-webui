import crypto from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { getChatConfig, updateChatConfig } from "../system";
import { listInstalledPackDirs } from "./installed";
import type { InstalledPackEntry } from "./installed";
import { MEME_ROOT } from "./paths";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const MAX_SEGMENT_LENGTH = 80;

interface StickerCharacter {
  id: string;
  name: string;
}

interface StickerMetadata {
  category?: string;
  emotions?: string[];
  description?: string;
  overlayText?: string;
  tags?: string[];
  scenes?: string[];
  label?: string;
}

interface StickerEntry {
  id: string;
  character: string;
  label: string;
  file: string;
  metadata?: StickerMetadata;
}

interface StickerPackData {
  characters: StickerCharacter[];
  stickers: StickerEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function readJsonFile(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function readStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? Array.from(new Set(items)) : undefined;
}

function parseStickerMetadata(raw: unknown): StickerMetadata | undefined {
  if (!isRecord(raw)) return undefined;
  const metadata: StickerMetadata = {};
  const category = readString(raw.category).trim();
  const description = readString(raw.description).trim();
  const overlayText = readString(raw.overlay_text).trim();
  const label = readString(raw.label).trim();
  const emotions = readStringList(raw.emotions);
  const tags = readStringList(raw.tags);
  const scenes = readStringList(raw.scenes);
  if (category) metadata.category = category;
  if (description) metadata.description = description;
  if (overlayText) metadata.overlayText = overlayText;
  if (label) metadata.label = label;
  if (emotions) metadata.emotions = emotions;
  if (tags) metadata.tags = tags;
  if (scenes) metadata.scenes = scenes;
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

function metadataToJson(metadata: StickerMetadata): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  if (metadata.category) data.category = metadata.category;
  if (metadata.emotions?.length) data.emotions = metadata.emotions;
  if (metadata.description) data.description = metadata.description;
  if (metadata.overlayText) data.overlay_text = metadata.overlayText;
  if (metadata.tags?.length) data.tags = metadata.tags;
  if (metadata.scenes?.length) data.scenes = metadata.scenes;
  if (metadata.label) data.label = metadata.label;
  return data;
}

function readStickerMetadata(
  packDir: string,
  imageFile: string,
  metadataFile: unknown,
): StickerMetadata | undefined {
  const explicit = readString(metadataFile).trim();
  const metadataPath = explicit
    ? resolvePackFile(packDir, explicit)
    : resolvePackFile(packDir, imageFile.replace(/\.[^./\\]+$/, ".json"));
  if (!metadataPath) return undefined;
  return parseStickerMetadata(readJsonFile(metadataPath));
}

function resolvePackFile(packDir: string, rel: unknown): string | null {
  const raw = readString(rel).trim();
  if (!raw) return null;
  const normalized = path.posix.normalize(raw.replaceAll("\\", "/"));
  if (
    normalized.startsWith("/") ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    return null;
  }
  const file = path.resolve(packDir, ...normalized.split("/"));
  if (file !== packDir && !file.startsWith(`${packDir}${path.sep}`)) return null;
  return file;
}

function sanitizeSegment(value: string, fallback: string): string {
  const cleaned = value
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/[. ]+$/g, "")
    .replace(/^\.+/g, "")
    .slice(0, MAX_SEGMENT_LENGTH)
    .trim();
  return cleaned || fallback;
}

function parsePackData(packDir: string): StickerPackData {
  const manifest = readJsonFile(path.join(packDir, "pack.json"));
  if (!isRecord(manifest) || !isRecord(manifest.content)) {
    return { characters: [], stickers: [] };
  }
  const stickersFile = resolvePackFile(packDir, manifest.content.stickers);
  if (!stickersFile) return { characters: [], stickers: [] };
  const data = readJsonFile(stickersFile);
  if (!isRecord(data)) return { characters: [], stickers: [] };

  const characters: StickerCharacter[] = [];
  const characterIds = new Set<string>();
  if (Array.isArray(data.characters)) {
    for (const item of data.characters) {
      if (!isRecord(item)) continue;
      const id = readString(item.id).trim();
      if (!id || characterIds.has(id)) continue;
      characterIds.add(id);
      characters.push({
        id,
        name: readString(item.name).trim() || id,
      });
    }
  }

  const stickers: StickerEntry[] = [];
  if (Array.isArray(data.stickers)) {
    for (const item of data.stickers) {
      if (!isRecord(item)) continue;
      const file = readString(item.file).trim();
      if (!file) continue;
      const metadata = readStickerMetadata(packDir, file, item.metadata);
      const fallbackLabel = path.basename(
        file,
        path.extname(file),
      );
      stickers.push({
        id: readString(item.id).trim(),
        character: readString(item.character).trim(),
        label:
          readString(item.label).trim() ||
          metadata?.description ||
          metadata?.label ||
          fallbackLabel,
        file,
        ...(metadata ? { metadata } : {}),
      });
    }
  }
  return { characters, stickers };
}

export function stickerPackFolderName(
  sourceId: string,
  packId: string,
): string {
  const hash = crypto
    .createHash("sha256")
    .update(`${sourceId}\0${packId}`)
    .digest("hex")
    .slice(0, 8);
  return `pack-${packId}-${hash}`;
}

interface SelectionScanEntry {
  id: string;
  character: string;
  selectionKey: string;
}

function scanSelectionEntries(): SelectionScanEntry[] {
  if (!fs.existsSync(MEME_ROOT)) return [];
  const entries: SelectionScanEntry[] = [];
  const walk = (dir: string) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      if (item.name.startsWith(".") || item.isSymbolicLink()) continue;
      const fullPath = path.join(dir, item.name);
      if (item.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!item.isFile()) continue;
      if (!IMAGE_EXTENSIONS.has(path.extname(item.name).toLowerCase())) {
        continue;
      }
      const id = path.relative(MEME_ROOT, fullPath).split(path.sep).join("/");
      const folderPath = path.posix.dirname(id);
      const folder = folderPath === "." ? "" : folderPath;
      const packFolder = folder.split("/").pop() ?? "";
      entries.push({
        id,
        character: id.split("/")[0] ?? "",
        selectionKey: packFolder.startsWith("pack-") ? packFolder : folder,
      });
    }
  };
  walk(MEME_ROOT);
  return entries;
}

function selectionKeys(entries: SelectionScanEntry[]): string[] {
  return Array.from(new Set(entries.map((entry) => entry.selectionKey))).sort();
}

function normalizeLegacyStickerId(value: string): string {
  return value
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/^(?:data\/chat\/)?meme\//i, "");
}

function selectionKeyFromLegacyStickerId(value: string): string {
  const id = normalizeLegacyStickerId(value);
  const folder = id.split("/").slice(0, -1).join("/");
  const packFolder = folder.split("/").pop() ?? "";
  return packFolder.startsWith("pack-") ? packFolder : folder;
}

function legacySelectionKeys(
  characters: string[],
  stickers: string[],
  entries: SelectionScanEntry[],
): string[] {
  const characterSet = new Set(
    characters.map((character) => character.toLowerCase()),
  );
  if (stickers.length > 0) {
    const keys = new Set<string>();
    for (const raw of stickers) {
      const id = normalizeLegacyStickerId(raw);
      if (characters.length > 0) {
        const character = id.split("/")[0] ?? "";
        if (!characterSet.has(character.toLowerCase())) continue;
      }
      const key = selectionKeyFromLegacyStickerId(id);
      if (key) keys.add(key);
    }
    return Array.from(keys).sort();
  }
  if (characters.length === 0) return [];
  return selectionKeys(
    entries.filter((entry) =>
      characterSet.has(entry.character.toLowerCase()),
    ),
  );
}

function hasPackFolder(packFolder: string): boolean {
  if (!fs.existsSync(MEME_ROOT)) return false;
  for (const item of fs.readdirSync(MEME_ROOT, { withFileTypes: true })) {
    if (!item.isDirectory()) continue;
    if (fs.existsSync(path.join(MEME_ROOT, item.name, packFolder))) return true;
  }
  return false;
}

function readSelectionList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(
    new Set(
      value
        .map((item) => String(item).trim())
        .filter((item) => item.length > 0),
    ),
  );
}

function readEmojiSelection(emoji: Record<string, unknown> | null): {
  folders: string[];
  characters: string[];
  stickers: string[];
} {
  return {
    folders: readSelectionList(emoji?.folders),
    characters: readSelectionList(emoji?.characters),
    stickers: readSelectionList(emoji?.stickers),
  };
}

function sameStringList(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const set = new Set(right);
  return left.every((item) => set.has(item));
}

function removePackFolders(packFolder: string): void {
  if (!fs.existsSync(MEME_ROOT)) return;
  for (const entry of fs.readdirSync(MEME_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const characterDir = path.join(MEME_ROOT, entry.name);
    const target = path.join(characterDir, packFolder);
    if (!fs.existsSync(target)) continue;
    fs.rmSync(target, { recursive: true, force: true });
    try {
      fs.rmdirSync(characterDir);
    } catch {
      // 角色目录还有手动导入的表情时保留
    }
  }
}

async function writeStickerFiles(
  entry: InstalledPackEntry,
  packFolder: string,
): Promise<void> {
  const packDir = entry.dir;
  const data = parsePackData(packDir);
  const characters = new Map<string, string>();
  for (const character of data.characters) {
    characters.set(
      character.id,
      sanitizeSegment(character.name, character.id),
    );
  }

  removePackFolders(packFolder);

  for (const sticker of data.stickers) {
    const characterFolder = characters.get(sticker.character);
    if (!characterFolder) continue;
    const sourceFile = resolvePackFile(packDir, sticker.file);
    if (!sourceFile || !fs.existsSync(sourceFile)) continue;
    const ext = path.extname(sticker.file).toLowerCase();
    if (!IMAGE_EXTENSIONS.has(ext)) continue;

    const targetDir = path.join(MEME_ROOT, characterFolder, packFolder);
    await fsPromises.mkdir(targetDir, { recursive: true });

    const base = sanitizeSegment(
      sticker.id || path.basename(sticker.file, ext) || "sticker",
      "sticker",
    );
    let fileName = `${base}${ext}`;
    let suffix = 2;
    while (fs.existsSync(path.join(targetDir, fileName))) {
      fileName = `${base}-${suffix}${ext}`;
      suffix += 1;
    }
    const targetPath = path.join(targetDir, fileName);
    await fsPromises.copyFile(sourceFile, targetPath);
    const sidecar = sticker.metadata ? metadataToJson(sticker.metadata) : {};
    if (sticker.label && !sidecar.description && !sidecar.label) {
      sidecar.label = sticker.label;
    }
    if (Object.keys(sidecar).length > 0) {
      const metadataName = `${path.basename(fileName, ext)}.json`;
      await fsPromises.writeFile(
        path.join(targetDir, metadataName),
        JSON.stringify(sidecar, null, 2),
      );
    }
  }
}

async function updateEmojiSelection(input: {
  packFolder: string;
  isUpdate: boolean;
  legacyEnabledKeys?: string[];
  allKeys: string[];
}): Promise<void> {
  const personalization = getChatConfig("personalization.json") || {};
  const emoji = isRecord(personalization.emoji) ? personalization.emoji : null;
  if (!emoji) return;
  const selection = readEmojiSelection(emoji);
  const mode =
    selection.folders.length > 0
      ? "folders"
      : selection.characters.length > 0 || selection.stickers.length > 0
        ? "legacy"
        : "all";
  if (mode === "all") return;

  let nextFolders: string[];
  let clearLegacy = false;
  if (mode === "folders") {
    nextFolders = [...selection.folders];
    if (!input.isUpdate && !nextFolders.includes(input.packFolder)) {
      nextFolders.push(input.packFolder);
    }
    clearLegacy =
      selection.characters.length > 0 || selection.stickers.length > 0;
  } else {
    if (!input.legacyEnabledKeys) return;
    if (input.isUpdate && input.legacyEnabledKeys.length === 0) return;
    const enabled = new Set(input.legacyEnabledKeys);
    if (!input.isUpdate) enabled.add(input.packFolder);
    nextFolders = Array.from(enabled).sort();
    clearLegacy = true;
  }

  if (input.allKeys.length > 0) {
    const existing = new Set(input.allKeys);
    nextFolders = nextFolders.filter((key) => existing.has(key));
    if (input.allKeys.every((key) => nextFolders.includes(key))) {
      nextFolders = [];
    }
  }

  if (
    !clearLegacy &&
    sameStringList(nextFolders, selection.folders)
  ) {
    return;
  }

  updateChatConfig("personalization.json", {
    ...personalization,
    emoji: {
      ...emoji,
      folders: nextFolders,
      ...(clearLegacy ? { characters: [], stickers: [] } : {}),
    },
  });
}

export async function applyStickerPack(
  entry: InstalledPackEntry,
  options: { updateSelection: boolean },
): Promise<void> {
  const packFolder = stickerPackFolderName(
    entry.meta.sourceId,
    entry.meta.id,
  );
  let legacyEnabledKeys: string[] | undefined;
  let isUpdate = false;
  if (options.updateSelection) {
    const personalization = getChatConfig("personalization.json") || {};
    const emoji = isRecord(personalization.emoji)
      ? personalization.emoji
      : null;
    const selection = readEmojiSelection(emoji);
    const legacyActive =
      selection.folders.length === 0 &&
      (selection.characters.length > 0 || selection.stickers.length > 0);
    legacyEnabledKeys = legacyActive
      ? legacySelectionKeys(
          selection.characters,
          selection.stickers,
          scanSelectionEntries(),
        )
      : undefined;
    isUpdate = hasPackFolder(packFolder);
  }

  await writeStickerFiles(entry, packFolder);
  if (options.updateSelection) {
    await updateEmojiSelection({
      packFolder,
      isUpdate,
      legacyEnabledKeys,
      allKeys: selectionKeys(scanSelectionEntries()),
    });
  }
}

export async function removeStickerPack(
  sourceId: string,
  packId: string,
): Promise<void> {
  removePackFolders(stickerPackFolderName(sourceId, packId));
}

function latestStickerPacks(entries: InstalledPackEntry[]): InstalledPackEntry[] {
  const latest = new Map<string, InstalledPackEntry>();
  for (const entry of entries) {
    if (entry.meta.kind !== "sticker") continue;
    const key = `${entry.meta.sourceId}\0${entry.meta.id}`;
    const current = latest.get(key);
    if (!current || entry.meta.installedAt > current.meta.installedAt) {
      latest.set(key, entry);
    }
  }
  return [...latest.values()];
}

export async function syncStickerPacks(options: {
  updateSelection?: boolean;
} = {}): Promise<void> {
  const entries = await listInstalledPackDirs();
  for (const entry of latestStickerPacks(entries)) {
    await applyStickerPack(entry, {
      updateSelection: options.updateSelection ?? false,
    });
  }
}
