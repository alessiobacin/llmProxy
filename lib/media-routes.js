"use strict";

/**
 * HTTP surface for image and video generation:
 *   POST /v1/images/generations   OpenAI Images API
 *   POST /v1/videos               OpenAI Videos API (create)
 *   GET  /v1/videos/:id           status
 *   GET  /v1/videos/:id/content   302 to the finished file
 *   POST /v1/messages             Anthropic Messages, when `model` is an image/video model
 * Anthropic has no image/video generation API, so Messages answers with the generated URL(s) as
 * text (markdown image for pictures), non-streaming or as Messages SSE events.
 */

const crypto = require("node:crypto");
const { createMediaService, detectMediaModel, isMediaProvider, MediaError } = require("./media-providers");

function openAiErrorBody(status, message) {
  const type = status === 400 ? "invalid_request_error"
    : status === 404 ? "not_found_error"
    : status === 429 || status === 402 ? "rate_limit_error"
    : status === 504 ? "timeout_error"
    : "api_error";
  return { error: { message, type, param: null, code: status === 402 ? "insufficient_quota" : null } };
}

function clientStatus(error) {
  const status = Number(error?.status) || 0;
  if (status === 400 || status === 404 || status === 429 || status === 504) return status;
  if (status === 402) return 402;
  return 502; // an upstream 401 or network error is not the caller's authentication problem
}

function toPositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function promptFromBody(value) {
  if (Array.isArray(value)) return value.map((entry) => String(entry ?? "")).join("\n").trim();
  return String(value ?? "").trim();
}

function anthropicPrompt(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i];
    if (message?.role !== "user") continue;
    if (typeof message.content === "string") return { prompt: message.content.trim(), imageUrls: [] };
    const blocks = Array.isArray(message.content) ? message.content : [];
    const prompt = blocks.filter((b) => b?.type === "text").map((b) => String(b.text || "")).join("\n").trim();
    const imageUrls = blocks.filter((b) => b?.type === "image" && b.source?.type === "url" && b.source.url).map((b) => String(b.source.url));
    return { prompt, imageUrls };
  }
  return { prompt: "", imageUrls: [] };
}

function registerMediaRoutes(app, { tokenStore, fetchFn, loadBalancer, env = {}, logger } = {}) {
  const service = createMediaService({
    fetchFn,
    loadBalancer,
    logger,
    pollIntervalMs: toPositiveInt(env.LLMPROXY_MEDIA_POLL_INTERVAL_MS, 2000),
    waitMs: toPositiveInt(env.LLMPROXY_MEDIA_WAIT_MS, 180_000),
  });

  function mediaProviders(pinnedId) {
    const all = typeof tokenStore?.listProviders === "function" ? tokenStore.listProviders() : [];
    const media = all.filter((provider) => isMediaProvider(provider));
    const pinned = String(pinnedId || "").trim();
    return pinned ? media.filter((provider) => provider.id === pinned) : media;
  }

  const sendOpenAiError = (res, error) => {
    const status = clientStatus(error);
    return res.status(status).json(openAiErrorBody(status, error?.message || "Generazione non riuscita"));
  };

  function extraInput(body) {
    const extra = body.extra_body ?? body.kie;
    return extra && typeof extra === "object" && !Array.isArray(extra) ? extra : undefined;
  }

  function imageUrlsFrom(body) {
    const list = body.image_urls ?? body.images;
    return Array.isArray(list) ? list.map((entry) => (typeof entry === "string" ? entry : entry?.image_url || entry?.url)).filter(Boolean).map(String) : [];
  }

  app.post("/v1/images/generations", async (req, res) => {
    const body = req.body || {};
    const prompt = promptFromBody(body.prompt);
    if (!prompt) return res.status(400).json(openAiErrorBody(400, "Il campo 'prompt' è obbligatorio."));
    try {
      const result = await service.generateImages({
        providers: mediaProviders(body.provider),
        model: body.model,
        prompt,
        n: body.n,
        size: body.size,
        extra: extraInput(body),
        imageUrls: imageUrlsFrom(body),
      });
      const wantsBase64 = String(body.response_format || "").toLowerCase() === "b64_json";
      const data = [];
      for (const url of result.urls) {
        if (!wantsBase64) { data.push({ url }); continue; }
        const download = await fetchFn(url);
        if (!download.ok) throw new MediaError(502, `Download dell'immagine non riuscito (${download.status})`);
        data.push({ b64_json: Buffer.from(await download.arrayBuffer()).toString("base64") });
      }
      res.json({ created: Math.floor(Date.now() / 1000), data });
    } catch (error) {
      sendOpenAiError(res, error);
    }
  });

  app.post("/v1/videos", async (req, res) => {
    const body = req.body || {};
    const prompt = promptFromBody(body.prompt);
    if (!prompt) return res.status(400).json(openAiErrorBody(400, "Il campo 'prompt' è obbligatorio."));
    try {
      const created = await service.createVideo({
        providers: mediaProviders(body.provider),
        model: body.model,
        prompt,
        size: body.size,
        seconds: body.seconds,
        extra: extraInput(body),
        imageUrls: imageUrlsFrom(body),
      });
      res.json({
        id: created.id,
        object: "video",
        model: created.model,
        status: "queued",
        progress: 0,
        created_at: Math.floor(Date.now() / 1000),
        ...(body.seconds ? { seconds: String(body.seconds) } : {}),
        ...(body.size ? { size: String(body.size) } : {}),
      });
    } catch (error) {
      sendOpenAiError(res, error);
    }
  });

  app.get("/v1/videos/:id", async (req, res) => {
    try {
      const state = await service.getVideo({ providers: mediaProviders(), id: req.params.id });
      res.json({
        id: state.id,
        object: "video",
        status: state.status,
        progress: state.status === "completed" ? 100 : 0,
        ...(state.status === "failed" ? { error: { code: "generation_failed", message: state.error || "generazione fallita" } } : {}),
      });
    } catch (error) {
      sendOpenAiError(res, error);
    }
  });

  app.get("/v1/videos/:id/content", async (req, res) => {
    try {
      const state = await service.getVideo({ providers: mediaProviders(), id: req.params.id });
      if (state.status !== "completed" || !state.urls[0]) {
        return res.status(409).json(openAiErrorBody(409, `Il video non è pronto (stato: ${state.status}).`));
      }
      return res.redirect(302, state.urls[0]);
    } catch (error) {
      return sendOpenAiError(res, error);
    }
  });

  /** Anthropic Messages with an image/video model. Returns true when it answered. */
  async function handleAnthropicMedia(req, res) {
    const body = req.body || {};
    const providers = mediaProviders(body.provider);
    const detected = detectMediaModel(body.model, providers);
    if (!detected) return false;

    const sendAnthropicError = (error) => {
      const status = clientStatus(error);
      res.status(status).json({ type: "error", error: { type: status === 400 ? "invalid_request_error" : status === 404 ? "not_found_error" : status === 429 ? "rate_limit_error" : "api_error", message: error?.message || "Generazione non riuscita" } });
    };

    const { prompt, imageUrls } = anthropicPrompt(body.messages);
    if (!prompt) {
      sendAnthropicError(new MediaError(400, "Nessun testo da usare come prompt nell'ultimo messaggio utente."));
      return true;
    }
    let text;
    try {
      if (detected.kind === "image") {
        const result = await service.generateImages({ providers, model: detected.model, prompt, size: body.size, imageUrls });
        text = result.urls.map((url, i) => `![image ${i + 1}](${url})`).join("\n");
      } else {
        const result = await service.generateVideo({ providers, model: detected.model, prompt, size: body.size, imageUrls });
        text = result.urls.map((url) => `[video](${url})\n${url}`).join("\n");
      }
    } catch (error) {
      sendAnthropicError(error);
      return true;
    }

    const id = `msg_${crypto.randomBytes(12).toString("hex")}`;
    const model = String(body.model);
    const usage = { input_tokens: 0, output_tokens: 0 };
    if (body.stream === true) {
      res.status(200).set({ "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
      const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
      send("message_start", { message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage } });
      send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      send("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
      send("content_block_stop", { index: 0 });
      send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } });
      send("message_stop", {});
      res.end();
      return true;
    }
    res.json({ id, type: "message", role: "assistant", model, content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage });
    return true;
  }

  return { service, handleAnthropicMedia };
}

module.exports = { registerMediaRoutes };
