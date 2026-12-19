import crypto from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { CHAT_DATA_DIR } from "../utils";
import { readPackArchive } from "./archive";
import { downloadPackArchive } from "./catalog";
import { PackError } from "./errors";
import type {
  InstalledPack,
  PackKind,
  PackSource,
  ResourcePack,
} from "./types";

const PACKS_ROOT = path.join(CHAT_DATA_DIR, "packs");
const SOURCE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PACK_ID_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function installDir(
  sourceId: string,
  kind: PackKind,
  id: string,
  version: string,
): string {
  if (!SOURCE_ID_RE.test(sourceId)) throw new PackError("资源包源 id 不合法");
  if (kind !== "persona" && kind !== "sticker") {
    throw new PackError("资源包类型不合法");
  }
  if (!PACK_ID_RE.test(id)) throw new PackError("资源包 id 不合法");
  if (!VERSION_RE.test(version)) throw new PackError("资源包版本不合法");
  return path.join(PACKS_ROOT, sourceId, kind, id, version);
}

function readInstalledMeta(file: string): InstalledPack | null {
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

export async function listInstalledPacks(): Promise<InstalledPack[]> {
  const result: InstalledPack[] = [];

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 5) return;
    let entries: fs.Dirent[];
    try {
      entries = await fsPromises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const marker = entries.find(
      (entry) => entry.isFile() && entry.name === ".install.json",
    );
    if (marker) {
      const meta = readInstalledMeta(path.join(dir, marker.name));
      if (meta) result.push(meta);
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      await walk(path.join(dir, entry.name), depth + 1);
    }
  };

  await walk(PACKS_ROOT, 0);
  return result.sort((a, b) => b.installedAt - a.installedAt);
}

export async function installPack(
  source: PackSource,
  pack: ResourcePack,
): Promise<{ pack: InstalledPack; alreadyInstalled: boolean }> {
  const dest = installDir(source.id, pack.kind, pack.id, pack.version);
  const existing = readInstalledMeta(path.join(dest, ".install.json"));
  if (existing) {
    if (existing.sha256 === pack.sha256) {
      return { pack: existing, alreadyInstalled: true };
    }
    throw new PackError("这个版本已经安装，但内容哈希不一致", 409);
  }
  if (fs.existsSync(dest)) {
    throw new PackError("目标目录已存在且不是完整的资源包", 409);
  }

  const buffer = await downloadPackArchive(source, pack);
  const files = readPackArchive(buffer, pack);
  const parent = path.dirname(dest);
  const temp = path.join(parent, `.tmp-${crypto.randomUUID()}`);

  await fsPromises.mkdir(parent, { recursive: true });
  await fsPromises.mkdir(temp, { recursive: true });
  try {
    for (const [rel, data] of files) {
      const target = path.join(temp, ...rel.split("/"));
      await fsPromises.mkdir(path.dirname(target), { recursive: true });
      await fsPromises.writeFile(target, data);
    }
    const installedAt = Date.now();
    const meta: InstalledPack = {
      sourceId: source.id,
      sourceName: source.name,
      id: pack.id,
      kind: pack.kind,
      version: pack.version,
      sha256: pack.sha256,
      installedAt,
      sourceRepository: source.repo,
      sourceIndexUrl: source.indexUrl,
    };
    await fsPromises.writeFile(
      path.join(temp, ".install.json"),
      `${JSON.stringify(meta, null, 2)}\n`,
    );
    await fsPromises.rename(temp, dest);
    return { pack: meta, alreadyInstalled: false };
  } catch (error) {
    await fsPromises.rm(temp, { recursive: true, force: true });
    throw error;
  }
}

export async function removeInstalledPack(
  sourceId: string,
  kind: PackKind,
  id: string,
  version: string,
): Promise<boolean> {
  const dest = installDir(sourceId, kind, id, version);
  const meta = readInstalledMeta(path.join(dest, ".install.json"));
  if (!meta) return false;
  await fsPromises.rm(dest, { recursive: true, force: true });

  let current = path.dirname(dest);
  while (current.startsWith(`${PACKS_ROOT}${path.sep}`)) {
    try {
      await fsPromises.rmdir(current);
    } catch {
      break;
    }
    current = path.dirname(current);
  }
  return true;
}
