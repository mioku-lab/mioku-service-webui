import crypto from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { logger } from "mioku";
import { readPackArchive } from "./archive";
import { downloadPackArchive } from "./catalog";
import { withPackEffects } from "./effects";
import { PackError } from "./errors";
import { findRemainingPackVersions, readInstalledMeta } from "./installed";
import { PACKS_ROOT, packInstallDir } from "./paths";
import { syncPersonaThemePacks } from "./persona-themes";
import {
  applyStickerPack,
  removeStickerPack,
} from "./sticker-assets";
import type {
  InstalledPack,
  PackKind,
  PackSource,
  ResourcePack,
} from "./types";

export { listInstalledPacks } from "./installed";

async function removePackDirectory(dir: string): Promise<void> {
  await fsPromises.rm(dir, { recursive: true, force: true });
  let current = path.dirname(dir);
  while (current.startsWith(`${PACKS_ROOT}${path.sep}`)) {
    try {
      await fsPromises.rmdir(current);
    } catch {
      break;
    }
    current = path.dirname(current);
  }
}

async function applyPersonaSelection(
  sourceId: string,
  packId: string,
): Promise<void> {
  await syncPersonaThemePacks({
    select: { sourceId, packId },
  });
}

export async function installPack(
  source: PackSource,
  pack: ResourcePack,
): Promise<{ pack: InstalledPack; alreadyInstalled: boolean }> {
  const dest = packInstallDir(source.id, pack.kind, pack.id, pack.version);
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

  const previousVersions = await findRemainingPackVersions(
    source.id,
    pack.kind,
    pack.id,
  );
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

    await withPackEffects(async () => {
      try {
        if (pack.kind === "persona") {
          await applyPersonaSelection(source.id, pack.id);
        } else {
          await applyStickerPack(
            { meta, dir: dest },
            { updateSelection: true },
          );
        }
      } catch (error) {
        await fsPromises.rm(dest, { recursive: true, force: true });
        if (pack.kind === "persona") {
          await syncPersonaThemePacks().catch(() => {});
        } else {
          const remaining = await findRemainingPackVersions(
            source.id,
            "sticker",
            pack.id,
          ).catch(() => []);
          if (remaining.length > 0) {
            await applyStickerPack(remaining[0], {
              updateSelection: false,
            }).catch(() => {});
          } else {
            await removeStickerPack(source.id, pack.id).catch(() => {});
          }
        }
        throw error;
      }

      for (const old of previousVersions) {
        if (path.resolve(old.dir) === path.resolve(dest)) continue;
        try {
          await removePackDirectory(old.dir);
        } catch (error) {
          logger.warn(`清理旧资源包版本失败 ${old.dir}: ${error}`);
        }
      }
    });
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
  const dest = packInstallDir(sourceId, kind, id, version);
  const meta = readInstalledMeta(path.join(dest, ".install.json"));
  if (!meta) return false;

  await withPackEffects(async () => {
    await removePackDirectory(dest);

    if (kind === "persona") {
      await syncPersonaThemePacks();
      return;
    }
    const remaining = await findRemainingPackVersions(
      sourceId,
      "sticker",
      id,
    );
    if (remaining.length === 0) {
      await removeStickerPack(sourceId, id);
    } else {
      await applyStickerPack(remaining[0], { updateSelection: false });
    }
  });
  return true;
}
