import crypto from "node:crypto";
import { logger } from "mioku";
import { PackError } from "./errors";
import type { PackSource, ResourcePack } from "./types";

const INDEX_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const PACK_ID_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const SHA256_RE = /^[a-f0-9]{64}$/i;

const cache = new Map<
  string,
  { expiresAt: number; packs: ResourcePack[] }
>();

function cacheKey(source: PackSource): string {
  return `${source.id}|${source.indexUrl}|${source.mirror}`;
}

export function clearIndexCache(sourceId?: string): void {
  if (!sourceId) {
    cache.clear();
    return;
  }
  for (const key of [...cache.keys()]) {
    if (key.startsWith(`${sourceId}|`)) cache.delete(key);
  }
}

function isGithubHost(hostname: string): boolean {
  return (
    hostname === "github.com" ||
    hostname === "raw.githubusercontent.com" ||
    hostname === "objects.githubusercontent.com"
  );
}

function mirroredUrl(mirror: string, url: string): string {
  if (mirror.includes("{url}")) return mirror.replaceAll("{url}", url);
  return `${mirror.replace(/\/+$/, "")}/${url}`;
}

/** 镜像在前，直连兜底；只改写 GitHub 地址。 */
export function buildCandidateUrls(source: PackSource, url: string): string[] {
  const direct = new URL(url);
  if (!/^https?:$/.test(direct.protocol)) {
    throw new PackError("资源地址只支持 http(s)");
  }
  if (!source.mirror || !isGithubHost(direct.hostname)) return [direct.toString()];
  const mirrored = mirroredUrl(source.mirror, direct.toString());
  return mirrored === direct.toString() ? [direct.toString()] : [mirrored, direct.toString()];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function readHttpUrl(value: unknown): string {
  const raw = readString(value);
  if (!raw) return "";
  try {
    const url = new URL(raw);
    return /^https?:$/.test(url.protocol) ? url.toString() : "";
  } catch {
    return "";
  }
}

function readTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => readString(item))
    .filter(Boolean)
    .slice(0, 20);
}

function normalizePack(
  raw: unknown,
  source: PackSource,
): ResourcePack | null {
  if (!isRecord(raw)) return null;
  const id = readString(raw.id);
  if (!PACK_ID_RE.test(id)) return null;
  const kind = raw.kind;
  if (kind !== "persona" && kind !== "sticker") return null;
  const version = readString(raw.version);
  if (!version) return null;
  const url = readHttpUrl(raw.url);
  const sha256 = readString(raw.sha256);
  if (!url || !SHA256_RE.test(sha256)) return null;

  const avatar = readHttpUrl(raw.avatar);
  const compatibility = isRecord(raw.compatibility)
    ? {
        minChatVersion: readString(raw.compatibility.minChatVersion) || undefined,
      }
    : undefined;

  return {
    sourceId: source.id,
    sourceName: source.name,
    id,
    kind,
    title: readString(raw.title) || id,
    description: readString(raw.description),
    tags: readTags(raw.tags),
    license: readString(raw.license) || "未声明",
    version,
    url,
    sha256: sha256.toLowerCase(),
    size:
      typeof raw.size === "number" && Number.isFinite(raw.size) && raw.size > 0
        ? raw.size
        : 0,
    ...(avatar ? { avatar: buildCandidateUrls(source, avatar)[0] } : {}),
    ...(compatibility?.minChatVersion ? { compatibility } : {}),
  };
}

function normalizeIndex(data: unknown, source: PackSource): ResourcePack[] {
  if (!isRecord(data) || data.schemaVersion !== 1) {
    throw new PackError("索引格式不正确");
  }
  if (!Array.isArray(data.packs)) {
    throw new PackError("索引缺少 packs");
  }

  const packs: ResourcePack[] = [];
  const seen = new Set<string>();
  for (const item of data.packs) {
    const pack = normalizePack(item, source);
    if (!pack || seen.has(pack.id)) continue;
    seen.add(pack.id);
    packs.push(pack);
  }
  return packs.sort((a, b) => a.title.localeCompare(b.title));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function fetchText(
  url: string,
  timeoutMs: number,
  maxBytes: number,
): Promise<string> {
  const res = await fetch(url, {
    headers: {
      Accept: "application/json",
      "User-Agent": "mioku-webui",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const length = Number(res.headers.get("content-length") || 0);
  if (length > maxBytes) throw new Error("索引文件过大");
  const text = await res.text();
  if (Buffer.byteLength(text) > maxBytes) throw new Error("索引文件过大");
  return text;
}

export async function loadSourcePacks(
  source: PackSource,
  force = false,
): Promise<ResourcePack[]> {
  const key = cacheKey(source);
  const cached = cache.get(key);
  if (!force && cached && cached.expiresAt > Date.now()) {
    return cached.packs;
  }

  let lastError = "未知错误";
  for (const url of buildCandidateUrls(source, source.indexUrl)) {
    try {
      const text = await fetchText(url, INDEX_TIMEOUT_MS, MAX_INDEX_BYTES);
      const packs = normalizeIndex(JSON.parse(text), source);
      cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, packs });
      return packs;
    } catch (error) {
      lastError = errorMessage(error);
      logger.debug(`读取资源包索引失败 (${url}): ${lastError}`);
    }
  }
  throw new PackError(`读取 ${source.name} 的索引失败：${lastError}`, 502);
}

export async function downloadPackArchive(
  source: PackSource,
  pack: ResourcePack,
): Promise<Buffer> {
  let lastError = "未知错误";
  for (const url of buildCandidateUrls(source, pack.url)) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "mioku-webui" },
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const length = Number(res.headers.get("content-length") || 0);
      if (length > MAX_ARCHIVE_BYTES) throw new Error("资源包过大");
      const buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.length > MAX_ARCHIVE_BYTES) throw new Error("资源包过大");
      const digest = crypto.createHash("sha256").update(buffer).digest("hex");
      if (digest !== pack.sha256) throw new Error("SHA-256 校验失败");
      return buffer;
    } catch (error) {
      lastError = errorMessage(error);
      logger.debug(`下载资源包失败 (${url}): ${lastError}`);
    }
  }
  throw new PackError(`下载 ${pack.id} 失败：${lastError}`, 502);
}
