import { Hono } from "hono";
import { logger } from "mioku";
import { getAgentConfig, updateAgentConfig } from "../system";
import { createAgentSkillRoutes } from "./agent-skills";
import aiService from "mioku-service-ai";

const PERMISSION_LEVELS = new Set([
  "read-only",
  "workspace-write",
  "auto",
  "full",
  "yolo",
]);

function normalizeIdList(input: unknown): number[] {
  if (!Array.isArray(input)) return [];
  return Array.from(
    new Set(
      input
        .map((item) => Math.floor(Number(item)))
        .filter((id: number) => Number.isFinite(id) && id > 0),
    ),
  );
}

function sanitizeAccess(input: any): any {
  const access = input && typeof input === "object" ? input : {};
  return {
    allowAdmins: Boolean(access.allowAdmins),
    users: normalizeIdList(access.users),
  };
}

/**
 * 保存时只做「不该写进这个文件」的剔除，不补默认值。
 *
 * 默认值由 agent 插件在 `registerConfig` 时登记、读取时深合并
 * （`mergeAgentConfig`）——这里再抄一份，加字段时就会两边漂移。
 */
function sanitizeBaseForSave(body: any): any {
  if (!body || typeof body !== "object") return body;
  const next = { ...body };
  delete next.persona;
  delete next.roleBindings;
  if (next.access !== undefined) next.access = sanitizeAccess(next.access);
  if (typeof next.workspaceDir === "string") {
    next.workspaceDir = next.workspaceDir.trim();
  }
  if (typeof next.model === "string") next.model = next.model.trim();
  if (!PERMISSION_LEVELS.has(next.permissionLevel)) delete next.permissionLevel;
  return next;
}

function sanitizeSettingsForSave(body: any): any {
  if (!body || typeof body !== "object") return body;
  const next = { ...body };
  // 这两个属于 chat 插件的 base 配置，老版本 UI 可能还会带上来
  delete next.temperature;
  delete next.enableMediaRecognition;
  if (
    next.skills &&
    typeof next.skills === "object" &&
    Array.isArray(next.skills.extraRoots)
  ) {
    next.skills = {
      ...next.skills,
      extraRoots: next.skills.extraRoots
        .map((item: unknown) => String(item ?? "").trim())
        .filter(Boolean),
    };
  }
  return next;
}

function getAIApi() {
  return aiService?.api as any;
}

export function createAgentRoutes() {
  const app = new Hono();

  app.route("/skills", createAgentSkillRoutes());

  app.get("/base", (c) =>
    c.json({ ok: true, data: getAgentConfig("base.json") }),
  );

  app.put("/base", async (c) => {
    const body = sanitizeBaseForSave(await c.req.json());
    logger.info(`[webui-action] agent.base.update`, {
      permissionLevel: body?.permissionLevel,
    });
    return c.json({ ok: true, data: updateAgentConfig("base.json", body) });
  });

  // 记忆配置由 agent 插件自己归一化，这里只做读写
  app.get("/memory", (c) =>
    c.json({ ok: true, data: getAgentConfig("memory.json") }),
  );

  app.put("/memory", async (c) => {
    const body = await c.req.json();
    logger.info(`[webui-action] agent.memory.update`, {
      enabled: body?.enabled,
      retentionMonths: body?.retentionMonths,
    });
    return c.json({ ok: true, data: updateAgentConfig("memory.json", body) });
  });

  app.get("/settings", (c) =>
    c.json({ ok: true, data: getAgentConfig("settings.json") }),
  );

  app.put("/settings", async (c) => {
    const body = sanitizeSettingsForSave(await c.req.json());
    logger.info(`[webui-action] agent.settings.update`);
    return c.json({ ok: true, data: updateAgentConfig("settings.json", body) });
  });

  app.get("/status", (c) => {
    const api = getAIApi();
    const bindings = api?.getRoleBindings?.() ?? {};
    const base = getAgentConfig("base.json");
    return c.json({
      ok: true,
      data: {
        aiConfigured: Boolean(bindings.main),
        mainModel: bindings.main ?? "",
        permissionLevel: base?.permissionLevel ?? "workspace-write",
        workspaceDir: base?.workspaceDir ?? "",
      },
    });
  });

  return app;
}
