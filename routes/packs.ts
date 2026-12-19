import type { Context } from "hono";
import { Hono } from "hono";
import { logger } from "mioku";
import { PackError } from "../resource-packs/errors";
import {
  clearIndexCache,
  loadSourcePacks,
} from "../resource-packs/catalog";
import {
  addSource,
  listSources,
  removeSource,
  updateSource,
} from "../resource-packs/sources";
import {
  installPack,
  listInstalledPacks,
  removeInstalledPack,
} from "../resource-packs/install";
import type {
  PackCatalog,
  PackCatalogError,
  PackKind,
  PackSourceInput,
} from "../resource-packs/types";

async function readBody(c: Context): Promise<Record<string, unknown>> {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new PackError("请求体需要是 JSON 对象");
  }
  return body as Record<string, unknown>;
}

function sourceInput(body: Record<string, unknown>): PackSourceInput {
  const input: PackSourceInput = {};
  for (const key of ["name", "repo", "indexUrl", "mirror"] as const) {
    if (!(key in body)) continue;
    if (typeof body[key] !== "string") {
      throw new PackError(`${key} 需要是字符串`);
    }
    input[key] = body[key];
  }
  return input;
}

function errorStatus(error: PackError): 400 | 404 | 409 | 502 {
  if (error.status === 404) return 404;
  if (error.status === 409) return 409;
  if (error.status === 502) return 502;
  return 400;
}

function fail(c: Context, error: unknown) {
  if (error instanceof PackError) {
    if (error.status >= 500) logger.warn(`[packs] ${error.message}`);
    return c.json({ ok: false, error: error.message }, errorStatus(error));
  }
  const message = error instanceof Error ? error.message : String(error);
  logger.error(`[packs] ${message}`);
  return c.json({ ok: false, error: message }, 500);
}

export function createPackRoutes() {
  const app = new Hono();

  app.get("/sources", (c) => {
    return c.json({ ok: true, data: listSources() });
  });

  app.post("/sources", async (c) => {
    try {
      const source = addSource(sourceInput(await readBody(c)));
      clearIndexCache();
      return c.json({ ok: true, data: source }, 201);
    } catch (error) {
      return fail(c, error);
    }
  });

  app.put("/sources/:id", async (c) => {
    try {
      const source = updateSource(
        c.req.param("id"),
        sourceInput(await readBody(c)),
      );
      clearIndexCache();
      return c.json({ ok: true, data: source });
    } catch (error) {
      return fail(c, error);
    }
  });

  app.delete("/sources/:id", (c) => {
    try {
      if (!removeSource(c.req.param("id"))) {
        throw new PackError("资源包源不存在", 404);
      }
      clearIndexCache();
      return c.json({ ok: true, data: null });
    } catch (error) {
      return fail(c, error);
    }
  });

  app.get("/catalog", async (c) => {
    try {
      const force = c.req.query("refresh") === "1";
      const sources = listSources();
      const results = await Promise.all(
        sources.map(async (source) => {
          try {
            return { packs: await loadSourcePacks(source, force), error: null };
          } catch (error) {
            return {
              packs: [],
              error: {
                sourceId: source.id,
                sourceName: source.name,
                message: error instanceof Error ? error.message : String(error),
              } satisfies PackCatalogError,
            };
          }
        }),
      );
      const data: PackCatalog = {
        packs: results.flatMap((result) => result.packs),
        errors: results
          .map((result) => result.error)
          .filter((error): error is PackCatalogError => Boolean(error)),
      };
      return c.json({ ok: true, data });
    } catch (error) {
      return fail(c, error);
    }
  });

  app.get("/installed", async (c) => {
    try {
      return c.json({ ok: true, data: await listInstalledPacks() });
    } catch (error) {
      return fail(c, error);
    }
  });

  app.post("/install", async (c) => {
    try {
      const body = await readBody(c);
      const sourceId = String(body.sourceId ?? "").trim();
      const id = String(body.id ?? "").trim();
      const version = String(body.version ?? "").trim();
      if (!sourceId || !id) throw new PackError("缺少资源包来源或 id");

      const source = listSources().find((item) => item.id === sourceId);
      if (!source) throw new PackError("资源包源不存在", 404);
      const pack = (await loadSourcePacks(source)).find(
        (item) => item.id === id,
      );
      if (!pack) throw new PackError("索引里没有这个资源包", 404);
      if (version && version !== pack.version) {
        throw new PackError("索引里的版本已经变化，请刷新后重试", 409);
      }

      const result = await installPack(source, pack);
      return c.json({ ok: true, data: result });
    } catch (error) {
      return fail(c, error);
    }
  });

  app.post("/uninstall", async (c) => {
    try {
      const body = await readBody(c);
      const sourceId = String(body.sourceId ?? "").trim();
      const id = String(body.id ?? "").trim();
      const version = String(body.version ?? "").trim();
      const kind = String(body.kind ?? "").trim() as PackKind;
      if (kind !== "persona" && kind !== "sticker") {
        throw new PackError("资源包类型不合法");
      }
      if (!(await removeInstalledPack(sourceId, kind, id, version))) {
        throw new PackError("资源包不存在", 404);
      }
      return c.json({ ok: true, data: null });
    } catch (error) {
      return fail(c, error);
    }
  });

  return app;
}
