"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TEST_HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-lb-home-"));
fs.mkdirSync(path.join(TEST_HOME_DIR, ".claude"), { recursive: true });
fs.writeFileSync(path.join(TEST_HOME_DIR, ".claude", "settings.json"), JSON.stringify({
}, null, 2));
process.env.HOME = TEST_HOME_DIR;

const { createApp } = require("../lib/app");
const { createTokenStore } = require("../lib/token-store");

const HOSTS = { "api.deepseek.com": "deepseek", "api.groq.com": "groq", "api.mistral.ai": "mistral" };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function withServer(app, fn) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      Promise.resolve(fn(baseUrl)).then(() => { server.close(); resolve(); }, (error) => { server.close(); reject(error); });
    });
  });
}

function makeStore(tempRoot, providerIds = ["deepseek", "groq", "mistral"]) {
  const tokenStore = createTokenStore({ filePath: path.join(tempRoot, "copilot-token.json") });
  for (const id of providerIds) {
    tokenStore.saveProvider(id, {
      access_token: `token-${id}`, token_type: "api_key", scope: "api_key", provider: id, auth_type: "api_key",
    }, { name: id });
  }
  return tokenStore;
}

function okResponse(providerId, body) {
  return {
    ok: true,
    status: 200,
    headers: new Map(),
    async json() {
      return {
        id: `chatcmpl-${providerId}`,
        model: body.model,
        choices: [{ message: { role: "assistant", content: `served by ${providerId}` }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      };
    },
  };
}

function errorResponse(status, retryAfter) {
  const headers = new Map();
  if (retryAfter !== undefined) headers.set("retry-after", String(retryAfter));
  return { ok: false, status, headers, async text() { return `upstream ${status}`; } };
}

/** Fake upstream: per-provider concurrency accounting plus scripted behaviour. */
function makeUpstream({ latencyMs = 0, limit = Infinity, script = {} } = {}) {
  const stats = {};
  for (const id of Object.values(HOSTS)) stats[id] = { calls: 0, inFlight: 0, peak: 0, rejected: 0 };
  const fetchFn = async (url, options = {}) => {
    const providerId = HOSTS[new URL(String(url)).host];
    if (!providerId) throw new Error(`unexpected upstream ${url}`);
    const body = JSON.parse(String(options.body || "{}"));
    const s = stats[providerId];
    s.calls += 1;
    s.inFlight += 1;
    s.peak = Math.max(s.peak, s.inFlight);
    try {
      const scripted = script[providerId] && script[providerId](s.calls);
      if (scripted) { s.rejected += 1; return scripted; }
      if (latencyMs) await sleep(latencyMs);
      if (s.inFlight > limit) { s.rejected += 1; return errorResponse(429, 1); }
      return okResponse(providerId, body);
    } finally {
      s.inFlight -= 1;
    }
  };
  return { fetchFn, stats };
}

function post(baseUrl, text = "Ping") {
  return fetch(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-project-path": "/Users/example/project-lb" },
    body: JSON.stringify({ model: "some-model", stream: false, max_tokens: 32, messages: [{ role: "user", content: [{ type: "text", text }] }] }),
  });
}

async function servedBy(response) {
  const payload = await response.json();
  const text = payload?.content?.[0]?.text || "";
  return /served by (\w+)/.exec(text)?.[1] || null;
}

function makeApp({ upstream, env = {}, providers } = {}) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-lb-"));
  return createApp({
    dataRoot: tempRoot,
    tokenStore: makeStore(tempRoot, providers),
    fetchFn: upstream.fetchFn,
    env: { LLMPROXY_RUNTIME_PROFILE: "development", ...env },
  });
}

test("without load, requests keep going to the first configured provider", async () => {
  const upstream = makeUpstream();
  const app = makeApp({ upstream });
  await withServer(app, async (baseUrl) => {
    for (let i = 0; i < 3; i += 1) assert.equal(await servedBy(await post(baseUrl)), "deepseek");
  });
  assert.equal(upstream.stats.groq.calls, 0);
  assert.equal(upstream.stats.mistral.calls, 0);
});

test("a burst of parallel requests is spread across providers without upstream 429s", async () => {
  const upstream = makeUpstream({ latencyMs: 80, limit: 2 });
  const app = makeApp({ upstream, env: { LLMPROXY_PROVIDER_MAX_CONCURRENT: "2" } });
  await withServer(app, async (baseUrl) => {
    const responses = await Promise.all(Array.from({ length: 6 }, () => post(baseUrl)));
    const servers = [];
    for (const response of responses) {
      assert.equal(response.status, 200);
      servers.push(await servedBy(response));
    }
    assert.equal(new Set(servers).size, 3, `expected all three providers to serve traffic, got ${servers}`);
  });
  for (const [id, s] of Object.entries(upstream.stats)) {
    assert.ok(s.peak <= 2, `${id} peak concurrency ${s.peak} exceeded the limit`);
    assert.equal(s.rejected, 0, `${id} should never have been hit with a 429`);
  }
});

test("when every provider is at its limit the request still goes through on the least loaded one", async () => {
  const upstream = makeUpstream({ latencyMs: 60 });
  const app = makeApp({ upstream, env: { LLMPROXY_PROVIDER_MAX_CONCURRENT: "1" } });
  await withServer(app, async (baseUrl) => {
    const responses = await Promise.all(Array.from({ length: 5 }, () => post(baseUrl)));
    for (const response of responses) assert.equal(response.status, 200);
  });
});

test("a 429 with Retry-After sidelines that provider for the following requests", async () => {
  const upstream = makeUpstream({ script: { deepseek: (n) => (n === 1 ? errorResponse(429, 30) : null) } });
  const app = makeApp({ upstream });
  await withServer(app, async (baseUrl) => {
    assert.equal(await servedBy(await post(baseUrl)), "groq");
    assert.equal(await servedBy(await post(baseUrl)), "groq");
    assert.equal(await servedBy(await post(baseUrl)), "groq");
  });
  assert.equal(upstream.stats.deepseek.calls, 1, "deepseek must not be retried while cooling down");
});

test("a provider recovers once its cooldown has elapsed", async () => {
  const upstream = makeUpstream({ script: { deepseek: (n) => (n === 1 ? errorResponse(429, 0.15) : null) } });
  const app = makeApp({ upstream });
  await withServer(app, async (baseUrl) => {
    assert.equal(await servedBy(await post(baseUrl)), "groq");
    await sleep(250);
    assert.equal(await servedBy(await post(baseUrl)), "deepseek");
  });
});

test("an authentication failure sidelines the provider as well", async () => {
  const upstream = makeUpstream({ script: { deepseek: () => errorResponse(401) } });
  const app = makeApp({ upstream });
  await withServer(app, async (baseUrl) => {
    assert.equal(await servedBy(await post(baseUrl)), "groq");
    assert.equal(await servedBy(await post(baseUrl)), "groq");
  });
  assert.equal(upstream.stats.deepseek.calls, 1);
});

test("any failing provider (even a 400) is moved to the bottom of the call order", async () => {
  const upstream = makeUpstream({ script: { deepseek: (n) => (n === 1 ? errorResponse(400) : null) } });
  const app = makeApp({ upstream });
  await withServer(app, async (baseUrl) => {
    assert.equal(await servedBy(await post(baseUrl)), "groq");
    assert.equal(await servedBy(await post(baseUrl)), "groq");
  });
});

test("when every provider is cooling the request waits for the first recovery instead of failing", async () => {
  const upstream = makeUpstream({
    script: {
      deepseek: (n) => (n === 1 ? errorResponse(429, 0.2) : null),
      groq: (n) => (n === 1 ? errorResponse(429, 0.4) : null),
      mistral: (n) => (n === 1 ? errorResponse(429, 0.4) : null),
    },
  });
  const app = makeApp({ upstream, env: { LLMPROXY_PROVIDER_QUEUE_MS: "2000" } });
  await withServer(app, async (baseUrl) => {
    const exhausted = await post(baseUrl);
    assert.equal(exhausted.status, 429, "all providers rejected the first request");
    const started = Date.now();
    const recovered = await post(baseUrl);
    const elapsed = Date.now() - started;
    assert.equal(recovered.status, 200);
    assert.equal(await servedBy(recovered), "deepseek");
    assert.ok(elapsed >= 100, `expected to have queued for the cooldown, only waited ${elapsed}ms`);
    assert.ok(elapsed < 1500, `queued far too long: ${elapsed}ms`);
  });
});

test("a long cooldown is not queued on: the request proceeds immediately", async () => {
  const upstream = makeUpstream({
    script: { deepseek: (n) => (n === 1 ? errorResponse(402) : null), groq: (n) => (n === 1 ? errorResponse(402) : null), mistral: (n) => (n === 1 ? errorResponse(402) : null) },
  });
  const app = makeApp({ upstream, env: { LLMPROXY_PROVIDER_QUEUE_MS: "5000" } });
  await withServer(app, async (baseUrl) => {
    await post(baseUrl);
    const started = Date.now();
    const response = await post(baseUrl);
    assert.equal(response.status, 200);
    assert.ok(Date.now() - started < 1500);
  });
});

test("a single configured provider is never reordered, queued or skipped", async () => {
  const upstream = makeUpstream({ script: { deepseek: (n) => (n <= 2 ? errorResponse(429, 30) : null) } });
  const app = makeApp({ upstream, providers: ["deepseek"] });
  await withServer(app, async (baseUrl) => {
    assert.equal((await post(baseUrl)).status, 429);
    const started = Date.now();
    assert.equal((await post(baseUrl)).status, 429);
    assert.ok(Date.now() - started < 1000, "must not queue when there is nothing to balance");
    assert.equal((await post(baseUrl)).status, 200);
  });
});

test("GET /api/providers/load exposes live state and configuration", async () => {
  const upstream = makeUpstream({ script: { deepseek: (n) => (n === 1 ? errorResponse(429, 30) : null) } });
  const app = makeApp({ upstream, env: { LLMPROXY_PROVIDER_MAX_CONCURRENT: "3" } });
  await withServer(app, async (baseUrl) => {
    await post(baseUrl);
    const response = await fetch(`${baseUrl}/api/providers/load`);
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.config.maxConcurrent, 3);
    const deepseek = payload.providers.find((p) => p.id === "deepseek");
    assert.equal(deepseek.cooling, true);
    assert.equal(deepseek.lastStatus, 429);
    const groq = payload.providers.find((p) => p.id === "groq");
    assert.equal(groq.successes, 1);
    assert.equal(groq.inFlight, 0);
  });
});

test("in-flight slots are released after every request, success or failure", async () => {
  const upstream = makeUpstream({ script: { deepseek: (n) => (n % 2 === 1 ? errorResponse(500) : null) } });
  const app = makeApp({ upstream });
  await withServer(app, async (baseUrl) => {
    await Promise.all(Array.from({ length: 4 }, () => post(baseUrl)));
    await sleep(50);
    for (const p of app.locals.providerLoadBalancer.snapshot()) assert.equal(p.inFlight, 0, `${p.id} leaked a slot`);
  });
});

test("REST config validates and hot-reloads the load-balancer settings", async () => {
  const upstream = makeUpstream();
  const app = makeApp({ upstream });
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-lb-config-"));
  await withServer(app, async (baseUrl) => {
    const invalid = await fetch(`${baseUrl}/api/config/LLMPROXY_PROVIDER_MAX_CONCURRENT`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectPath: projectRoot, scope: "service", value: "many" }),
    });
    assert.equal(invalid.status, 400);
    const valid = await fetch(`${baseUrl}/api/config/LLMPROXY_PROVIDER_MAX_CONCURRENT`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectPath: projectRoot, scope: "service", value: "7" }),
    });
    assert.equal(valid.status, 200);
    assert.equal(app.locals.providerLoadBalancer.getConfig().maxConcurrent, 7);
  });
});

test("a burst larger than the total capacity is queued instead of failing with 429", async () => {
  const upstream = makeUpstream({ latencyMs: 60, limit: 2 });
  const app = makeApp({ upstream, env: { LLMPROXY_PROVIDER_MAX_CONCURRENT: "2", LLMPROXY_PROVIDER_QUEUE_MS: "5000" } });
  await withServer(app, async (baseUrl) => {
    const responses = await Promise.all(Array.from({ length: 18 }, () => post(baseUrl)));
    for (const response of responses) assert.equal(response.status, 200);
  });
  for (const [id, s] of Object.entries(upstream.stats)) {
    assert.ok(s.peak <= 2, `${id} peak concurrency ${s.peak}`);
    assert.equal(s.rejected, 0, `${id} received an overload 429`);
  }
  const calls = Object.values(upstream.stats).reduce((sum, s) => sum + s.calls, 0);
  assert.equal(calls, 18, "every request must hit upstream exactly once");
});

test("a client that disconnects while queued does not leak a slot", async () => {
  const upstream = makeUpstream({ latencyMs: 200 });
  const app = makeApp({ upstream, providers: ["deepseek", "groq"], env: { LLMPROXY_PROVIDER_MAX_CONCURRENT: "1", LLMPROXY_PROVIDER_QUEUE_MS: "3000" } });
  await withServer(app, async (baseUrl) => {
    const hold = [post(baseUrl), post(baseUrl)];
    await sleep(30);
    const controller = new AbortController();
    const queued = fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      signal: controller.signal,
      headers: { "content-type": "application/json", "x-project-path": "/Users/example/project-lb" },
      body: JSON.stringify({ model: "m", stream: false, max_tokens: 8, messages: [{ role: "user", content: [{ type: "text", text: "q" }] }] }),
    }).catch(() => null);
    await sleep(30);
    controller.abort();
    await queued;
    await Promise.all(hold);
    await sleep(400);
    for (const p of app.locals.providerLoadBalancer.snapshot()) assert.equal(p.inFlight, 0, `${p.id} leaked a slot`);
  });
});

test("GET /v1/providers/health is served in platform mode too (where /api/* is not registered)", async () => {
  const upstream = makeUpstream({ script: { deepseek: (n) => (n === 1 ? errorResponse(402) : null) } });
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-lb-"));
  const app = createApp({
    dataRoot: tempRoot,
    mode: "platform",
    tokenStore: makeStore(tempRoot),
    fetchFn: upstream.fetchFn,
    env: { LLMPROXY_RUNTIME_PROFILE: "development" },
  });
  await withServer(app, async (baseUrl) => {
    await post(baseUrl);
    assert.equal((await fetch(`${baseUrl}/api/providers/load`)).status, 404);
    const response = await fetch(`${baseUrl}/v1/providers/health`);
    assert.equal(response.status, 200);
    const payload = await response.json();
    const deepseek = payload.providers.find((p) => p.id === "deepseek");
    assert.equal(deepseek.exhausted, true);
    assert.equal(payload.providers[payload.providers.length - 1].id, "deepseek");
  });
});
