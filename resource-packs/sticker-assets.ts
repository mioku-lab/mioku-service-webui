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

interface StickerEntry {
  id: string;
  character: string;
  label: string;
  file: string;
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
      stickers.push({
        id: readString(item.id).trim(),
        character: readString(item.character).trim(),
        label: readString(item.label).trim(),
        file,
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

interface AppliedStickerPack {
  characters: string[];
  stickerIds: string[];
}

async function writeStickerFiles(
  entry: InstalledPackEntry,
  packFolder: string,
): Promise<AppliedStickerPack> {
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

  const appliedCharacters = new Set<string>();
  const stickerIds: string[] = [];
  for (const sticker of data.stickers) {
    const characterFolder = characters.get(sticker.character);
    if (!characterFolder) continue;
    const sourceFile = resolvePackFile(packDir, sticker.file);
    if (!sourceFile || !fs.existsSync(sourceFile)) continue;
    const ext = path.extname(sticker.file).toLowerCase();
    if (!IMAGE_EXTENSIONS.has(ext)) continue;

    const targetDir = path.join(MEME_ROOT, characterFolder, packFolder);
    await fsPromises.mkdir(targetDir, { recursive: true });
    appliedCharacters.add(characterFolder);

    const base = sanitizeSegment(
      sticker.label || sticker.id || path.basename(sticker.file, ext),
      sticker.id || "sticker",
    );
    let fileName = `${base}${ext}`;
    let suffix = 2;
    while (fs.existsSync(path.join(targetDir, fileName))) {
      fileName = `${base}-${suffix}${ext}`;
      suffix += 1;
    }
    await fsPromises.copyFile(sourceFile, path.join(targetDir, fileName));
    stickerIds.push(`${characterFolder}/${packFolder}/${fileName}`);
  }

  return {
    characters: [...appliedCharacters].sort((a, b) => a.localeCompare(b)),
    stickerIds,
  };
}

async function updateEmojiSelection(
  characters: string[],
  stickerIds: string[],
): Promise<void> {
  const personalization = getChatConfig("personalization.json") || {};
  const emoji = isRecord(personalization.emoji)
    ? personalization.emoji
    : null;
  if (!emoji) return;

  const nextCharacters = Array.isArray(emoji.characters)
    ? [...emoji.characters]
    : [];
  const nextStickers = Array.isArray(emoji.stickers)
    ? [...emoji.stickers]
    : [];
  let changed = false;

  if (nextCharacters.length > 0) {
    for (const character of characters) {
      if (nextCharacters.includes(character)) continue;
      nextCharacters.push(character);
      changed = true;
    }
  }
  if (nextStickers.length > 0) {
    for (const stickerId of stickerIds) {
      if (nextStickers.includes(stickerId)) continue;
      nextStickers.push(stickerId);
      changed = true;
    }
  }
  if (!changed) return;

  updateChatConfig("personalization.json", {
    ...personalization,
    emoji: {
      ...emoji,
      characters: nextCharacters,
      stickers: nextStickers,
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
  const applied = await writeStickerFiles(entry, packFolder);
  if (options.updateSelection) {
    await updateEmojiSelection(applied.characters, applied.stickerIds);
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
