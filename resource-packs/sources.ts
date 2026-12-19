import crypto from "node:crypto";
import fs from "node:fs";
import { PackError } from "./errors";
import type { PackSource, PackSourceInput } from "./types";
import {
  PACK_SOURCES_PATH,
  readJsonFile,
  writeJsonFile,
} from "../utils";

interface SourcesFile {
  schemaVersion: 1;
  sources: PackSource[];
}

const REPO_PREFIX = "https://github.com/mioku-lab/";
const OFFICIAL_SOURCES: PackSource[] = [
  {
    id: "official-persona",
    name: "Mioku 人格卡",
    repo: `${REPO_PREFIX}persona-packs`,
    indexUrl: `${REPO_PREFIX}persona-packs/releases/latest/download/index.json`,
    mirror: "",
    builtin: true,
  },
  {
    id: "official-sticker",
    name: "Mioku 表情包",
    repo: `${REPO_PREFIX}sticker-packs`,
    indexUrl: `${REPO_PREFIX}sticker-packs/releases/latest/download/index.json`,
    mirror: "",
    builtin: true,
  },
];

const SOURCE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function normalizeHttpUrl(value: string, label: string): string {
  const raw = String(value ?? "").trim();
  if (!raw) throw new PackError(`${label}不能为空`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new PackError(`${label}不是合法地址`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new PackError(`${label}只支持 http(s)`);
  }
  if (url.username || url.password) {
    throw new PackError(`${label}不能包含用户名或密码`);
  }
  return url.toString();
}

export function normalizeRepository(value: unknown): string {
  let raw = String(value ?? "").trim();
  if (!raw) return "";
  raw = raw.replace(/^git\+/, "");
  if (raw.startsWith("git@")) {
    const match = raw.match(/^git@([^:]+):(.+)$/);
    if (match) raw = `https://${match[1]}/${match[2]}`;
  } else if (raw.startsWith("ssh://git@")) {
    raw = raw.replace(/^ssh:\/\/git@/, "https://");
  }
  raw = raw.replace(/\/+$/, "").replace(/\.git$/, "");
  return normalizeHttpUrl(raw, "仓库地址");
}

function deriveIndexUrl(repo: string): string | null {
  if (!repo) return null;
  try {
    const url = new URL(repo);
    if (url.hostname !== "github.com") return null;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 2) return null;
    return `https://github.com/${parts[0]}/${parts[1]}/releases/latest/download/index.json`;
  } catch {
    return null;
  }
}

function normalizeMirror(value: unknown): string {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  if (!/^https?:\/\//.test(raw)) {
    throw new PackError("下载代理需要以 http(s):// 开头");
  }
  return raw;
}

function normalizeName(value: unknown, fallback: string): string {
  const name = String(value ?? "").trim();
  return (name || fallback).slice(0, 80);
}

function fallbackName(indexUrl: string): string {
  try {
    const url = new URL(indexUrl);
    const parts = url.pathname.split("/").filter(Boolean);
    if (url.hostname === "github.com" && parts[1]) return parts[1];
    return url.hostname;
  } catch {
    return "资源包源";
  }
}

function normalizeStoredSource(raw: unknown): PackSource | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as Record<string, unknown>;
  const id = String(source.id ?? "").trim();
  if (!SOURCE_ID_RE.test(id)) return null;
  try {
    const repo = normalizeRepository(source.repo);
    const indexUrl = normalizeHttpUrl(
      String(source.indexUrl ?? ""),
      "索引地址",
    );
    return {
      id,
      name: normalizeName(source.name, fallbackName(indexUrl)),
      repo,
      indexUrl,
      mirror: normalizeMirror(source.mirror),
      builtin: Boolean(source.builtin),
    };
  } catch {
    return null;
  }
}

function defaults(): SourcesFile {
  return {
    schemaVersion: 1,
    sources: OFFICIAL_SOURCES.map((source) => ({ ...source })),
  };
}

function writeFile(sources: PackSource[]): void {
  writeJsonFile(PACK_SOURCES_PATH, {
    schemaVersion: 1,
    sources,
  } satisfies SourcesFile);
}

function readFile(): SourcesFile {
  if (!fs.existsSync(PACK_SOURCES_PATH)) {
    const initial = defaults();
    writeFile(initial.sources);
    return initial;
  }
  const raw = readJsonFile<Partial<SourcesFile>>(PACK_SOURCES_PATH, {});
  const sources: PackSource[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(raw.sources) ? raw.sources : []) {
    const source = normalizeStoredSource(item);
    if (!source || seen.has(source.id)) continue;
    seen.add(source.id);
    sources.push(source);
  }
  return { schemaVersion: 1, sources };
}

function resolveInput(
  input: PackSourceInput,
  current?: PackSource,
): {
  repo: string;
  indexUrl: string;
  mirror: string;
  name: string;
} {
  const repo =
    input.repo !== undefined
      ? normalizeRepository(input.repo)
      : (current?.repo ?? "");
  let indexUrl: string | undefined;
  if (input.indexUrl !== undefined) {
    const raw = String(input.indexUrl).trim();
    indexUrl = raw ? normalizeHttpUrl(raw, "索引地址") : deriveIndexUrl(repo) ?? undefined;
    if (!indexUrl) {
      throw new PackError("索引地址不能为空，或填写 GitHub 仓库地址自动推导");
    }
  } else if (!current) {
    indexUrl = deriveIndexUrl(repo) ?? undefined;
    if (!indexUrl) {
      throw new PackError("需要提供索引地址，或填写 GitHub 仓库地址");
    }
  } else if (input.repo !== undefined && repo !== current.repo) {
    indexUrl = deriveIndexUrl(repo) ?? undefined;
    if (!indexUrl) {
      throw new PackError("这个仓库无法推导索引地址，请填写索引地址");
    }
  } else {
    indexUrl = current.indexUrl;
  }
  if (!indexUrl) throw new PackError("缺少索引地址");
  const mirror =
    input.mirror !== undefined
      ? normalizeMirror(input.mirror)
      : (current?.mirror ?? "");
  const name = normalizeName(
    input.name !== undefined ? input.name : current?.name,
    current?.name ?? fallbackName(indexUrl),
  );
  return { repo, indexUrl, mirror, name };
}

function sourceId(): string {
  return `src-${crypto.randomUUID().slice(0, 8)}`;
}

export function listSources(): PackSource[] {
  return readFile().sources;
}

export function addSource(input: PackSourceInput): PackSource {
  const data = readFile();
  const value = resolveInput(input);
  if (data.sources.some((source) => source.indexUrl === value.indexUrl)) {
    throw new PackError("这个索引已经添加过了", 409);
  }
  let id = sourceId();
  while (data.sources.some((source) => source.id === id)) id = sourceId();
  const source: PackSource = {
    id,
    ...value,
    builtin: false,
  };
  data.sources.push(source);
  writeFile(data.sources);
  return source;
}

export function updateSource(id: string, input: PackSourceInput): PackSource {
  const data = readFile();
  const index = data.sources.findIndex((source) => source.id === id);
  if (index === -1) throw new PackError("资源包源不存在", 404);
  const current = data.sources[index];
  const value = resolveInput(input, current);
  if (
    data.sources.some(
      (source) => source.id !== id && source.indexUrl === value.indexUrl,
    )
  ) {
    throw new PackError("这个索引已经添加过了", 409);
  }
  const next: PackSource = {
    ...current,
    ...value,
  };
  data.sources[index] = next;
  writeFile(data.sources);
  return next;
}

export function removeSource(id: string): boolean {
  const data = readFile();
  const next = data.sources.filter((source) => source.id !== id);
  if (next.length === data.sources.length) return false;
  writeFile(next);
  return true;
}
