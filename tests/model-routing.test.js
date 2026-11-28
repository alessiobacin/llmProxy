"use strict";

// 0.3.137: il modello chiesto va al provider giusto, il prefisso "provider#" non arriva mai
// all'upstream, il cambio di modello è dichiarato e in modalità stretta non avviene.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TEST_HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-routing-home-"));
fs.mkdirSync(path.join(TEST_HOME_DIR, ".claude"), { recursive: true });
fs.writeFileSync(path.join(TEST_HOME_DIR, ".claude", "settings.json"), "{}");
process.env.HOME = TEST_HOME_DIR;

const { createApp } = require("../lib/app");
const { createTokenStore } = require("../lib/token-store");
const { createNoopMeteringSink } = require("../lib/metering");
const { parseProviderModelPreferences } = require("../lib/copilot-proxy");

const FREE = "nvidia/nemotron-3.5-super-vl:free";
const PROVIDERS = [
  { id: "acct-ds", provider: "deepseek", default_model: "deepseek-v4-flash" },
  { id: "acct-or", provider: "openrouter", default_model: FREE },
];

const reply = (model) => ({
  ok: true,
  status: 200,
  headers: new Map([["content-type", "application/json"]]),
  async json() {
    return { id: "c1", model, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1 } };
  },
  async text() { return ""; },
});
const fail = (status) => ({
  ok: false,
  status,
  headers: new Map(),
  async json() { return { error: { message: "boom" } }; },
  async text() { return "boom"; },
});

async function boot(route = (call) => reply(call.body.model), providers = PROVIDERS) {
  const calls = [];
  const fetchFn = async (url, options = {}) => {
    let body = {};
    try { body = JSON.parse(String(options.body || "{}")); } catch { body = {}; }
    const call = { url: String(url), body };
    calls.push(call);
    return route(call);
  };
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-routing-"));
  const tokenStore = createTokenStore({ filePath: path.join(dataRoot, "copilot-token.json") });
  for (const provider of providers) {
    tokenStore.saveProvider(provider.id, {
      access_token: `token-${provider.id}`,
      token_type: "api_key",
      scope: "api_key",
      provider: provider.provider,
      auth_type: "api_key",
      default_model: provider.default_model,
    }, { name: provider.id });
  }
  const app = createApp({ dataRoot, tokenStore, fetchFn, meteringSink: createNoopMeteringSink(), env: { LLMPROXY_RUNTIME_PROFILE: "development" } });
  const server = await new Promise((resolve) => { const srv = app.listen(0, "127.0.0.1", () => resolve(srv)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    calls,
    post: (model, headers = {}, pathname = "/v1/messages") => fetch(`${base}${pathname}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-project-path": "/tmp/llmproxy-routing", ...headers },
      body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "ciao" }] }),
    }),
    async stop() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const STRICT = { "x-llmproxy-strict-model": "true" };

async function withApp(fn, ...args) {
  const env = await boot(...args);
  try { await fn(env); } finally { await env.stop(); }
}

test("routing: il prefisso provider# vale anche se il modello contiene ':'", () => {
  assert.deepEqual(parseProviderModelPreferences(`openrouter#${FREE}`), [{ provider: "openrouter", model: FREE }]);
  assert.deepEqual(parseProviderModelPreferences(FREE), [{ provider: null, model: FREE }]);
});

test("routing: provider#modello fa una sola chiamata, senza prefisso", () => withApp(async (env) => {
  const res = await env.post(`openrouter#${FREE}`);
  assert.equal(res.status, 200);
  assert.deepEqual(env.calls.map((c) => c.body.model), [FREE]);
  assert.equal(res.headers.get("x-llmproxy-model-substituted"), "false");
}));

test("routing: il nome senza prefisso va al provider che ha quel modello predefinito", () => withApp(async (env) => {
  const res = await env.post(FREE);
  assert.equal(res.status, 200);
  assert.deepEqual(env.calls.map((c) => c.body.model), [FREE]);
  assert.match(env.calls[0].url, /openrouter/);
}));

test("routing: un modello sostituito è dichiarato negli header", () => withApp(async (env) => {
  const res = await env.post("modello-inesistente", {}, "/v1/chat/completions");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-llmproxy-model-substituted"), "true");
  assert.equal(res.headers.get("x-llmproxy-requested-model"), "modello-inesistente");
  assert.equal(res.headers.get("x-llmproxy-model"), env.calls[0].body.model);
}));

test("routing stretto: modello che nessuno ha -> 404, nessuna chiamata", () => withApp(async (env) => {
  const res = await env.post("modello-inesistente", STRICT);
  assert.equal(res.status, 404);
  assert.match((await res.json()).error.message, /modello-inesistente/);
  assert.equal(env.calls.length, 0);
}, undefined, [PROVIDERS[0]]));

test("routing stretto: se il modello fallisce non ripiega su un altro", () => withApp(async (env) => {
  const res = await env.post(FREE, STRICT);
  assert.equal(res.status, 429);
  assert.deepEqual(env.calls.map((c) => c.body.model), [FREE]);
}, () => fail(429)));

test("routing: senza modalità stretta il ripiego resta", () => withApp(async (env) => {
  const res = await env.post(FREE);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-llmproxy-model-substituted"), "true");
  assert.equal(res.headers.get("x-llmproxy-model"), "deepseek-v4-flash");
}, (call) => (call.body.model === FREE ? fail(429) : reply(call.body.model))));

test("routing stretto: provider# può chiedere un modello diverso dal predefinito, e solo quello", () => withApp(async (env) => {
  const res = await env.post("openrouter#google/gemma-4:free", STRICT);
  assert.equal(res.status, 429);
  assert.deepEqual(env.calls.map((c) => c.body.model), ["google/gemma-4:free"]);
}, () => fail(429)));
