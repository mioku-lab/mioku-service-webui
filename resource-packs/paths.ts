import path from "node:path";
import { CHAT_DATA_DIR } from "../utils";
import { PackError } from "./errors";
import type { PackKind } from "./types";

export const PACKS_ROOT = path.join(CHAT_DATA_DIR, "packs");
export const MEME_ROOT = path.join(CHAT_DATA_DIR, "meme");

export const SOURCE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const PACK_ID_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
export const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function packInstallDir(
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
