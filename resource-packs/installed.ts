import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import {
  PACKS_ROOT,
  PACK_ID_RE,
  SOURCE_ID_RE,
  VERSION_RE,
  packInstallDir,
} from "./paths";
import type { InstalledPack } from "./types";

export interface InstalledPackEntry {
  meta: InstalledPack;
  dir: string;
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function readInstalledMeta(file: string): InstalledPack | null {
  try {
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<
      string,
      unknown
    >;
    const sourceId = readString(raw.sourceId);
    const kind = raw.kind;
    const id = readString(raw.id);
    const version = readString(raw.version);
    if (!SOURCE_ID_RE.test(sourceId) || !PACK_ID_RE.test(id)) return null;
    if (kind !== "persona" && kind !== "sticker") return null;
    if (!VERSION_RE.test(version)) return null;
    return {
      sourceId,
      sourceName: readString(raw.sourceName) || sourceId,
      id,
      kind,
      version,
      sha256: readString(raw.sha256),
      installedAt: Number(raw.installedAt) || 0,
      sourceRepository: readString(raw.sourceRepository),
      sourceIndexUrl: readString(raw.sourceIndexUrl),
    };
  } catch {
    return null;
  }
}

async function collectInstalled(): Promise<InstalledPackEntry[]> {
  const entries: InstalledPackEntry[] = [];

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 5) return;
    let children: fs.Dirent[];
    try {
      children = await fsPromises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const marker = children.find(
      (entry) => entry.isFile() && entry.name === ".install.json",
    );
    if (marker) {
      const meta = readInstalledMeta(path.join(dir, marker.name));
      if (meta) entries.push({ meta, dir });
      return;
    }
    for (const entry of children) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      await walk(path.join(dir, entry.name), depth + 1);
    }
  };

  await walk(PACKS_ROOT, 0);
  return entries;
}

export async function listInstalledPackDirs(): Promise<InstalledPackEntry[]> {
  const entries = await collectInstalled();
  return entries.sort((a, b) => b.meta.installedAt - a.meta.installedAt);
}

export async function listInstalledPacks(): Promise<InstalledPack[]> {
  const entries = await collectInstalled();
  return entries
    .map((entry) => entry.meta)
    .sort((a, b) => b.installedAt - a.installedAt);
}

export function installedPackDir(meta: InstalledPack): string {
  return packInstallDir(
    meta.sourceId,
    meta.kind,
    meta.id,
    meta.version,
  );
}

export async function findRemainingPackVersions(
  sourceId: string,
  kind: "persona" | "sticker",
  id: string,
): Promise<InstalledPackEntry[]> {
  const entries = await collectInstalled();
  return entries
    .filter(
      (entry) =>
        entry.meta.sourceId === sourceId &&
        entry.meta.kind === kind &&
        entry.meta.id === id,
    )
    .sort((a, b) => b.meta.installedAt - a.meta.installedAt);
}
