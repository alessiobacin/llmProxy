"use strict";

/**
 * End-to-end: a real llmProxy HTTP server (startServer) in front of three real
 * HTTP upstream servers that enforce a concurrency limit and answer 429/503
 * like real providers do. Verifies that a large parallel burst is spread,
 * queued and survives a provider dying mid-run.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const TEST_HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-e2e-lb-home-"));
fs.mkdirSync(path.join(TEST_HOME_DIR, ".claude"), { recursive: true });
fs.writeFileSync(path.join(TEST_HOME_DIR, ".claude", "settings.json"), JSON.stringify({
}, null, 2));
process.env.HOME = TEST_HOME_DIR;

const { createApp } = require("../lib/app");
const { createTokenStore } = require("../lib/token-store");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PROVIDERS = [
  { id: "deepseek", host: "api.deepseek.com", limit: 3, latencyMs: 120 },
  { id: "groq", host: "api.groq.com", limit: 3, latencyMs: 90 },
  { id: "mistral", host: "api.mistral.ai", limit: 3, latencyMs: 150 },
];

function startUpstream(def, behaviour) {
  const stats = { calls: 0, inFlight: 0, peak: 0, overloaded: 0, failed: 0 };
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || "{}");
    stats.calls += 1;
    stats.inFlight += 1;
    stats.peak = Math.max(stats.peak, stats.inFlight);
    try {
      if (behaviour.dead) {
        stats.failed += 1;
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "overloaded" }));
        return;
      }
      await sleep(def.latencyMs);
      if (stats.inFlight > def.limit) {
        stats.overloaded += 1;
        res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
        res.end(JSON.stringify({ error: "rate limited" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: `chatcmpl-${def.id}`,
        model: body.model,
        choices: [{ message: { role: "assistant", content: `served by ${def.id}` }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 3 },
      }));
    } finally {
      stats.inFlight -= 1;
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, stats, port: server.address().port, def })));
}

async function boot(behaviours = {}, limits = {}) {
  const upstreams = {};
  for (const base of PROVIDERS) {
    const def = { ...base, ...(limits[base.id] ? { limit: limits[base.id] } : {}) };
    upstreams[def.id] = await startUpstream(def, behaviours[def.id] || {});
  }
  const hostToPort = Object.fromEntries(PROVIDERS.map((def) => [def.host, upstreams[def.id].port]));

  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-e2e-lb-"));
  const tokenStore = createTokenStore({ filePath: path.join(dataRoot, "copilot-token.json") });
  for (const def of PROVIDERS) {
    tokenStore.saveProvider(def.id, {
      access_token: `token-${def.id}`, token_type: "api_key", scope: "api_key", provider: def.id, auth_type: "api_key",
    }, { name: def.id });
  }
  const fetchFn = (url, options) => {
    const parsed = new URL(String(url));
    const port = hostToPort[parsed.host];
    if (!port) throw new Error(`unexpected upstream ${url}`);
    return fetch(`http://127.0.0.1:${port}${parsed.pathname}${parsed.search}`, options);
  };
  const app = createApp({
    dataRoot,
    tokenStore,
    fetchFn,
    env: {
      LLMPROXY_RUNTIME_PROFILE: "development",
      LLMPROXY_PROVIDER_MAX_CONCURRENT: "3",
      LLMPROXY_PROVIDER_QUEUE_MS: "8000",
    },
  });
  // Real HTTP server on a random free port (never the service port).
  const server = await new Promise((resolve) => { const srv = app.listen(0, "127.0.0.1", () => resolve(srv)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const stop = async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    for (const u of Object.values(upstreams)) await new Promise((resolve) => u.server.close(resolve));
  };
  return { app, baseUrl, upstreams, stop };
}

function anthropicCall(baseUrl, i) {
  return fetch(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-project-path": "/Users/example/e2e-lb" },
    body: JSON.stringify({ model: "m", stream: false, max_tokens: 16, messages: [{ role: "user", content: [{ type: "text", text: `req ${i}` }] }] }),
  });
}

function openaiCall(baseUrl, i) {
  return fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-project-path": "/Users/example/e2e-lb" },
    body: JSON.stringify({ model: "m", max_tokens: 16, messages: [{ role: "user", content: `req ${i}` }] }),
  });
}

test("E2E: 60 parallel inferences are spread over three real providers with zero overload errors", async () => {
  const env = await boot();
  try {
    const started = Date.now();
    const responses = await Promise.all(Array.from({ length: 60 }, (_, i) => (i % 2 ? openaiCall(env.baseUrl, i) : anthropicCall(env.baseUrl, i))));
    const statuses = responses.map((r) => r.status);
    const elapsed = Date.now() - started;
    const diag = () => JSON.stringify({
      elapsed,
      upstream: Object.fromEntries(Object.entries(env.upstreams).map(([id, u]) => [id, u.stats])),
      balancer: env.app.locals.providerLoadBalancer.snapshot(),
    });
    assert.deepEqual([...new Set(statuses)], [200], `unexpected statuses: ${statuses.filter((s) => s !== 200).length}/60 ${diag()}`);
    for (const response of responses) await response.arrayBuffer();

    let served = 0;
    for (const { stats, def } of Object.values(env.upstreams)) {
      assert.equal(stats.overloaded, 0, `${def.id} was overloaded ${stats.overloaded} times`);
      assert.ok(stats.peak <= 3, `${def.id} peak ${stats.peak}`);
      assert.ok(stats.calls > 0, `${def.id} never received traffic`);
      served += stats.calls;
    }
    assert.equal(served, 60, "each request must reach upstream exactly once");
    // Sequential on one provider would take 60 * ~120ms = 7s; spread + queued stays well below.
    assert.ok(elapsed < 6000, `burst took ${elapsed}ms`);

    await sleep(100);
    for (const p of env.app.locals.providerLoadBalancer.snapshot()) assert.equal(p.inFlight, 0, `${p.id} leaked a slot`);
    const load = await (await fetch(`${env.baseUrl}/api/providers/load`)).json();
    assert.equal(load.providers.length, 3);
  } finally {
    await env.stop();
  }
});

test("E2E: a provider dying mid-run is sidelined and traffic keeps flowing", async () => {
  const behaviours = { groq: { dead: false } };
  const env = await boot(behaviours);
  try {
    const warmup = await Promise.all(Array.from({ length: 12 }, (_, i) => anthropicCall(env.baseUrl, i)));
    for (const r of warmup) assert.equal(r.status, 200);

    behaviours.groq.dead = true;
    const before = env.upstreams.groq.stats.calls;
    const responses = await Promise.all(Array.from({ length: 40 }, (_, i) => anthropicCall(env.baseUrl, i)));
    for (const r of responses) assert.equal(r.status, 200, "requests must fall through to healthy providers");

    const deadCalls = env.upstreams.groq.stats.calls - before;
    assert.ok(deadCalls <= 8, `dead provider kept being hammered: ${deadCalls} calls for 40 requests`);
    const snap = env.app.locals.providerLoadBalancer.snapshot().find((p) => p.id === "groq");
    assert.equal(snap.cooling, true);
    assert.equal(snap.lastStatus, 503);
  } finally {
    await env.stop();
  }
});

test("E2E: sequential traffic still prefers the first configured provider", async () => {
  const env = await boot();
  try {
    for (let i = 0; i < 5; i += 1) assert.equal((await anthropicCall(env.baseUrl, i)).status, 200);
    assert.equal(env.upstreams.deepseek.stats.calls, 5);
    assert.equal(env.upstreams.groq.stats.calls, 0);
    assert.equal(env.upstreams.mistral.stats.calls, 0);
  } finally {
    await env.stop();
  }
});

test("E2E: a provider whose real limit is below the configured cap is absorbed by fallback, no client sees an error", async () => {
  const env = await boot({}, { mistral: 1 });
  try {
    const responses = await Promise.all(Array.from({ length: 45 }, (_, i) => anthropicCall(env.baseUrl, i)));
    const bad = responses.filter((r) => r.status !== 200).length;
    assert.equal(bad, 0, `${bad}/45 requests failed even though healthy capacity existed`);
    assert.ok(env.upstreams.mistral.stats.overloaded > 0, "scenario sanity: mistral must have been over its real limit");
    const served = Object.values(env.upstreams).reduce((sum, u) => sum + u.stats.calls - u.stats.overloaded, 0);
    assert.equal(served, 45);
  } finally {
    await env.stop();
  }
});
