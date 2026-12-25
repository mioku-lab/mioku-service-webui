import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  readThemeCatalog,
  syncSelectedThemes,
  updateThemeSelection,
  writeCustomThemes,
} from "../theme-packs";
import { getChatConfig } from "../system";
import { listInstalledPackDirs } from "./installed";
import type { InstalledPackEntry } from "./installed";
import type { EmotionTheme } from "../theme-packs";

const PACK_THEME_PREFIX = "custom:persona-pack-";

interface RawReplyTheme {
  id: string;
  name: string;
  persona: string;
  baseStyle: string;
  multipleStyles: string[];
  multipleProbability: number;
}

interface PersonaPackTheme {
  id: string;
  reply: RawReplyTheme;
  emotion?: Omit<EmotionTheme, "builtin">;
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

function readPackText(packDir: string, rel: unknown): string {
  const file = resolvePackFile(packDir, rel);
  if (!file) return "";
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

function readPackJson(packDir: string, rel: unknown): unknown {
  const file = resolvePackFile(packDir, rel);
  if (!file) return null;
  return readJsonFile(file);
}

export function isPackThemeId(id: unknown): boolean {
  return typeof id === "string" && id.startsWith(PACK_THEME_PREFIX);
}

function personaPackThemeId(sourceId: string, packId: string): string {
  const hash = crypto
    .createHash("sha256")
    .update(`${sourceId}\0${packId}`)
    .digest("hex")
    .slice(0, 16);
  return `${PACK_THEME_PREFIX}${hash}`;
}

function readPersonaPackTheme(entry: InstalledPackEntry): PersonaPackTheme | null {
  const manifest = readJsonFile(path.join(entry.dir, "pack.json"));
  if (!isRecord(manifest) || !isRecord(manifest.content)) return null;

  const persona = readPackText(entry.dir, manifest.content.persona);
  if (!persona) return null;

  const name = (
    readString(manifest.title).trim() ||
    readString(manifest.id).trim() ||
    entry.meta.id
  ).slice(0, 40);
  const id = personaPackThemeId(entry.meta.sourceId, entry.meta.id);

  const styleValue = readPackJson(entry.dir, manifest.content.style);
  const style = isRecord(styleValue) ? styleValue : {};
  const multipleStyles = Array.isArray(style.multipleStyles)
    ? style.multipleStyles
        .filter(
          (item): item is string =>
            typeof item === "string" && Boolean(item.trim()),
        )
        .slice(0, 40)
        .map((item) => item.slice(0, 20_000))
    : [];
  const probability = Number(style.multipleProbability);
  const reply: RawReplyTheme = {
    id,
    name,
    persona: persona.slice(0, 20_000),
    baseStyle: readString(style.baseStyle).slice(0, 20_000),
    multipleStyles,
    multipleProbability: Number.isFinite(probability)
      ? Math.min(1, Math.max(0, probability))
      : 0.2,
  };

  const emotionValue = readPackJson(entry.dir, manifest.content.emotions);
  if (!isRecord(emotionValue) || !isRecord(emotionValue.emotions)) {
    return { id, reply };
  }
  const interval = Number(emotionValue.updateIntervalMs);
  const emotion: Omit<EmotionTheme, "builtin"> = {
    id,
    name,
    defaultEmotion: readString(emotionValue.defaultEmotion),
    updateIntervalMs: Number.isFinite(interval)
      ? Math.min(30 * 24 * 60 * 60_000, Math.max(60_000, Math.round(interval)))
      : 60 * 60_000,
    emotions: emotionValue.emotions as EmotionTheme["emotions"],
  };
  return { id, reply, emotion };
}

function latestPersonaPacks(
  entries: InstalledPackEntry[],
): InstalledPackEntry[] {
  const latest = new Map<string, InstalledPackEntry>();
  for (const entry of entries) {
    if (entry.meta.kind !== "persona") continue;
    const key = `${entry.meta.sourceId}\0${entry.meta.id}`;
    const current = latest.get(key);
    if (!current || entry.meta.installedAt > current.meta.installedAt) {
      latest.set(key, entry);
    }
  }
  return [...latest.values()];
}

export async function syncPersonaThemePacks(options: {
  select?: { sourceId: string; packId: string };
  selectLatest?: boolean;
} = {}): Promise<void> {
  const entries = await listInstalledPackDirs();
  const catalog = readThemeCatalog();
  const originalReply = catalog.reply
    .filter((theme) => !theme.builtin)
    .map(({ builtin: _builtin, ...theme }) => theme);
  const originalEmotion = catalog.emotion
    .filter((theme) => !theme.builtin)
    .map(({ builtin: _builtin, ...theme }) => theme);

  const nextReply = originalReply.filter((theme) => !isPackThemeId(theme.id));
  const nextEmotion = originalEmotion.filter(
    (theme) => !isPackThemeId(theme.id),
  );

  let latestTheme: PersonaPackTheme | null = null;
  for (const entry of latestPersonaPacks(entries)) {
    let theme: PersonaPackTheme | null;
    try {
      theme = readPersonaPackTheme(entry);
    } catch {
      theme = null;
    }
    if (!theme) continue;
    if (!latestTheme) latestTheme = theme;
    nextReply.push(theme.reply);
    if (theme.emotion) nextEmotion.push(theme.emotion);
  }

  const next = { reply: nextReply, emotion: nextEmotion };
  if (
    JSON.stringify(next) !==
    JSON.stringify({
      reply: originalReply,
      emotion: originalEmotion,
    })
  ) {
    writeCustomThemes(next);
  }

  const nextReplyIds = new Set(nextReply.map((theme) => theme.id));
  const nextEmotionIds = new Set(nextEmotion.map((theme) => theme.id));
  const personalization = getChatConfig("personalization.json") || {};
  const body: Record<string, string> = {};
  if (
    isPackThemeId(personalization.replyStyleTheme) &&
    !nextReplyIds.has(personalization.replyStyleTheme)
  ) {
    body.replyStyleTheme = "";
  }
  if (
    isPackThemeId(personalization.emotionTheme) &&
    !nextEmotionIds.has(personalization.emotionTheme)
  ) {
    body.emotionTheme = "";
  }
  if (Object.keys(body).length > 0) updateThemeSelection(body);

  const targetId = options.select
    ? personaPackThemeId(options.select.sourceId, options.select.packId)
    : options.selectLatest
      ? latestTheme?.id
      : undefined;
  if (targetId) {
    const selectedReply = nextReply.find((theme) => theme.id === targetId);
    if (selectedReply) {
      const selectedEmotion = nextEmotion.find(
        (theme) => theme.id === targetId,
      );
      updateThemeSelection({
        replyStyleTheme: targetId,
        ...(selectedEmotion ? { emotionTheme: targetId } : {}),
      });
    }
  }
  // 启动或更新资源包后，补一次内联同步，修复历史遗留的旧人设。
  syncSelectedThemes();
}
