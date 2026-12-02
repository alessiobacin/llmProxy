"use strict";

/**
 * End-to-end: image and video generation. A real llmProxy HTTP server in front of a fake kie.ai
 * (via fetchFn). Checks the OpenAI-standard endpoints (/v1/images/generations, /v1/videos) and the
 * Anthropic Messages path for image/video models, plus failover between media accounts.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TEST_HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-e2e-media-home-"));
fs.mkdirSync(path.join(TEST_HOME_DIR, ".claude"), { recursive: true });
fs.writeFileSync(path.join(TEST_HOME_DIR, ".claude", "settings.json"), "{}");
process.env.HOME = TEST_HOME_DIR;

const { createApp } = require("../lib/app");
const { createTokenStore } = require("../lib/token-store");

const IMG = "https://cdn.kie/out.png";
const VID = "https://cdn.kie/out.mp4";

function fakeKie({ dead = new Set() } = {}) {
  const log = { create: [], tokens: [] };
  const fetchFn = async (url, init = {}) => {
    const u = new URL(String(url));
    const token = String(init.headers?.Authorization || "").replace("Bearer ", "");
    await new Promise((r) => setTimeout(r, 25));
    const send = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (u.hostname === "cdn.kie") return new Response(Buffer.from("PNGDATA"), { status: 200 });
    if (u.pathname.endsWith("/chat/credit")) return send({ code: 200, data: 99 });
    if (u.pathname.endsWith("/jobs/createTask") || u.pathname.endsWith("/veo/generate")) {
      const body = JSON.parse(init.body);
      log.create.push({ path: u.pathname, token, body });
      log.tokens.push(token);
      if (dead.has(token)) return send({ code: 402, msg: "Insufficient credits" });
      return send({ code: 200, data: { taskId: `${u.pathname.includes("veo") ? "veo" : "mkt"}-${log.create.length}` } });
    }
    if (u.pathname.endsWith("/jobs/recordInfo")) return send({ code: 200, data: { state: "success", resultJson: JSON.stringify({ resultUrls: [IMG] }) } });
    if (u.pathname.endsWith("/veo/record-info")) return send({ code: 200, data: { successFlag: 1, response: { resultUrls: [VID] } } });
    return new Response("not found", { status: 404 });
  };
  return { fetchFn, log };
}

function boot({ accounts = ["kie-a"], dead, flags = { image: true, video: true }, extraProviders = [] } = {}) {
  const kie = fakeKie({ dead });
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-e2e-media-"));
  const tokenStore = createTokenStore({ filePath: path.join(dataRoot, "copilot-token.json") });
  for (const id of accounts) {
    tokenStore.saveProvider(id, { access_token: `key-${id}`, token_type: "api_key", scope: "api_key", provider: "kie", auth_type: "api_key", default_model: "", ...flags }, { name: id });
  }
  for (const extra of extraProviders) tokenStore.saveProvider(extra.id, extra, { name: extra.id });
  const app = createApp({
    dataRoot, tokenStore, fetchFn: kie.fetchFn,
    env: { LLMPROXY_RUNTIME_PROFILE: "development", LLMPROXY_MEDIA_POLL_INTERVAL_MS: "2", LLMPROXY_MEDIA_WAIT_MS: "2000" },
  });
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve({ baseUrl, kie, app, tokenStore, stop: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) });
    });
  });
}

const post = (baseUrl, route, body, headers = {}) => fetch(`${baseUrl}${route}`, {
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
});

test("POST /v1/images/generations: OpenAI shape, generic model name mapped to the account default, size -> aspect ratio", async () => {
  const env = await boot();
  try {
    const response = await post(env.baseUrl, "/v1/images/generations", { model: "dall-e-3", prompt: "a red cat", size: "1792x1024" });
    assert.equal(response.status, 200, await response.clone().text());
    const payload = await response.json();
    assert.equal(typeof payload.created, "number");
    assert.deepEqual(payload.data, [{ url: IMG }]);
    const call = env.kie.log.create[0];
    assert.equal(call.path, "/api/v1/jobs/createTask");
    assert.equal(call.body.model, "nano-banana-2");
    assert.equal(call.body.input.prompt, "a red cat");
    assert.equal(call.body.input.aspect_ratio, "16:9");
  } finally { await env.stop(); }
});

test("images: a kie model id passes through, n makes several images, extra input is forwarded", async () => {
  const env = await boot();
  try {
    const response = await post(env.baseUrl, "/v1/images/generations", { model: "flux-2/pro-text-to-image", prompt: "p", n: 2, extra_body: { resolution: "2K" } });
    const payload = await response.json();
    assert.equal(payload.data.length, 2);
    assert.equal(env.kie.log.create.length, 2);
    assert.equal(env.kie.log.create[0].body.model, "flux-2/pro-text-to-image");
    assert.equal(env.kie.log.create[0].body.input.resolution, "2K");
  } finally { await env.stop(); }
});

test("images: response_format b64_json downloads the file and returns base64", async () => {
  const env = await boot();
  try {
    const payload = await (await post(env.baseUrl, "/v1/images/generations", { prompt: "p", response_format: "b64_json" })).json();
    assert.equal(Buffer.from(payload.data[0].b64_json, "base64").toString(), "PNGDATA");
    assert.equal(payload.data[0].url, undefined);
  } finally { await env.stop(); }
});

test("images: validation and 'no media provider' errors use the OpenAI error shape", async () => {
  const env = await boot();
  try {
    const missing = await post(env.baseUrl, "/v1/images/generations", { model: "x" });
    assert.equal(missing.status, 400);
    assert.equal((await missing.json()).error.type, "invalid_request_error");
  } finally { await env.stop(); }
  const none = await boot({ flags: { image: false, video: true } });
  try {
    const response = await post(none.baseUrl, "/v1/images/generations", { prompt: "p" });
    assert.equal(response.status, 404);
    const body = await response.json();
    assert.match(body.error.message, /--img/);
    assert.ok(body.error.type);
  } finally { await none.stop(); }
});

test("images: an account out of credit is skipped (failover) and then stays at the bottom", async () => {
  const env = await boot({ accounts: ["kie-a", "kie-b"], dead: new Set(["key-kie-a"]) });
  try {
    for (let i = 0; i < 3; i += 1) {
      const response = await post(env.baseUrl, "/v1/images/generations", { prompt: `p${i}` });
      assert.equal(response.status, 200, await response.clone().text());
    }
    assert.equal(env.kie.log.tokens.filter((t) => t === "key-kie-a").length, 1, "the dead account is tried once, then demoted");
    const health = await (await fetch(`${env.baseUrl}/v1/providers/health`)).json();
    assert.equal(health.providers.find((p) => p.id === "kie-a").exhausted, true);
  } finally { await env.stop(); }
});

test("images: simultaneous requests spread over the media accounts", async () => {
  const env = await boot({ accounts: ["kie-a", "kie-b", "kie-c"] });
  try {
    const responses = await Promise.all([0, 1, 2].map((i) => post(env.baseUrl, "/v1/images/generations", { prompt: `p${i}` })));
    for (const r of responses) assert.equal(r.status, 200);
    assert.deepEqual([...new Set(env.kie.log.tokens)].sort(), ["key-kie-a", "key-kie-b", "key-kie-c"]);
  } finally { await env.stop(); }
});

test("images: the body `provider` pins one account", async () => {
  const env = await boot({ accounts: ["kie-a", "kie-b"] });
  try {
    await post(env.baseUrl, "/v1/images/generations", { prompt: "p", provider: "kie-b" });
    assert.deepEqual(env.kie.log.tokens, ["key-kie-b"]);
  } finally { await env.stop(); }
});

test("videos: create -> poll -> content redirect (OpenAI Videos shape)", async () => {
  const env = await boot();
  try {
    const created = await post(env.baseUrl, "/v1/videos", { model: "sora-2", prompt: "waves", size: "1280x720", seconds: "8" });
    assert.equal(created.status, 200, await created.clone().text());
    const video = await created.json();
    assert.equal(video.object, "video");
    assert.equal(video.status, "queued");
    assert.match(video.id, /^video_/);
    assert.equal(env.kie.log.create[0].path, "/api/v1/veo/generate", "the default video model is veo3_fast");
    assert.equal(env.kie.log.create[0].body.model, "veo3_fast");

    const state = await (await fetch(`${env.baseUrl}/v1/videos/${video.id}`)).json();
    assert.equal(state.status, "completed");
    assert.equal(state.progress, 100);

    const content = await fetch(`${env.baseUrl}/v1/videos/${video.id}/content`, { redirect: "manual" });
    assert.equal(content.status, 302);
    assert.equal(content.headers.get("location"), VID);
  } finally { await env.stop(); }
});

test("videos: unknown ids answer 404 and a missing prompt 400", async () => {
  const env = await boot();
  try {
    assert.equal((await fetch(`${env.baseUrl}/v1/videos/video_nope`)).status, 404);
    assert.equal((await post(env.baseUrl, "/v1/videos", { model: "sora-2" })).status, 400);
  } finally { await env.stop(); }
});

test("anthropic /v1/messages with an image model returns the image as a Messages response", async () => {
  const env = await boot();
  try {
    const response = await post(env.baseUrl, "/v1/messages", {
      model: "nano-banana-2", max_tokens: 64,
      messages: [{ role: "user", content: [{ type: "text", text: "draw a fox" }] }],
    });
    assert.equal(response.status, 200, await response.clone().text());
    const message = await response.json();
    assert.equal(message.type, "message");
    assert.equal(message.role, "assistant");
    assert.equal(message.stop_reason, "end_turn");
    assert.match(message.content[0].text, new RegExp(IMG.replace(/\./g, "\\.")));
    assert.equal(env.kie.log.create[0].body.input.prompt, "draw a fox");
  } finally { await env.stop(); }
});

test("anthropic /v1/messages: stream:true answers with Messages SSE events carrying the URL", async () => {
  const env = await boot();
  try {
    const response = await post(env.baseUrl, "/v1/messages", { model: "image:flux-2/pro-text-to-image", stream: true, max_tokens: 64, messages: [{ role: "user", content: "a fox" }] });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    const text = await response.text();
    for (const event of ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]) {
      assert.match(text, new RegExp(`event: ${event}`));
    }
    assert.match(text, /cdn\.kie\/out\.png/);
    assert.equal(env.kie.log.create[0].body.model, "flux-2/pro-text-to-image", "the image: prefix is stripped");
  } finally { await env.stop(); }
});

test("anthropic /v1/messages with a video model waits for the clip and returns its URL", async () => {
  const env = await boot();
  try {
    const message = await (await post(env.baseUrl, "/v1/messages", { model: "veo3_fast", max_tokens: 64, messages: [{ role: "user", content: "waves" }] })).json();
    assert.match(message.content[0].text, /cdn\.kie\/out\.mp4/);
  } finally { await env.stop(); }
});

test("a media-only account never receives chat traffic and is not offered in /v1/models", async () => {
  const env = await boot({ extraProviders: [] });
  try {
    const models = await (await fetch(`${env.baseUrl}/v1/models`)).json();
    const ids = models.data.map((m) => m.id);
    assert.ok(!ids.some((id) => /kie-a/.test(id)), `kie account leaked into the chat catalog: ${ids.join(",")}`);
    const chat = await post(env.baseUrl, "/v1/chat/completions", { model: "llmproxy", messages: [{ role: "user", content: "hi" }] });
    assert.notEqual(chat.status, 200);
    await chat.arrayBuffer();
    assert.equal(env.kie.log.create.length, 0, "nothing was sent to kie for a chat request");
  } finally { await env.stop(); }
});
