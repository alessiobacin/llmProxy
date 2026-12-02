"use strict";

/**
 * Image and video generation through media providers (today: kie.ai).
 *
 * A provider is a media provider when its kind has an adapter here AND the account is flagged
 * `image` and/or `video` (provider:add --img / --vid). Media providers are never part of the chat
 * chain. Generation goes through the same load balancer as chat, so simultaneous requests spread
 * over the accounts, a failing one is demoted, and an account out of credit stays at the bottom.
 */

const KIE_BASE_URL = "https://api.kie.ai/api/v1";

/** Provider kinds that have a media adapter, and what they can make. */
const MEDIA_PROVIDER_KINDS = {
  kie: { image: true, video: true },
};

const DEFAULT_MEDIA_MODELS = {
  kie: { image: "nano-banana-2", video: "veo3_fast" },
};

/** Model names an OpenAI client sends by habit: they mean "whatever this provider uses by default". */
const GENERIC_MEDIA_MODELS = new Set([
  "", "default", "auto", "llmproxy",
  "dall-e-2", "dall-e-3", "gpt-image-1", "gpt-image-1.5", "gpt-image-1-mini",
  "sora", "sora-2", "sora-2-pro",
]);

const ASPECT_RATIOS = [
  ["1:1", 1], ["16:9", 16 / 9], ["9:16", 9 / 16], ["4:3", 4 / 3], ["3:4", 3 / 4],
  ["3:2", 3 / 2], ["2:3", 2 / 3], ["21:9", 21 / 9],
];

function providerKind(provider) {
  return String(provider?.provider || provider?.kind || "").toLowerCase();
}

/** Accounts of a media-only kind (kie) never take part in chat, flagged or not. */
function isMediaKind(provider) {
  return Boolean(MEDIA_PROVIDER_KINDS[providerKind(provider)]);
}

function isMediaProvider(provider, kind) {
  const caps = MEDIA_PROVIDER_KINDS[providerKind(provider)];
  if (!caps || !provider?.access_token || provider.disabled) return false;
  if (kind) return caps[kind] === true && provider[kind] === true;
  return (caps.image && provider.image === true) || (caps.video && provider.video === true);
}

function sizeToAspectRatio(size) {
  const match = /^\s*(\d+)\s*[x×:]\s*(\d+)\s*$/i.exec(String(size ?? ""));
  if (!match) return undefined;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!width || !height) return undefined;
  const ratio = width / height;
  let best = ASPECT_RATIOS[0];
  for (const candidate of ASPECT_RATIOS) {
    if (Math.abs(Math.log(ratio / candidate[1])) < Math.abs(Math.log(ratio / best[1]))) best = candidate;
  }
  return best[0];
}

function resolveMediaModel(provider, kind, requested) {
  const wanted = String(requested ?? "").trim();
  if (wanted && !GENERIC_MEDIA_MODELS.has(wanted.toLowerCase())) return wanted;
  const own = String(provider?.[`${kind}_model`] || "").trim();
  if (own) return own;
  return DEFAULT_MEDIA_MODELS[providerKind(provider)]?.[kind] || "";
}

const IMAGE_MODEL_PATTERN = /^(nano-banana|flux|gpt-image|seedream|imagen|ideogram|midjourney|recraft|qwen\/|z-image|grok-imagine\/.*image|google\/|bytedance\/seedream)/i;
const VIDEO_MODEL_PATTERN = /^(veo|kling|seedance|sora|runway|hailuo|wan\/|grok-imagine\/.*video|bytedance\/seedance)/i;

/**
 * Is this chat-style `model` actually an image/video model served by a media account?
 * Explicit `image:<m>` / `video:<m>` always wins; then the accounts' own default models; then the
 * known kie.ai model families. Returns { kind, model } or null (= a normal chat model).
 */
function detectMediaModel(model, providers) {
  const raw = String(model ?? "").trim();
  if (!raw) return null;
  const usable = (kind) => (Array.isArray(providers) ? providers : []).some((p) => isMediaProvider(p, kind));
  const prefixed = /^(image|img|video|vid):(.+)$/i.exec(raw);
  if (prefixed) {
    const kind = /^(image|img)$/i.test(prefixed[1]) ? "image" : "video";
    return usable(kind) ? { kind, model: prefixed[2].trim() } : null;
  }
  const lower = raw.toLowerCase();
  for (const kind of ["image", "video"]) {
    if (!usable(kind)) continue;
    const own = (providers || []).some((p) => isMediaProvider(p, kind) && String(p[`${kind}_model`] || "").trim().toLowerCase() === lower);
    if (own) return { kind, model: raw };
  }
  if (usable("image") && IMAGE_MODEL_PATTERN.test(raw)) return { kind: "image", model: raw };
  if (usable("video") && VIDEO_MODEL_PATTERN.test(raw)) return { kind: "video", model: raw };
  return null;
}

function encodeMediaTaskId({ providerId, api, taskId }) {
  return `video_${Buffer.from(JSON.stringify([providerId, api, taskId]), "utf8").toString("base64url")}`;
}

function decodeMediaTaskId(id) {
  const match = /^video_([A-Za-z0-9_-]+)$/.exec(String(id || ""));
  if (!match) return null;
  try {
    const [providerId, api, taskId] = JSON.parse(Buffer.from(match[1], "base64url").toString("utf8"));
    if (!providerId || !api || !taskId) return null;
    return { providerId, api, taskId };
  } catch {
    return null;
  }
}

class MediaError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.name = "MediaError";
    this.status = status;
    Object.assign(this, extra);
  }
}

/** kie.ai answers HTTP 200 with the real status in `code`. */
function kieStatus(code) {
  const n = Number(code);
  if (n === 401 || n === 402 || n === 429 || n === 404) return n;
  if (n === 400 || n === 422) return 400;
  return n >= 500 ? 502 : 502;
}

function createKieAdapter({ fetchFn, baseUrl = KIE_BASE_URL } = {}) {
  const base = String(baseUrl).replace(/\/$/, "");

  async function call(provider, apiKey, method, path, body) {
    let response;
    try {
      response = await fetchFn(`${base}${path}`, {
        method,
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      throw new MediaError(0, `kie.ai non raggiungibile: ${error?.message || error}`);
    }
    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }
    const code = payload && payload.code !== undefined ? Number(payload.code) : response.status;
    if (!response.ok || (payload && code !== 200)) {
      throw new MediaError(kieStatus(code || response.status), String(payload?.msg || payload?.message || `kie.ai HTTP ${response.status}`));
    }
    return payload?.data ?? null;
  }

  const keyOf = (provider) => provider?.access_token;
  const isVeo = (model) => /^veo/i.test(String(model || ""));

  async function createImage(provider, { model, prompt, aspectRatio, extra, imageUrls }) {
    const input = { prompt };
    if (aspectRatio) input.aspect_ratio = aspectRatio;
    if (extra && typeof extra === "object") Object.assign(input, extra);
    if (Array.isArray(imageUrls) && imageUrls.length > 0) {
      input.image_input = imageUrls;
      input.image_urls = imageUrls;
    }
    const data = await call(provider, keyOf(provider), "POST", "/jobs/createTask", { model, input });
    if (!data?.taskId) throw new MediaError(502, "kie.ai non ha restituito un taskId");
    return { api: "market", taskId: String(data.taskId) };
  }

  async function createVideo(provider, { model, prompt, aspectRatio, seconds, extra, imageUrls }) {
    if (isVeo(model)) {
      const body = { prompt, model };
      if (aspectRatio) body.aspectRatio = aspectRatio;
      if (Array.isArray(imageUrls) && imageUrls.length > 0) body.imageUrls = imageUrls;
      if (extra && typeof extra === "object") Object.assign(body, extra);
      const data = await call(provider, keyOf(provider), "POST", "/veo/generate", body);
      if (!data?.taskId) throw new MediaError(502, "kie.ai non ha restituito un taskId");
      return { api: "veo", taskId: String(data.taskId) };
    }
    const input = { prompt };
    if (aspectRatio) input.aspect_ratio = aspectRatio;
    if (seconds) input.duration = String(seconds);
    if (Array.isArray(imageUrls) && imageUrls.length > 0) input.image_urls = imageUrls;
    if (extra && typeof extra === "object") Object.assign(input, extra);
    const data = await call(provider, keyOf(provider), "POST", "/jobs/createTask", { model, input });
    if (!data?.taskId) throw new MediaError(502, "kie.ai non ha restituito un taskId");
    return { api: "market", taskId: String(data.taskId) };
  }

  async function getTask(provider, { api, taskId }) {
    const id = encodeURIComponent(taskId);
    if (api === "veo") {
      const data = await call(provider, keyOf(provider), "GET", `/veo/record-info?taskId=${id}`);
      const flag = Number(data?.successFlag);
      if (flag === 1) return { status: "completed", urls: data?.response?.resultUrls || data?.response?.originUrls || [] };
      if (flag === 2 || flag === 3) return { status: "failed", urls: [], error: String(data?.errorMessage || data?.msg || "generazione fallita") };
      return { status: "processing", urls: [] };
    }
    const data = await call(provider, keyOf(provider), "GET", `/jobs/recordInfo?taskId=${id}`);
    const state = String(data?.state || "").toLowerCase();
    if (state === "success") {
      let urls = [];
      try { urls = JSON.parse(data.resultJson || "{}").resultUrls || []; } catch { urls = []; }
      return { status: "completed", urls };
    }
    if (state === "fail") return { status: "failed", urls: [], error: String(data?.failMsg || "generazione fallita") };
    return { status: "processing", urls: [] };
  }

  async function probe(apiKey) {
    try {
      const data = await call(null, apiKey, "GET", "/chat/credit");
      return { ok: true, credits: data };
    } catch (error) {
      return { ok: false, status: error.status || 0, error: error.message };
    }
  }

  return { createImage, createVideo, getTask, probe };
}

const ADAPTERS = { kie: createKieAdapter };

function createMediaService({ fetchFn, loadBalancer, pollIntervalMs = 2000, waitMs = 180_000, logger } = {}) {
  const adapters = new Map();
  function adapterFor(provider) {
    const kind = providerKind(provider);
    if (!adapters.has(kind)) adapters.set(kind, ADAPTERS[kind]({ fetchFn }));
    return adapters.get(kind);
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function candidates(providers, kind) {
    const list = (Array.isArray(providers) ? providers : []).filter((provider) => isMediaProvider(provider, kind));
    if (list.length === 0) {
      throw new MediaError(404, `Nessun provider configurato genera ${kind === "video" ? "video" : "immagini"}. Aggiungine uno con: llmproxy provider:add kie --api-key <key> --${kind === "video" ? "vid" : "img"}`);
    }
    return loadBalancer ? loadBalancer.orderProviders(list) : list;
  }

  /** Creates the task on the first account that accepts it; later accounts are the failover. */
  async function createWithFailover({ providers, kind, create }) {
    const ordered = candidates(providers, kind);
    let lastError = null;
    for (const provider of ordered) {
      const lease = loadBalancer ? loadBalancer.acquire(provider.id) : null;
      try {
        const task = await create(provider);
        return { provider, task, lease };
      } catch (error) {
        lease?.release();
        lastError = error;
        loadBalancer?.reportFailure(provider.id, { status: error.status || 0, error: error.message });
        logger?.warn?.(`media ${kind}: ${provider.id} ha fallito (${error.status || "rete"}): ${error.message}`);
      }
    }
    throw lastError || new MediaError(502, "Generazione non riuscita");
  }

  async function waitForTask(provider, task, budgetMs) {
    const adapter = adapterFor(provider);
    const deadline = Date.now() + budgetMs;
    for (;;) {
      const state = await adapter.getTask(provider, task);
      if (state.status === "completed") return state;
      if (state.status === "failed") throw new MediaError(502, state.error || "generazione fallita");
      if (Date.now() >= deadline) {
        throw new MediaError(504, "Tempo scaduto in attesa del risultato", { taskId: task.taskId });
      }
      await sleep(pollIntervalMs);
    }
  }

  async function generateImages({ providers, model, prompt, n = 1, size, extra, imageUrls, waitBudgetMs = waitMs }) {
    const count = Math.max(1, Math.min(4, Number(n) || 1));
    const aspectRatio = sizeToAspectRatio(size);
    const { provider, task, lease } = await createWithFailover({
      providers,
      kind: "image",
      create: (p) => adapterFor(p).createImage(p, { model: resolveMediaModel(p, "image", model), prompt, aspectRatio, extra, imageUrls }),
    });
    try {
      const resolvedModel = resolveMediaModel(provider, "image", model);
      const tasks = [task];
      for (let i = 1; i < count; i += 1) {
        tasks.push(await adapterFor(provider).createImage(provider, { model: resolvedModel, prompt, aspectRatio, extra, imageUrls }));
      }
      const urls = [];
      for (const one of tasks) {
        const state = await waitForTask(provider, one, waitBudgetMs);
        urls.push(...state.urls);
      }
      loadBalancer?.reportSuccess(provider.id);
      return { providerId: provider.id, model: resolvedModel, urls };
    } catch (error) {
      if (error.status !== 504) loadBalancer?.reportFailure(provider.id, { status: error.status || 0, error: error.message });
      throw error;
    } finally {
      lease?.release();
    }
  }

  async function createVideo({ providers, model, prompt, size, seconds, extra, imageUrls }) {
    const aspectRatio = sizeToAspectRatio(size);
    const { provider, task, lease } = await createWithFailover({
      providers,
      kind: "video",
      create: (p) => adapterFor(p).createVideo(p, { model: resolveMediaModel(p, "video", model), prompt, aspectRatio, seconds, extra, imageUrls }),
    });
    lease?.release();
    loadBalancer?.reportSuccess(provider.id);
    return {
      id: encodeMediaTaskId({ providerId: provider.id, api: task.api, taskId: task.taskId }),
      status: "queued",
      model: resolveMediaModel(provider, "video", model),
      providerId: provider.id,
    };
  }

  async function getVideo({ providers, id }) {
    const decoded = decodeMediaTaskId(id);
    if (!decoded) throw new MediaError(404, `Video non trovato: ${id}`);
    const provider = (Array.isArray(providers) ? providers : []).find((p) => p.id === decoded.providerId && isMediaProvider(p, "video"));
    if (!provider) throw new MediaError(404, `L'account che ha creato il video non è più configurato: ${decoded.providerId}`);
    const state = await adapterFor(provider).getTask(provider, decoded);
    return { id, status: state.status === "processing" ? "in_progress" : state.status, urls: state.urls, error: state.error, providerId: provider.id };
  }

  /** Video and wait: used by the Anthropic Messages path, which has no polling API. */
  async function generateVideo(args) {
    const created = await createVideo(args);
    const decoded = decodeMediaTaskId(created.id);
    const provider = args.providers.find((p) => p.id === decoded.providerId);
    const state = await waitForTask(provider, decoded, args.waitBudgetMs ?? waitMs);
    return { providerId: provider.id, model: created.model, urls: state.urls };
  }

  return { generateImages, createVideo, getVideo, generateVideo };
}

module.exports = {
  KIE_BASE_URL,
  MEDIA_PROVIDER_KINDS,
  MediaError,
  isMediaProvider,
  isMediaKind,
  sizeToAspectRatio,
  resolveMediaModel,
  detectMediaModel,
  encodeMediaTaskId,
  decodeMediaTaskId,
  createKieAdapter,
  createMediaService,
};
