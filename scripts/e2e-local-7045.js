#!/usr/bin/env node
"use strict";
/**
 * E2E locale sulla porta 7045: avvia il vero server llmProxy (createApp) con
 * 7 account (3 pro, 4 flash) + 1 solo, davanti a un upstream finto che
 * distingue gli account dal Bearer token. Prova selezione LLM e inferenze con
 * entrambi gli standard (Anthropic e OpenAI). Uso: node scripts/e2e-local-7045.js
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-7045-home-"));
fs.mkdirSync(path.join(HOME_DIR, ".claude"), { recursive: true });
fs.writeFileSync(path.join(HOME_DIR, ".claude", "settings.json"), JSON.stringify({ env: {} }));
process.env.HOME = HOME_DIR;

const { createApp } = require("../lib/app");
const { createTokenStore } = require("../lib/token-store");
const PORT = Number(process.env.E2E_PORT || 7045);
const BASE = `http://127.0.0.1:${PORT}`;
const PRO = ["opencode-pro-1", "opencode-pro-2", "opencode-pro-3"];
const FLASH = ["opencode-flash-1", "opencode-flash-2", "opencode-flash-3", "opencode-flash-4"];
const calls = {}; // token -> {count, models:Set}

const upstream = http.createServer(async (req, res) => {
  let raw = ""; for await (const c of req) raw += c;
  const body = JSON.parse(raw || "{}");
  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const e = (calls[token] ||= { count: 0, models: new Set() }); e.count++; e.models.add(body.model);
  await new Promise((r) => setTimeout(r, 40));
  if (body.stream) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (d, f) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: d, finish_reason: f }] })}\n\n`;
    res.write(chunk({ role: "assistant", content: `served by ${token}` }, null));
    res.write(chunk({}, "stop"));
    res.end("data: [DONE]\n\n");
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ id: "c1", model: body.model, choices: [{ message: { role: "assistant", content: `served by ${token}` }, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 3 } }));
});

const results = [];
async function step(name, fn) {
  try { const info = await fn(); results.push(["OK ", name, info || ""]); }
  catch (err) { results.push(["KO ", name, err.message.split("\n")[0]]); process.exitCode = 1; }
}
const j = (r) => r.json();
const post = (p, body, h = {}) => fetch(`${BASE}${p}`, { method: "POST", headers: { "content-type": "application/json", "x-project-path": "/Users/e2e/7045", ...h }, body: JSON.stringify(body) });
const anth = (model, stream = false, i = 0) => post("/v1/messages", { model, stream, max_tokens: 16, messages: [{ role: "user", content: [{ type: "text", text: `q${i}` }] }] });
const oai = (model, stream = false, i = 0) => post("/v1/chat/completions", { model, stream, max_tokens: 16, messages: [{ role: "user", content: `q${i}` }] });
const hit = (ids) => ids.filter((id) => calls[`token-${id}`]).length;
const reset = () => { for (const k of Object.keys(calls)) delete calls[k]; };

(async () => {
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const up = upstream.address().port;
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-7045-"));
  const tokenStore = createTokenStore({ filePath: path.join(dataRoot, "copilot-token.json") });
  const add = (id, kind, model) => tokenStore.saveProvider(id, { access_token: `token-${id}`, token_type: "api_key", scope: "api_key", provider: kind, auth_type: "api_key", default_model: model, vision: false }, { name: id });
  PRO.forEach((id) => add(id, "opencode", "deepseek-v4-pro"));
  FLASH.forEach((id) => add(id, "opencode", "deepseek-v4-flash"));
  add("groq-solo", "groq", "llama-3.3-70b");
  const fetchFn = (url, o) => { const u = new URL(String(url)); return fetch(`http://127.0.0.1:${up}${u.pathname}${u.search}`, o); };
  const app = createApp({ dataRoot, tokenStore, fetchFn, env: { LLMPROXY_RUNTIME_PROFILE: "development", LLMPROXY_PROVIDER_MAX_CONCURRENT: "2", LLMPROXY_PROVIDER_QUEUE_MS: "8000" } });
  const server = await new Promise((r) => { const s = app.listen(PORT, "127.0.0.1", () => r(s)); });
  console.log(`llmProxy in ascolto su ${BASE}\n`);

  let catalog;
  await step("GET /health", async () => { const r = await fetch(`${BASE}/health`); assert.equal(r.status, 200); });
  await step("GET /v1/models (auto + gruppi + account)", async () => {
    const r = await fetch(`${BASE}/v1/models`); assert.equal(r.status, 200);
    catalog = (await j(r)).data.map((m) => m.id);
    assert.ok(catalog.includes("llmproxy"));
    assert.ok(catalog.includes("group:deepseek-v4-pro") && catalog.includes("group:deepseek-v4-flash"));
    assert.equal(catalog.filter((i) => i.includes("@")).length, 8);
    assert.ok(!catalog.includes("group:llama-3.3-70b"), "account isolato non forma gruppo");
    return `${catalog.length} voci: 1 auto, 2 gruppi, 8 account`;
  });
  await step("GET /v1/models/:id (auto, gruppo, account, gruppo inesistente=404)", async () => {
    for (const id of ["llmproxy", "group:deepseek-v4-pro", "deepseek-v4-flash@opencode-flash-2"]) {
      const r = await fetch(`${BASE}/v1/models/${encodeURIComponent(id)}`); assert.equal(r.status, 200, id);
      assert.equal((await j(r)).id, id);
    }
    assert.equal((await fetch(`${BASE}/v1/models/${encodeURIComponent("group:nope")}`)).status, 404);
  });
  await step("GET /api/providers/groups", async () => {
    const b = await j(await fetch(`${BASE}/api/providers/groups`));
    assert.equal(b.groups.length, 2);
    return b.groups.map((g) => `${g.label}(${g.members.length})`).join(", ");
  });

  for (const [std, fn, extract] of [
    ["Anthropic /v1/messages", anth, (b) => b.content?.[0]?.text],
    ["OpenAI /v1/chat/completions", oai, (b) => b.choices?.[0]?.message?.content],
  ]) {
    await step(`${std}: account singolo model@account`, async () => {
      reset(); const r = await fn("deepseek-v4-flash@opencode-flash-3"); assert.equal(r.status, 200);
      assert.match(extract(await j(r)), /token-opencode-flash-3/);
      assert.deepEqual(Object.keys(calls), ["token-opencode-flash-3"]);
      assert.deepEqual([...calls["token-opencode-flash-3"].models], ["deepseek-v4-flash"]);
    });
    await step(`${std}: gruppo flash, 8 richieste parallele sui 4 account`, async () => {
      reset(); const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => fn("group:deepseek-v4-flash", false, i)));
      assert.ok(rs.every((r) => r.status === 200));
      const used = Object.keys(calls); assert.ok(used.every((t) => FLASH.some((id) => t === `token-${id}`)), "solo account del gruppo");
      assert.ok(used.length >= 3, `distribuito su ${used.length} account`);
      return `usati ${used.length}/4 account flash, 0 pro`;
    });
    await step(`${std}: gruppo pro non tocca i flash`, async () => {
      reset(); await Promise.all(Array.from({ length: 6 }, (_, i) => fn("group:deepseek-v4-pro", false, i)));
      assert.ok(Object.keys(calls).every((t) => PRO.some((id) => t === `token-${id}`)));
      assert.equal(hit(FLASH), 0);
    });
    await step(`${std}: auto (llmproxy) risponde`, async () => {
      reset(); const r = await fn("llmproxy"); assert.equal(r.status, 200); assert.ok(extract(await j(r)));
    });
    await step(`${std}: gruppo inesistente -> 404 UNKNOWN_MODEL_GROUP`, async () => {
      const r = await fn("group:nope"); assert.equal(r.status, 404);
      assert.match(JSON.stringify(await j(r)), /UNKNOWN_MODEL_GROUP/);
    });
    await step(`${std}: streaming su gruppo`, async () => {
      reset(); const r = await fn("group:deepseek-v4-pro", true); assert.equal(r.status, 200);
      const t = await r.text(); assert.match(t, /served by token-opencode-pro/);
      return std.startsWith("Anth") ? "eventi SSE Anthropic" : "chunk SSE OpenAI + [DONE]";
    });
  }
  await step("OpenAI /v1/responses su gruppo", async () => {
    reset(); const r = await post("/v1/responses", { model: "group:deepseek-v4-flash", input: "ciao", max_output_tokens: 16 });
    assert.equal(r.status, 200); const t = JSON.stringify(await j(r)); assert.match(t, /served by token-opencode-flash/);
  });
  await step("Etichetta legacy provider:model ancora instradata", async () => {
    reset(); const r = await anth("opencode:deepseek-v4-flash"); assert.equal(r.status, 200);
  });
  await step("Failover dentro il gruppo (1 account giù su 3)", async () => {
    reset(); const orig = upstream.listeners("request")[0];
    upstream.removeAllListeners("request");
    upstream.on("request", (req, res) => (String(req.headers.authorization).endsWith("opencode-pro-1") ? (req.resume(), res.writeHead(503, { "content-type": "application/json" }), res.end("{}")) : orig(req, res)));
    const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => anth("group:deepseek-v4-pro", false, i)));
    upstream.removeAllListeners("request"); upstream.on("request", orig);
    assert.ok(rs.every((r) => r.status === 200), `status: ${rs.map((r) => r.status)}`);
    assert.equal(hit(FLASH), 0, "nessuna fuga fuori dal gruppo");
  });
  await step("GET /api/providers/load", async () => { assert.equal((await fetch(`${BASE}/api/providers/load`)).status, 200); });

  for (const [s, n, i] of results) console.log(`${s} ${n}${i ? `  → ${i}` : ""}`);
  console.log(`\n${results.filter((r) => r[0] === "OK ").length}/${results.length} ok`);
  server.closeAllConnections?.(); server.close(); upstream.close();
  setTimeout(() => process.exit(process.exitCode || 0), 200);
})().catch((e) => { console.error(e); process.exit(1); });
