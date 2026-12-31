import { Hono } from "hono";
import { getPluginRuntimeState, logger } from "mioku";
import { getChatConfig, updateChatConfig } from "../system";
import { listStickerCatalog } from "../database";
import {
  readThemeCatalog,
  updateThemeSelection,
  writeCustomThemes,
} from "../theme-packs";
import aiService from "mioku-service-ai";
import type { AIModelRole, AIProtocol, AIUsageRange } from "mioku";

const usageRanges = new Set<AIUsageRange>(["today", "7d", "30d"]);
const protocols = new Set<AIProtocol>([
  "openai-chat",
  "openai-response",
  "anthropic",
  "gemini",
]);
const roles = new Set<AIModelRole>(["main", "working", "vision"]);
const MAX_MEMORY_IMPORT_CHARS = 64 * 1024 * 1024;

interface ChatMemoryTransferApi {
  exportMemories(format?: "mioku" | "astrbot"): unknown;
  importMemories(input: { content: string; groupId?: string }): Promise<{
    added: number;
    skipped: number;
    invalid: number;
    missingGroup: number;
    profiles: number;
  }>;
}

function getChatMemoryApi(): ChatMemoryTransferApi | undefined {
  const state = getPluginRuntimeState<{ memory?: ChatMemoryTransferApi }>(
    "chat",
  );
  return state?.memory;
}

function memoryExportFilename(format: "mioku" | "astrbot"): string {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return format === "astrbot"
    ? `astrbot-memory-${stamp}.json`
    : `mioku-memory-${stamp}.json`;
}

function getAIApi() {
  return aiService?.api as any;
}

function stripDeadPersonalizationKeys(input: any): any {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const data: Record<string, any> = { ...input };

  delete data.memory;
  delete data.planner;

  if (
    data.topic &&
    typeof data.topic === "object" &&
    !Array.isArray(data.topic)
  ) {
    const topic = { ...data.topic };
    delete topic.timeThresholdMs;
    delete topic.messageThreshold;
    delete topic.maxTopicsPerSession;
    data.topic = topic;
  }

  if (
    data.expression &&
    typeof data.expression === "object" &&
    !Array.isArray(data.expression)
  ) {
    const expression = { ...data.expression };
    delete expression.maxExpressions;
    data.expression = expression;
  }

  if (
    data.emoji &&
    typeof data.emoji === "object" &&
    !Array.isArray(data.emoji)
  ) {
    const emoji = { ...data.emoji };
    delete emoji.useAISelection;
    for (const key of ["characters", "stickers", "folders"] as const) {
      if (!Array.isArray(emoji[key])) continue;
      emoji[key] = emoji[key]
        .map((item: unknown) => String(item ?? "").trim())
        .filter(Boolean);
    }
    data.emoji = emoji;
  }

  data.typo = sanitizeTypoForSave(data.typo);
  data.selfCorrection = sanitizeSelfCorrectionForSave(data.selfCorrection);

  return data;
}

function sanitizeBaseForSave(body: any): any {
  if (!body || typeof body !== "object") return body;
  const next = { ...body };
  delete next.apiUrl;
  delete next.apiKey;
  delete next.model;
  delete next.workingModel;
  delete next.multimodalWorkingModel;
  delete next.isMultimodal;
  delete next.mainSupportsVision;
  return next;
}

function clampProbability(value: unknown, fallback = 0): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(1, Math.max(0, num));
}

function clampInt(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  const num = Math.floor(Number(value));
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function sanitizeTypoForSave(input: any): any {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return undefined;
  }
  return {
    enabled: Boolean(input.enabled),
    probability: clampProbability(input.probability),
    maxPerTurn: clampInt(input.maxPerTurn, 0, 3, 1),
    minChars: clampInt(input.minChars, 1, 80, 6),
  };
}

function sanitizeSelfCorrectionForSave(input: any): any {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return undefined;
  }
  return {
    enabled: Boolean(input.enabled),
    probability: clampProbability(
      input.probability ?? input.typoCorrectionProbability,
    ),
  };
}

export function createAIRoutes() {
  const app = new Hono();

  app.get("/base", (c) => {
    const data = getChatConfig("base.json") || {};
    const api = getAIApi();
    const rolesData = api?.getRoleBindings?.() ?? {};
    const models = api?.listModels?.() ?? [];
    const pickModelId = (full?: string) => {
      if (!full) return "";
      const idx = full.indexOf("/");
      return idx > 0 ? full.slice(idx + 1) : full;
    };
    const main = models.find((item: any) => item.id === rolesData.main);
    const vision = models.find((item: any) => item.id === rolesData.vision);
    const working =
      models.find((item: any) => item.id === rolesData.working) || main;
    const fallbackVision = vision || working;
    const isMultimodal = rolesData.vision
      ? vision
        ? Boolean(vision.capabilities?.includes?.("vision"))
        : true
      : Boolean(fallbackVision?.capabilities?.includes?.("vision"));
    return c.json({
      ok: true,
      data: {
        ...data,
        model: pickModelId(rolesData.main) || data.model || "",
        workingModel: pickModelId(rolesData.working) || data.workingModel || "",
        multimodalWorkingModel:
          pickModelId(rolesData.vision) ||
          pickModelId(rolesData.working) ||
          pickModelId(rolesData.main) ||
          data.multimodalWorkingModel ||
          "",
        isMultimodal,
        mainSupportsVision: Boolean(main?.capabilities?.includes?.("vision")),
        providersManaged: true,
      },
    });
  });

  app.put("/base", async (c) => {
    const body = sanitizeBaseForSave(await c.req.json());
    logger.info(`[webui-action] ai.base.update`);
    return c.json({ ok: true, data: updateChatConfig("base.json", body) });
  });

  app.get("/themes", (c) => {
    return c.json({ ok: true, data: readThemeCatalog() });
  });

  app.put("/themes", async (c) => {
    logger.info(`[webui-action] ai.themes.update`);
    return c.json({ ok: true, data: writeCustomThemes(await c.req.json()) });
  });

  app.put("/themes/selection", async (c) => {
    logger.info(`[webui-action] ai.themes.select`);
    return c.json({
      ok: true,
      data: updateThemeSelection(await c.req.json()),
    });
  });

  app.get("/personalization", (c) => {
    const data = stripDeadPersonalizationKeys(
      getChatConfig("personalization.json"),
    );
    return c.json({ ok: true, data });
  });
  app.put("/personalization", async (c) => {
    const body = stripDeadPersonalizationKeys(await c.req.json());
    logger.info(`[webui-action] ai.personalization.update`);
    return c.json({
      ok: true,
      data: updateChatConfig("personalization.json", body),
    });
  });

  // 记忆配置由 chat 插件自己归一化（缺字段/坏值在读取时兜底），这里只做读写
  app.get("/memory", (c) =>
    c.json({ ok: true, data: getChatConfig("memory.json") }),
  );
  app.put("/memory", async (c) => {
    const body = await c.req.json();
    logger.info(`[webui-action] ai.memory.update`, {
      enabled: body?.enabled,
      retentionMonths: body?.retentionMonths,
    });
    return c.json({ ok: true, data: updateChatConfig("memory.json", body) });
  });

  app.get("/memory/export", (c) => {
    const api = getChatMemoryApi();
    if (!api?.exportMemories) {
      return c.json({ ok: false, error: "CHAT_MEMORY_UNAVAILABLE" }, 503);
    }
    const raw = c.req.query("format");
    const format: "mioku" | "astrbot" =
      raw === "astrbot" || raw === "mnemosyne" ? "astrbot" : "mioku";
    logger.info(`[webui-action] ai.memory.export`, { format });
    return c.json({
      ok: true,
      data: api.exportMemories(format),
      filename: memoryExportFilename(format),
    });
  });

  app.post("/memory/import", async (c) => {
    const api = getChatMemoryApi();
    if (!api?.importMemories) {
      return c.json({ ok: false, error: "CHAT_MEMORY_UNAVAILABLE" }, 503);
    }
    const body = (await c.req.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const content = typeof body?.content === "string" ? body.content : "";
    if (!content.trim()) {
      return c.json({ ok: false, error: "MEMORY_CONTENT_REQUIRED" }, 400);
    }
    if (content.length > MAX_MEMORY_IMPORT_CHARS) {
      return c.json({ ok: false, error: "MEMORY_IMPORT_TOO_LARGE" }, 413);
    }
    const groupId =
      typeof body?.groupId === "string" ? body.groupId.trim() : "";
    try {
      const result = await api.importMemories({
        content,
        ...(groupId ? { groupId } : {}),
      });
      logger.info(`[webui-action] ai.memory.import`, result);
      return c.json({ ok: true, data: result });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "MEMORY_IMPORT_FAILED";
      logger.error(`[webui-action] ai.memory.import failed: ${message}`);
      return c.json({ ok: false, error: message }, 400);
    }
  });

  app.get("/settings", (c) =>
    c.json({ ok: true, data: getChatConfig("settings.json") }),
  );
  app.put("/settings", async (c) => {
    const body = await c.req.json();
    logger.info(`[webui-action] ai.settings.update`);
    return c.json({
      ok: true,
      data: updateChatConfig("settings.json", body),
    });
  });

  app.get("/providers", (c) => {
    const api = getAIApi();
    if (!api?.listProviders) {
      return c.json({ ok: false, error: "AI_SERVICE_UNAVAILABLE" }, 503);
    }
    const providers = api.listProviders().map((item: any) => ({
      ...item,
      apiKey: item.apiKey ? "***" : "",
      hasApiKey: Boolean(item.apiKey),
    }));
    return c.json({ ok: true, data: providers });
  });

  app.post("/providers", async (c) => {
    const api = getAIApi();
    if (!api?.createProvider) {
      return c.json({ ok: false, error: "AI_SERVICE_UNAVAILABLE" }, 503);
    }
    const body = await c.req.json();
    const protocol = String(body?.protocol || "openai-chat") as AIProtocol;
    if (!protocols.has(protocol)) {
      return c.json({ ok: false, error: "INVALID_PROTOCOL" }, 400);
    }
    logger.info(`[webui-action] ai.provider.create`, {
      name: body?.name,
      protocol,
    });
    const created = await api.createProvider({
      id: body?.id,
      name: body?.name,
      protocol,
      apiUrl: body?.apiUrl,
      apiKey: body?.apiKey,
      enabled: body?.enabled !== false,
      headers: body?.headers,
    });
    return c.json({
      ok: true,
      data: {
        ...created,
        apiKey: created.apiKey ? "***" : "",
        hasApiKey: Boolean(created.apiKey),
      },
    });
  });

  app.put("/providers/:id", async (c) => {
    const api = getAIApi();
    if (!api?.updateProvider) {
      return c.json({ ok: false, error: "AI_SERVICE_UNAVAILABLE" }, 503);
    }
    const id = c.req.param("id");
    const body = await c.req.json();
    logger.info(`[webui-action] ai.provider.update`, { id });
    const patch: Record<string, unknown> = { ...body };
    if (patch.apiKey === "***" || patch.apiKey === "") delete patch.apiKey;
    if (patch.protocol && !protocols.has(patch.protocol as AIProtocol)) {
      return c.json({ ok: false, error: "INVALID_PROTOCOL" }, 400);
    }
    const updated = await api.updateProvider(id, patch);
    return c.json({
      ok: true,
      data: {
        ...updated,
        apiKey: updated.apiKey ? "***" : "",
        hasApiKey: Boolean(updated.apiKey),
      },
    });
  });

  app.delete("/providers/:id", (c) => {
    const api = getAIApi();
    if (!api?.removeProvider) {
      return c.json({ ok: false, error: "AI_SERVICE_UNAVAILABLE" }, 503);
    }
    const id = c.req.param("id");
    logger.info(`[webui-action] ai.provider.remove`, { id });
    return c.json({ ok: Boolean(api.removeProvider(id)) });
  });

  app.post("/providers/:id/test", async (c) => {
    const api = getAIApi();
    if (!api?.testProvider) {
      return c.json({ ok: false, error: "AI_SERVICE_UNAVAILABLE" }, 503);
    }
    const id = c.req.param("id");
    logger.info(`[webui-action] ai.provider.test`, { id });
    const result = await api.testProvider(id);
    return c.json({ ok: true, data: result });
  });

  app.post("/providers/:id/models/refresh", async (c) => {
    const api = getAIApi();
    if (!api?.refreshModels) {
      return c.json({ ok: false, error: "AI_SERVICE_UNAVAILABLE" }, 503);
    }
    const id = c.req.param("id");
    logger.info(`[webui-action] ai.models.refresh`, { id });
    const models = await api.refreshModels(id);
    return c.json({ ok: true, data: models });
  });

  app.get("/models", (c) => {
    const api = getAIApi();
    if (!api?.listModels) {
      return c.json({ ok: false, error: "AI_SERVICE_UNAVAILABLE" }, 503);
    }
    const providerId = c.req.query("providerId") || undefined;
    return c.json({ ok: true, data: api.listModels(providerId) });
  });

  app.post("/models", async (c) => {
    const api = getAIApi();
    if (!api?.registerCustomModel) {
      return c.json({ ok: false, error: "AI_SERVICE_UNAVAILABLE" }, 503);
    }
    const body = await c.req.json();
    logger.info(`[webui-action] ai.model.create`, {
      providerId: body?.providerId,
      modelId: body?.modelId,
    });
    const model = api.registerCustomModel({
      providerId: body?.providerId,
      modelId: body?.modelId,
      name: body?.name,
      capabilities: body?.capabilities,
      thinkingLevel: body?.thinkingLevel,
    });
    return c.json({ ok: true, data: model });
  });

  app.put("/models/:id", async (c) => {
    const api = getAIApi();
    if (!api?.setModelThinkingLevel) {
      return c.json({ ok: false, error: "AI_SERVICE_UNAVAILABLE" }, 503);
    }
    const id = decodeURIComponent(c.req.param("id"));
    const body = await c.req.json();
    const rawLevel = body?.thinkingLevel;
    const level =
      rawLevel === null || rawLevel === undefined || rawLevel === ""
        ? undefined
        : String(rawLevel);
    logger.info(`[webui-action] ai.model.thinking.update`, {
      id,
      level: level ?? "(default)",
    });
    const ok = api.setModelThinkingLevel(id, level as any);
    return c.json({ ok });
  });

  app.delete("/models/:id", (c) => {
    const api = getAIApi();
    if (!api?.removeModel && !api?.removeCustomModel) {
      return c.json({ ok: false, error: "AI_SERVICE_UNAVAILABLE" }, 503);
    }
    const id = decodeURIComponent(c.req.param("id"));
    logger.info(`[webui-action] ai.model.remove`, { id });
    const ok = api.removeModel
      ? Boolean(api.removeModel(id))
      : Boolean(api.removeCustomModel(id));
    return c.json({ ok });
  });

  app.get("/roles", (c) => {
    const api = getAIApi();
    if (!api?.getRoleBindings) {
      return c.json({ ok: false, error: "AI_SERVICE_UNAVAILABLE" }, 503);
    }
    return c.json({ ok: true, data: api.getRoleBindings() });
  });

  app.get("/fallback", (c) => {
    const api = getAIApi();
    const chain = api?.getMainFallbackChain?.() ?? [];
    return c.json({
      ok: true,
      data: {
        fallback: chain,
        liveFallback: chain,
      },
    });
  });

  app.put("/fallback", async (c) => {
    const api = getAIApi();
    if (!api?.setMainFallbackChain) {
      return c.json({ ok: false, error: "AI_SERVICE_UNAVAILABLE" }, 503);
    }
    const body = await c.req.json();
    const raw = Array.isArray(body?.fallback) ? body.fallback : [];
    const fallback = Array.from(
      new Set(
        raw
          .map((id: unknown) => String(id || "").trim())
          .filter((id: string) => id.includes("/") && id.length > 1),
      ),
    );
    logger.info(`[webui-action] ai.fallback.update`, {
      count: fallback.length,
    });
    api.setMainFallbackChain(fallback);
    const live = api.getMainFallbackChain?.() ?? fallback;
    return c.json({ ok: true, data: { fallback: live, liveFallback: live } });
  });

  app.put("/roles", async (c) => {
    const api = getAIApi();
    if (!api?.setRoleBinding) {
      return c.json({ ok: false, error: "AI_SERVICE_UNAVAILABLE" }, 503);
    }
    const body = await c.req.json();
    logger.info(`[webui-action] ai.roles.update`, body);
    for (const role of ["main", "working", "vision"] as AIModelRole[]) {
      if (!(role in (body || {}))) continue;
      const value = body[role];
      if (value === null || value === undefined || value === "") {
        api.setRoleBinding(role, undefined);
      } else {
        api.setRoleBinding(role, String(value));
      }
    }
    return c.json({ ok: true, data: api.getRoleBindings() });
  });

  app.get("/instances", (c) => {
    const api = getAIApi();
    if (api?.listInstances) {
      return c.json({ ok: true, data: api.listInstances() });
    }
    const names = api?.list?.() ?? [];
    return c.json({ ok: true, data: names.map((name: string) => ({ name })) });
  });

  app.post("/instances", async (c) => {
    const body = await c.req.json();
    logger.info(`[webui-action] ai.instance.create`, {
      name: body?.name,
      providerId: body?.providerId,
      modelId: body?.modelId,
    });
    const api = getAIApi();
    if (api?.createInstance && body?.providerId && body?.modelId) {
      await api.createInstance({
        name: body.name,
        providerId: body.providerId,
        modelId: body.modelId,
        role: roles.has(body.role) ? body.role : undefined,
      });
      return c.json({ ok: true, data: api.listInstances?.() ?? api.list?.() });
    }
    if (!api?.create) {
      return c.json({ ok: false, error: "AI_SERVICE_UNAVAILABLE" }, 503);
    }
    await api.create({
      name: body.name,
      apiUrl: body.apiUrl,
      apiKey: body.apiKey,
      modelType: body.modelType || "text",
      model: body.model,
    });
    return c.json({ ok: true, data: api.list() });
  });

  app.delete("/instances/:name", (c) => {
    const name = c.req.param("name");
    logger.info(`[webui-action] ai.instance.remove`, { name });
    const ok = getAIApi()?.remove?.(name);
    return c.json({ ok: Boolean(ok) });
  });

  app.post("/default/:name", (c) => {
    const name = c.req.param("name");
    logger.info(`[webui-action] ai.instance.set-default`, { name });
    const ok = getAIApi()?.setDefault?.(name);
    return c.json({ ok: Boolean(ok) });
  });

  app.get("/skills", (c) => {
    const api = getAIApi();
    const skills = api?.getAllSkills?.();
    const tools = api?.getAllTools?.();
    return c.json({
      ok: true,
      data: {
        skills: skills ? Array.from(skills.keys()) : [],
        tools: tools ? Array.from(tools.keys()) : [],
      },
    });
  });

  app.get("/stickers", (c) => c.json({ ok: true, data: listStickerCatalog() }));

  app.get("/usage", (c) => {
    const api = getAIApi();
    if (!api?.getUsageSummary) {
      return c.json({ ok: false, error: "AI_USAGE_UNAVAILABLE" }, 503);
    }

    const rawRange = c.req.query("range");
    const range: AIUsageRange =
      rawRange && usageRanges.has(rawRange as AIUsageRange)
        ? (rawRange as AIUsageRange)
        : "today";
    const rawBotId = c.req.query("botId");
    const botId = rawBotId && rawBotId !== "all" ? Number(rawBotId) : undefined;

    if (botId !== undefined && !Number.isFinite(botId)) {
      return c.json({ ok: false, error: "INVALID_BOT_ID" }, 400);
    }

    return c.json({
      ok: true,
      data: api.getUsageSummary({ range, botId }),
    });
  });

  return app;
}
