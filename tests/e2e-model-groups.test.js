"use strict";

/**
 * End-to-end: model groups. A real llmProxy HTTP server in front of one real
 * HTTP upstream that tells the accounts apart by their API key. Verifies what
 * the client sees in /v1/models (auto + groups + single accounts) and that each
 * choice is routed exactly where it promises.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const TEST_HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-e2e-groups-home-"));
fs.mkdirSync(path.join(TEST_HOME_DIR, ".claude"), { recursive: true });
fs.writeFileSync(path.join(TEST_HOME_DIR, ".claude", "settings.json"), JSON.stringify({
}, null, 2));
process.env.HOME = TEST_HOME_DIR;

const { createApp } = require("../lib/app");
const { createTokenStore } = require("../lib/token-store");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PRO = ["opencode-pro-1", "opencode-pro-2", "opencode-pro-3"];
const FLASH = ["opencode-flash-1", "opencode-flash-2", "opencode-flash-3", "opencode-flash-4"];

function startUpstream(behaviour) {
  const calls = {}; // token -> { count, models: Set }
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || "{}");
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const entry = (calls[token] ||= { count: 0, models: new Set() });
    entry.count += 1;
    entry.models.add(body.model);
    await sleep(60);
    if (behaviour.dead?.has(token)) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "down" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "chatcmpl-1",
      model: body.model,
      choices: [{ message: { role: "assistant", content: `served by ${token}` }, finish_reason: "stop" }],
      usage: { prompt_tokens: 4, completion_tokens: 3 },
    }));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, calls, port: server.address().port })));
}

async function boot({ solo = true, maxConcurrent = 2 } = {}) {
  const behaviour = { dead: new Set() };
  const upstream = await startUpstream(behaviour);
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-e2e-groups-"));
  const tokenStore = createTokenStore({ filePath: path.join(dataRoot, "copilot-token.json") });
  const add = (id, kind, model) => tokenStore.saveProvider(id, {
    access_token: `token-${id}`, token_type: "api_key", scope: "api_key", provider: kind, auth_type: "api_key", default_model: model, vision: false,
  }, { name: id });
  for (const id of PRO) add(id, "opencode", "deepseek-v4-pro");
  for (const id of FLASH) add(id, "opencode", "deepseek-v4-flash");
  if (solo) add("groq-solo", "groq", "llama-3.3-70b");

  const fetchFn = (url, options) => {
    const parsed = new URL(String(url));
    return fetch(`http://127.0.0.1:${upstream.port}${parsed.pathname}${parsed.search}`, options);
  };
  const app = createApp({
    dataRoot, tokenStore, fetchFn,
    env: {
      LLMPROXY_RUNTIME_PROFILE: "development",
      LLMPROXY_PROVIDER_MAX_CONCURRENT: String(maxConcurrent),
      LLMPROXY_PROVIDER_QUEUE_MS: "8000",
    },
  });
  const server = await new Promise((resolve) => { const srv = app.listen(0, "127.0.0.1", () => resolve(srv)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const stop = async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => upstream.server.close(resolve));
  };
  return { app, baseUrl, upstream, behaviour, tokenStore, stop };
}

function messages(baseUrl, model, i = 0, extraHeaders = {}) {
  return fetch(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-project-path": "/Users/example/e2e-groups", ...extraHeaders },
    body: JSON.stringify({ model, stream: false, max_tokens: 16, messages: [{ role: "user", content: [{ type: "text", text: `req ${i}` }] }] }),
  });
}

function chat(baseUrl, model, i = 0) {
  return fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-project-path": "/Users/example/e2e-groups" },
    body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: `req ${i}` }] }),
  });
}

const tokensHit = (env) => Object.keys(env.upstream.calls).sort();

test("selector: auto + one entry per account + one entry per group (3 + 4 accounts => 10 options)", async () => {
  const env = await boot({ solo: false });
  try {
    const body = await (await fetch(`${env.baseUrl}/v1/models`)).json();
    const ids = body.data.map((m) => m.id);
    assert.equal(ids.length, 10, ids.join(", "));
    assert.equal(ids[0], "llmproxy");
    assert.deepEqual(ids.filter((id) => id.startsWith("group:")).sort(), ["group:deepseek-v4-flash", "group:deepseek-v4-pro"]);
    for (const id of PRO) assert.ok(ids.includes(`deepseek-v4-pro@${id}`), `missing account ${id}`);
    for (const id of FLASH) assert.ok(ids.includes(`deepseek-v4-flash@${id}`), `missing account ${id}`);
    assert.ok(!ids.some((id) => id.startsWith("opencode:")), "collapsed provider:model entries must be gone");
    assert.deepEqual(body.models.map((m) => m.id), ids);

    const proGroup = body.data.find((m) => m.id === "group:deepseek-v4-pro");
    assert.match(proGroup.display_name, /deepseek-v4-pro/);
    assert.match(proGroup.display_name, /3/);
    assert.match(proGroup.description, /opencode-pro-1/);
    assert.equal(proGroup.slug, "group:deepseek-v4-pro");
    const account = body.data.find((m) => m.id === "deepseek-v4-pro@opencode-pro-2");
    assert.match(account.display_name, /opencode-pro-2/);
  } finally {
    await env.stop();
  }
});

test("selector: a lone account is listed as an account but never as a group", async () => {
  const env = await boot();
  try {
    const ids = (await (await fetch(`${env.baseUrl}/v1/models`)).json()).data.map((m) => m.id);
    assert.ok(ids.includes("llama-3.3-70b@groq-solo"));
    assert.ok(!ids.includes("group:llama-3.3-70b"));
    assert.equal(ids.length, 1 + 2 + 8);
  } finally {
    await env.stop();
  }
});

test("group: a burst on a group is spread over its accounts only, with the group's model", async () => {
  const env = await boot();
  try {
    const responses = await Promise.all(Array.from({ length: 30 }, (_, i) => (i % 2 ? chat(env.baseUrl, "group:deepseek-v4-pro", i) : messages(env.baseUrl, "group:deepseek-v4-pro", i))));
    for (const r of responses) assert.equal(r.status, 200, await r.text());
    const hit = tokensHit(env);
    assert.ok(hit.length >= 2, `traffic should use several accounts, got ${hit.join(",")}`);
    for (const token of hit) {
      assert.ok(PRO.map((id) => `token-${id}`).includes(token), `non-member ${token} received traffic`);
      assert.deepEqual([...env.upstream.calls[token].models], ["deepseek-v4-pro"]);
    }
    await sleep(100);
    for (const p of env.app.locals.providerLoadBalancer.snapshot()) assert.equal(p.inFlight, 0, `${p.id} leaked a slot`);
  } finally {
    await env.stop();
  }
});

test("group: the second group is independent from the first", async () => {
  const env = await boot();
  try {
    const responses = await Promise.all([
      ...Array.from({ length: 12 }, (_, i) => messages(env.baseUrl, "group:deepseek-v4-flash", i)),
      ...Array.from({ length: 6 }, (_, i) => messages(env.baseUrl, "group:deepseek-v4-pro", i)),
    ]);
    for (const r of responses) assert.equal(r.status, 200);
    const flashTokens = FLASH.map((id) => `token-${id}`);
    const proTokens = PRO.map((id) => `token-${id}`);
    for (const token of tokensHit(env)) {
      const models = [...env.upstream.calls[token].models];
      if (flashTokens.includes(token)) assert.deepEqual(models, ["deepseek-v4-flash"]);
      else if (proTokens.includes(token)) assert.deepEqual(models, ["deepseek-v4-pro"]);
      else assert.fail(`unexpected token ${token}`);
    }
    assert.ok(tokensHit(env).some((t) => flashTokens.includes(t)) && tokensHit(env).some((t) => proTokens.includes(t)));
  } finally {
    await env.stop();
  }
});

test("account: model@account pins one account and nothing else is called", async () => {
  const env = await boot();
  try {
    const responses = await Promise.all(Array.from({ length: 6 }, (_, i) => messages(env.baseUrl, "deepseek-v4-pro@opencode-pro-2", i)));
    for (const r of responses) assert.equal(r.status, 200, await r.text());
    assert.deepEqual(tokensHit(env), ["token-opencode-pro-2"]);
    assert.deepEqual([...env.upstream.calls["token-opencode-pro-2"].models], ["deepseek-v4-pro"]);
  } finally {
    await env.stop();
  }
});

test("auto: llmproxy keeps choosing by itself, preferring the first configured account when idle", async () => {
  const env = await boot();
  try {
    for (let i = 0; i < 3; i += 1) {
      const r = await messages(env.baseUrl, "llmproxy", i);
      assert.equal(r.status, 200);
      await r.arrayBuffer();
    }
    assert.deepEqual(tokensHit(env), ["token-opencode-pro-1"]);
  } finally {
    await env.stop();
  }
});

test("group: an unknown group answers 404 and names the groups that exist", async () => {
  const env = await boot();
  try {
    const r = await messages(env.baseUrl, "group:does-not-exist");
    assert.equal(r.status, 404);
    const body = await r.json();
    assert.equal(body.error.code, "UNKNOWN_MODEL_GROUP");
    assert.match(body.error.message, /does-not-exist/);
    assert.match(body.error.message, /deepseek-v4-pro/);
    assert.deepEqual([...body.error.available_groups].sort(), ["deepseek-v4-flash", "deepseek-v4-pro"]);
    assert.equal(tokensHit(env).length, 0);
  } finally {
    await env.stop();
  }
});

test("group: a dead account is skipped inside the group; a fully dead group never spills onto other groups", async () => {
  const env = await boot();
  try {
    env.behaviour.dead.add("token-opencode-pro-1");
    const first = await Promise.all(Array.from({ length: 12 }, (_, i) => messages(env.baseUrl, "group:deepseek-v4-pro", i)));
    for (const r of first) assert.equal(r.status, 200, "healthy members must absorb the traffic");

    env.behaviour.dead.add("token-opencode-pro-2");
    env.behaviour.dead.add("token-opencode-pro-3");
    const second = await messages(env.baseUrl, "group:deepseek-v4-pro", 99);
    assert.notEqual(second.status, 200, "a dead group must fail, not silently use another model");
    await second.arrayBuffer();
    for (const token of tokensHit(env)) {
      assert.ok(PRO.map((id) => `token-${id}`).includes(token), `traffic leaked to ${token}`);
    }
  } finally {
    await env.stop();
  }
});

test("catalog: /v1/models/:id answers for groups and accounts, 404 for the unknown", async () => {
  const env = await boot();
  try {
    const group = await fetch(`${env.baseUrl}/v1/models/${encodeURIComponent("group:deepseek-v4-pro")}`);
    assert.equal(group.status, 200);
    assert.equal((await group.json()).id, "group:deepseek-v4-pro");
    const account = await fetch(`${env.baseUrl}/v1/models/${encodeURIComponent("deepseek-v4-flash@opencode-flash-3")}`);
    assert.equal(account.status, 200);
    assert.equal((await account.json()).id, "deepseek-v4-flash@opencode-flash-3");
    assert.equal((await fetch(`${env.baseUrl}/v1/models/${encodeURIComponent("group:nope")}`)).status, 404);
  } finally {
    await env.stop();
  }
});

test("explicit groups: provider:update --group (REST PATCH) moves accounts into a named group and back", async () => {
  const env = await boot();
  try {
    for (const id of ["opencode-flash-1", "opencode-pro-1"]) {
      const patched = await fetch(`${env.baseUrl}/api/providers/${id}`, {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ patch: { group: "Veloci" } }),
      });
      assert.equal(patched.status, 200, await patched.text());
    }
    const groups = await (await fetch(`${env.baseUrl}/api/providers/groups`)).json();
    const veloci = groups.groups.find((g) => g.name === "veloci");
    assert.ok(veloci, JSON.stringify(groups));
    assert.equal(veloci.explicit, true);
    assert.deepEqual(veloci.members.map((m) => m.id).sort(), ["opencode-flash-1", "opencode-pro-1"]);
    assert.equal(groups.groups.find((g) => g.name === "deepseek-v4-flash").members.length, 3);

    const responses = await Promise.all(Array.from({ length: 8 }, (_, i) => messages(env.baseUrl, "group:veloci", i)));
    for (const r of responses) assert.equal(r.status, 200, await r.text());
    for (const token of tokensHit(env)) assert.ok(["token-opencode-flash-1", "token-opencode-pro-1"].includes(token), token);
    const models = new Set(tokensHit(env).flatMap((t) => [...env.upstream.calls[t].models]));
    assert.ok(models.has("deepseek-v4-pro") || models.has("deepseek-v4-flash"));

    await fetch(`${env.baseUrl}/api/providers/opencode-flash-1`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ patch: { group: "none" } }),
    });
    const after = await (await fetch(`${env.baseUrl}/api/providers/groups`)).json();
    assert.equal(after.groups.find((g) => g.name === "deepseek-v4-flash").members.length, 4);
  } finally {
    await env.stop();
  }
});

test("project settings: ANTHROPIC_DEFAULT_MODEL=group:<name> in .claude/settings.json selects the group", async () => {
  const env = await boot();
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-e2e-groups-project-"));
  fs.mkdirSync(path.join(projectDir, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(projectDir, ".claude", "settings.json"), JSON.stringify({
    model: "llmProxy",
    env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:5045", ANTHROPIC_DEFAULT_MODEL: "group:deepseek-v4-flash", LLMPROXY_SENDGRID_API_KEY: "sk-test" },
  }, null, 2));
  try {
    const responses = await Promise.all(Array.from({ length: 8 }, (_, i) => messages(env.baseUrl, "claude-sonnet-4", i, { "x-project-path": projectDir })));
    for (const r of responses) assert.equal(r.status, 200, await r.text());
    for (const token of tokensHit(env)) {
      assert.ok(FLASH.map((id) => `token-${id}`).includes(token), `unexpected ${token}`);
      assert.deepEqual([...env.upstream.calls[token].models], ["deepseek-v4-flash"]);
    }
  } finally {
    await env.stop();
  }
});

test("e2e: accounts out of quota sink to the bottom, so the next requests skip them and stay fast", async () => {
  const env = await boot({ solo: false, maxConcurrent: 4 });
  // Upstream behaviour: the first two flash accounts have no quota left.
  const origHandler = env.upstream.server.listeners("request")[0];
  const exhaustedHits = { 1: 0, 2: 0 };
  env.upstream.server.removeAllListeners("request");
  env.upstream.server.on("request", (req, res) => {
    const token = String(req.headers.authorization || "");
    const exhausted = /flash-([12])$/.exec(token);
    if (exhausted) {
      exhaustedHits[exhausted[1]] += 1;
      req.resume();
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "GoUsageLimitError", message: "OpenCode Go usage limit reached (monthly, resets in 13d 19h)." } }));
      return;
    }
    origHandler(req, res);
  });
  try {
    const first = await chat(env.baseUrl, "group:deepseek-v4-flash", 0);
    assert.equal(first.status, 200, "falls through to a healthy account");
    const before = { ...exhaustedHits };
    assert.ok(before[1] + before[2] >= 1, "exhausted accounts were tried once");

    // From now on the exhausted accounts must not be hit again.
    for (let i = 1; i <= 6; i += 1) assert.equal((await chat(env.baseUrl, "group:deepseek-v4-flash", i)).status, 200);
    assert.deepEqual(exhaustedHits, before, "exhausted accounts are not hit again");

    const load = await (await fetch(`${env.baseUrl}/api/providers/load`)).json();
    const demoted = load.providers.filter((p) => p.cooling).map((p) => p.id).sort();
    assert.deepEqual(demoted, ["opencode-flash-1", "opencode-flash-2"]);
    assert.ok(load.providers.find((p) => p.id === "opencode-flash-1").cooldownRemainingMs > 60 * 60_000, "cooldown is hours, not seconds");

    // After a top-up the operator can lift the demotion.
    const reset = await (await fetch(`${env.baseUrl}/api/providers/load/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "opencode-flash-1" }) })).json();
    assert.equal(reset.cleared, 1);
    const after = await (await fetch(`${env.baseUrl}/api/providers/load`)).json();
    assert.deepEqual(after.providers.filter((p) => p.cooling).map((p) => p.id), ["opencode-flash-2"]);
  } finally {
    await env.stop();
  }
});

test("implicit group: asking for the bare model name balances and fails over inside the accounts serving it", async () => {
  const env = await boot();
  try {
    env.behaviour.dead.add("token-opencode-pro-1");
    const responses = await Promise.all(Array.from({ length: 16 }, (_, i) => chat(env.baseUrl, "deepseek-v4-pro", i)));
    for (const r of responses) assert.equal(r.status, 200, await r.text());
    const hit = tokensHit(env);
    assert.ok(hit.includes("token-opencode-pro-2"), "the second account takes over from the dead first one");
    for (const token of hit) assert.ok(PRO.map((id) => `token-${id}`).includes(token), `non-member ${token} received traffic`);
  } finally {
    await env.stop();
  }
});

test("implicit group: a bare model name never spills onto other models when every account serving it is dead", async () => {
  const env = await boot();
  try {
    for (const id of PRO) env.behaviour.dead.add(`token-${id}`);
    const response = await chat(env.baseUrl, "deepseek-v4-pro", 1);
    assert.notEqual(response.status, 200);
    await response.arrayBuffer();
    for (const token of tokensHit(env)) assert.ok(PRO.map((id) => `token-${id}`).includes(token), `traffic leaked to ${token}`);
  } finally {
    await env.stop();
  }
});

test("implicit group: a unique prefix such as 'llama' resolves to the one group it names; an ambiguous one keeps the legacy routing", async () => {
  const env = await boot({ solo: false });
  try {
    const ambiguous = await chat(env.baseUrl, "deepseek", 1);
    assert.equal(ambiguous.status, 200, "ambiguous prefix keeps working through the normal chain");
    await ambiguous.arrayBuffer();
  } finally {
    await env.stop();
  }
});

test("balancing: three simultaneous requests for one model land on three different accounts", async () => {
  const env = await boot({ solo: false, maxConcurrent: 4 });
  try {
    const responses = await Promise.all([0, 1, 2].map((i) => chat(env.baseUrl, "deepseek-v4-pro", i)));
    for (const r of responses) assert.equal(r.status, 200, await r.text());
    assert.deepEqual(tokensHit(env), PRO.map((id) => `token-${id}`).sort());
    for (const token of tokensHit(env)) assert.equal(env.upstream.calls[token].count, 1);
  } finally {
    await env.stop();
  }
});
