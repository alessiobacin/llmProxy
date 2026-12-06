"use strict";

// E2E prompt cache (0.3.136): finto upstream in-process (fetchFn), app reale su porta effimera.
//  1. contatori di cache ri-espressi per protocollo (anthropic / openai chat / responses),
//     sia streaming sia non streaming
//  2. metering sempre sul totale input tokens
//  3. prompt_cache_key di sessione sui modelli responses + retry senza chiave su 400
//  4. x-opencode-session stabile per conversazione (non piu' llmproxy-<requestId>)
//  5. affinita' account per sessione (failover invariato)
//  6. body upstream invariato (system/messages/tools)

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TEST_HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-cache-home-"));
fs.mkdirSync(path.join(TEST_HOME_DIR, ".claude"), { recursive: true });
fs.writeFileSync(path.join(TEST_HOME_DIR, ".claude", "settings.json"), "{}");
process.env.HOME = TEST_HOME_DIR;

const { createApp } = require("../lib/app");
const { createTokenStore } = require("../lib/token-store");
const { createNoopMeteringSink } = require("../lib/metering");

function jsonOk(payload) {
  return {
    ok: true,
    status: 200,
    headers: new Map([["content-type", "application/json"]]),
    async json() { return payload; },
    async text() { return JSON.stringify(payload); },
  };
}

function httpError(status, payload = { error: { message: "boom" } }) {
  return {
    ok: false,
    status,
    headers: new Map(),
    async json() { return payload; },
    async text() { return JSON.stringify(payload); },
  };
}

function sse(lines) {
  const encoder = new TextEncoder();
  let index = 0;
  return {
    ok: true,
    status: 200,
    headers: new Map([["content-type", "text/event-stream"]]),
    body: {
      getReader() {
        return {
          async read() {
            if (index < lines.length) return { done: false, value: encoder.encode(lines[index++]) };
            return { done: true, value: undefined };
          },
        };
      },
    },
  };
}

async function boot({ providers, route, env = {} }) {
  const calls = [];
  const fetchFn = async (url, options = {}) => {
    let body = {};
    try { body = JSON.parse(String(options.body || "{}")); } catch { body = {}; }
    const entry = { url: String(url), body, headers: options.headers || {} };
    calls.push(entry);
    return route(entry, calls);
  };
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-cache-"));
  const tokenStore = createTokenStore({ filePath: path.join(dataRoot, "copilot-token.json") });
  for (const provider of providers) {
    tokenStore.saveProvider(provider.id, {
      access_token: `token-${provider.id}`,
      token_type: "api_key",
      scope: "api_key",
      provider: provider.provider,
      auth_type: "api_key",
      ...(provider.default_model ? { default_model: provider.default_model } : {}),
    }, { name: provider.id });
  }
  const meteringSink = createNoopMeteringSink();
  const app = createApp({
    dataRoot,
    tokenStore,
    fetchFn,
    meteringSink,
    env: { LLMPROXY_RUNTIME_PROFILE: "development", ...env },
  });
  const server = await new Promise((resolve) => { const srv = app.listen(0, "127.0.0.1", () => resolve(srv)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    app,
    baseUrl,
    calls,
    meteringSink,
    async stop() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function post(baseUrl, pathname, body, headers = {}) {
  return fetch(`${baseUrl}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-project-path": "/tmp/llmproxy-cache-e2e", ...headers },
    body: JSON.stringify(body),
  });
}

const anthropicBody = ({ text = "ciao", model = "deepseek-v4-flash", ...extra } = {}) => ({
  model,
  max_tokens: 32,
  messages: [{ role: "user", content: [{ type: "text", text }] }],
  ...extra,
});

function usageRecord(sink) {
  const records = sink.inspect();
  assert.ok(records.length > 0, "a metering record must exist");
  return records[records.length - 1];
}

const deepseek = (extra = {}) => [{ id: "acct-ds", provider: "deepseek", default_model: "deepseek-v4-flash", ...extra }];

// ---------------------------------------------------------------------------
// 1-2. Anthropic protocol provider: cache fields passthrough + metering totale
// ---------------------------------------------------------------------------

test("cache e2e: provider Anthropic non-stream, cache_read resta e il metering conta il totale", async () => {
  const env = await boot({
    providers: [{ id: "acct-oc", provider: "opencode-go", default_model: "minimax-m3" }],
    route: () => jsonOk({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "minimax-m3",
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 120, output_tokens: 40, cache_read_input_tokens: 800, cache_creation_input_tokens: 30 },
    }),
  });
  try {
    const res = await post(env.baseUrl, "/v1/messages", anthropicBody({ model: "minimax-m3" }));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.usage.input_tokens, 120);
    assert.equal(body.usage.output_tokens, 40);
    assert.equal(body.usage.cache_read_input_tokens, 800);
    assert.equal(body.usage.cache_creation_input_tokens, 30);
    assert.equal(usageRecord(env.meteringSink).tokens_input, 950, "metering must count the total, cache included");
    assert.equal(usageRecord(env.meteringSink).cache_read_tokens, 800);
    assert.equal(usageRecord(env.meteringSink).cache_write_tokens, 30);
  } finally {
    await env.stop();
  }
});

test("cache e2e: provider Anthropic stream, usage di message_delta con cache e metering totale", async () => {
  const env = await boot({
    providers: [{ id: "acct-oc", provider: "opencode-go", default_model: "minimax-m3" }],
    route: () => sse([
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"minimax-m3","usage":{"input_tokens":0,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ecco"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"input_tokens":120,"output_tokens":40,"cache_read_input_tokens":800}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]),
  });
  try {
    const res = await post(env.baseUrl, "/v1/messages", anthropicBody({ model: "minimax-m3", stream: true }));
    assert.equal(res.status, 200);
    const raw = await res.text();
    const delta = raw.split("\n\n").find((block) => block.includes("event: message_delta"));
    assert.ok(delta, "message_delta missing");
    const payload = JSON.parse(delta.split("data: ")[1]);
    assert.equal(payload.usage.input_tokens, 120);
    assert.equal(payload.usage.cache_read_input_tokens, 800);
    assert.equal(usageRecord(env.meteringSink).tokens_input, 920, "metering must count the total, cache included");
    assert.equal(usageRecord(env.meteringSink).cache_read_tokens, 800);
    assert.equal(usageRecord(env.meteringSink).cache_write_tokens, 0);
  } finally {
    await env.stop();
  }
});

// ---------------------------------------------------------------------------
// 3. OpenAI chat provider -> formato Anthropic in uscita
// ---------------------------------------------------------------------------

test("cache e2e: provider openai-chat, /v1/messages mostra input_tokens = totale meno cache", async () => {
  const env = await boot({
    providers: deepseek(),
    route: () => jsonOk({
      id: "chatcmpl-1",
      model: "deepseek-v4-flash",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 920, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 800 } },
    }),
  });
  try {
    const res = await post(env.baseUrl, "/v1/messages", anthropicBody());
    const body = await res.json();
    assert.equal(body.usage.input_tokens, 120);
    assert.equal(body.usage.output_tokens, 40);
    assert.equal(body.usage.cache_read_input_tokens, 800);
    assert.equal(usageRecord(env.meteringSink).tokens_input, 920);
    assert.equal(usageRecord(env.meteringSink).cache_read_tokens, 800);
    assert.equal(usageRecord(env.meteringSink).cache_write_tokens, 0);
  } finally {
    await env.stop();
  }
});

test("cache e2e: provider openai-chat, /v1/chat/completions non-stream con prompt_tokens_details", async () => {
  const env = await boot({
    providers: deepseek(),
    route: () => jsonOk({
      id: "chatcmpl-1",
      model: "deepseek-v4-flash",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 920, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 800 } },
    }),
  });
  try {
    const res = await post(env.baseUrl, "/v1/chat/completions", { model: "deepseek-v4-flash", messages: [{ role: "user", content: "ciao" }] });
    const body = await res.json();
    assert.equal(body.usage.prompt_tokens, 920, "prompt_tokens is the total");
    assert.equal(body.usage.completion_tokens, 40);
    assert.deepEqual(body.usage.prompt_tokens_details, { cached_tokens: 800 });
    assert.equal(body.usage.total_tokens, 960);
  } finally {
    await env.stop();
  }
});

test("cache e2e: provider openai-chat stream (include_usage), chunk finale con prompt_tokens_details", async () => {
  const env = await boot({
    providers: deepseek(),
    route: () => sse([
      'data: {"id":"c1","model":"deepseek-v4-flash","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n',
      'data: {"id":"c1","model":"deepseek-v4-flash","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":920,"completion_tokens":40,"prompt_tokens_details":{"cached_tokens":800}}}\n\n',
      "data: [DONE]\n\n",
    ]),
  });
  try {
    const res = await post(env.baseUrl, "/v1/chat/completions", {
      model: "deepseek-v4-flash",
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: "user", content: "ciao" }],
    });
    assert.equal(res.status, 200);
    const raw = await res.text();
    const usageChunk = raw.split("\n\n")
      .map((block) => block.replace(/^data: /, "").trim())
      .filter((data) => data.startsWith("{"))
      .map((data) => JSON.parse(data))
      .find((chunk) => chunk.usage);
    assert.ok(usageChunk, "no usage chunk in the stream");
    assert.equal(usageChunk.usage.prompt_tokens, 920);
    assert.deepEqual(usageChunk.usage.prompt_tokens_details, { cached_tokens: 800 });
    assert.equal(usageRecord(env.meteringSink).tokens_input, 920);
  } finally {
    await env.stop();
  }
});

// ---------------------------------------------------------------------------
// 4. Responses: input_tokens totale + input_tokens_details
// ---------------------------------------------------------------------------

test("cache e2e: /v1/responses non-stream, input_tokens totale e input_tokens_details", async () => {
  const env = await boot({
    providers: deepseek(),
    route: () => jsonOk({
      id: "chatcmpl-1",
      model: "deepseek-v4-flash",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 920, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 800 } },
    }),
  });
  try {
    const res = await post(env.baseUrl, "/v1/responses", { model: "deepseek-v4-flash", input: [{ role: "user", content: [{ type: "input_text", text: "ciao" }] }] });
    const body = await res.json();
    assert.equal(body.usage.input_tokens, 920);
    assert.equal(body.usage.output_tokens, 40);
    assert.equal(body.usage.total_tokens, 960);
    assert.deepEqual(body.usage.input_tokens_details, { cached_tokens: 800 });
  } finally {
    await env.stop();
  }
});

test("cache e2e: /v1/responses stream, response.completed con usage e cache", async () => {
  const env = await boot({
    providers: deepseek(),
    route: () => sse([
      'data: {"id":"c1","model":"deepseek-v4-flash","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n',
      'data: {"id":"c1","model":"deepseek-v4-flash","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":920,"completion_tokens":40,"prompt_tokens_details":{"cached_tokens":800}}}\n\n',
      "data: [DONE]\n\n",
    ]),
  });
  try {
    const res = await post(env.baseUrl, "/v1/responses", {
      model: "deepseek-v4-flash",
      stream: true,
      input: [{ role: "user", content: [{ type: "input_text", text: "ciao" }] }],
    });
    const raw = await res.text();
    const completed = raw.split("\n\n")
      .map((block) => block.split("\n").find((line) => line.startsWith("data: ")) || "")
      .filter((line) => line.includes('"response.completed"'))
      .map((line) => JSON.parse(line.slice(6)))[0];
    assert.ok(completed, "response.completed missing");
    assert.equal(completed.response.usage.input_tokens, 920);
    assert.deepEqual(completed.response.usage.input_tokens_details, { cached_tokens: 800 });
  } finally {
    await env.stop();
  }
});

// ---------------------------------------------------------------------------
// 5. prompt_cache_key sui modelli responses + retry senza chiave su 400
// ---------------------------------------------------------------------------

const responsesPayload = {
  id: "resp_1",
  model: "grok-4.6",
  status: "completed",
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
  usage: { input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 8 } },
};

test("cache e2e: modelli responses ricevono prompt_cache_key stabile; un 400 viene ritentato senza chiave", async () => {
  let responsesCalls = 0;
  const env = await boot({
    providers: [{ id: "acct-oc", provider: "opencode-go", default_model: "grok-4.6" }],
    route: (entry) => {
      if (entry.url.endsWith("/responses")) {
        responsesCalls += 1;
        if (responsesCalls === 1) return httpError(400, { error: { message: "unknown parameter: prompt_cache_key" } });
        return jsonOk(responsesPayload);
      }
      throw new Error(`unexpected url ${entry.url}`);
    },
  });
  try {
    const res = await post(env.baseUrl, "/v1/messages", anthropicBody({ text: "prima domanda", model: "grok-4.6" }));
    assert.equal(res.status, 200, "the request must succeed after the retry without prompt_cache_key");

    const responsesBodies = env.calls.filter((call) => call.url.endsWith("/responses")).map((call) => call.body);
    assert.equal(responsesBodies.length, 2, "exactly one retry");
    assert.match(String(responsesBodies[0].prompt_cache_key), /^[A-Za-z0-9._:-]{1,128}$/);
    assert.equal(responsesBodies[1].prompt_cache_key, undefined, "retry must drop prompt_cache_key");
    assert.deepEqual(responsesBodies[1].input, responsesBodies[0].input, "only the cache key may change");

    // stessa conversazione -> stessa sessione
    assert.equal((await post(env.baseUrl, "/v1/messages", anthropicBody({ text: "prima domanda", model: "grok-4.6" }))).status, 200);
    const keys = env.calls.filter((call) => call.url.endsWith("/responses")).slice(-1).map((call) => call.body.prompt_cache_key);
    assert.equal(keys[0], responsesBodies[0].prompt_cache_key);

    const body = await res.json();
    assert.equal(body.usage.input_tokens, 2, "Anthropic input_tokens = total - cache");
    assert.equal(body.usage.cache_read_input_tokens, 8);
    assert.equal(usageRecord(env.meteringSink).tokens_input, 10);
  } finally {
    await env.stop();
  }
});

test("cache e2e: conversazioni diverse non condividono la sessione (prompt_cache_key diversa)", async () => {
  const env = await boot({
    providers: [{ id: "acct-oc", provider: "opencode-go", default_model: "grok-4.6" }],
    route: () => jsonOk(responsesPayload),
  });
  try {
    await post(env.baseUrl, "/v1/messages", anthropicBody({ text: "domanda A", model: "grok-4.6" }));
    await post(env.baseUrl, "/v1/messages", anthropicBody({ text: "domanda B", model: "grok-4.6" }));
    const keys = env.calls.filter((call) => call.url.endsWith("/responses")).map((call) => call.body.prompt_cache_key);
    assert.equal(keys.length, 2);
    assert.notEqual(keys[0], keys[1]);
  } finally {
    await env.stop();
  }
});

// ---------------------------------------------------------------------------
// 6. x-opencode-session stabile per conversazione
// ---------------------------------------------------------------------------

test("cache e2e: x-opencode-session stabile per conversazione e diversa tra conversazioni", async () => {
  const env = await boot({
    providers: [{ id: "acct-oc", provider: "opencode-go", default_model: "minimax-m3" }],
    route: () => jsonOk({
      id: "msg_1", type: "message", role: "assistant", model: "minimax-m3",
      content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 1 },
    }),
  });
  try {
    await post(env.baseUrl, "/v1/messages", anthropicBody({ text: "stessa conversazione", model: "minimax-m3" }));
    await post(env.baseUrl, "/v1/messages", anthropicBody({ text: "stessa conversazione", model: "minimax-m3" }));
    await post(env.baseUrl, "/v1/messages", anthropicBody({ text: "altra conversazione", model: "minimax-m3" }));

    const sessions = env.calls.map((call) => call.headers["x-opencode-session"]);
    assert.equal(sessions.length, 3);
    assert.ok(sessions.every((value) => typeof value === "string" && value.length > 0), "x-opencode-session must always be sent");
    assert.ok(!sessions.some((value) => String(value).startsWith("llmproxy-")), "no more per-request ids");
    assert.equal(sessions[0], sessions[1], "same conversation -> same session");
    assert.notEqual(sessions[0], sessions[2], "different conversation -> different session");
  } finally {
    await env.stop();
  }
});

test("cache e2e: un header di sessione del client vince e viene validato", async () => {
  const env = await boot({
    providers: [{ id: "acct-oc", provider: "opencode-go", default_model: "minimax-m3" }],
    route: () => jsonOk({
      id: "msg_1", type: "message", role: "assistant", model: "minimax-m3",
      content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 1 },
    }),
  });
  try {
    await post(env.baseUrl, "/v1/messages", anthropicBody({ text: "x", model: "minimax-m3" }), { "x-opencode-session": "cliente-sessione-1" });
    await post(env.baseUrl, "/v1/messages", anthropicBody({ text: "x", model: "minimax-m3" }), { "x-session-affinity": "affinita-2" });
    await post(env.baseUrl, "/v1/messages", anthropicBody({ text: "x", model: "minimax-m3" }), { "x-opencode-session": "a".repeat(200) });
    const sessions = env.calls.map((call) => call.headers["x-opencode-session"]);
    assert.equal(sessions[0], "cliente-sessione-1");
    assert.equal(sessions[1], "affinita-2");
    assert.equal(sessions[2].length, 32, "invalid (too long) value is ignored and replaced by the derived session");
  } finally {
    await env.stop();
  }
});

// ---------------------------------------------------------------------------
// 7. Affinita' account per sessione (failover invariato)
// ---------------------------------------------------------------------------

function chatOk(content, usage = { prompt_tokens: 5, completion_tokens: 1 }) {
  return jsonOk({
    id: "chatcmpl-1",
    model: "deepseek-v4-flash",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage,
  });
}

test("cache e2e: la stessa sessione resta sullo stesso account finche' e' utilizzabile", async () => {
  let acct1Calls = 0;
  const env = await boot({
    providers: [
      { id: "acct-1", provider: "deepseek", default_model: "deepseek-v4-flash" },
      { id: "acct-2", provider: "deepseek", default_model: "deepseek-v4-flash" },
    ],
    route: (entry) => {
      if (entry.headers.Authorization === "Bearer token-acct-1") {
        acct1Calls += 1;
        // primo account: fuori uso una volta sola (429), poi torna disponibile
        return acct1Calls === 1 ? httpError(429, { error: { message: "rate limited" } }) : chatOk("served by acct-1");
      }
      return chatOk("served by acct-2");
    },
  });
  try {
    const headers = { "x-session-affinity": "conversazione-affine" };
    const first = await post(env.baseUrl, "/v1/messages", anthropicBody({ text: "uno" }), headers);
    assert.equal(first.status, 200);
    assert.deepEqual(env.calls.map((call) => call.headers.Authorization), ["Bearer token-acct-1", "Bearer token-acct-2"]);

    // l'account preferito torna disponibile; l'affinita' lo bypassa comunque
    const reset = await post(env.baseUrl, "/api/providers/load/reset", {});
    assert.equal(reset.status, 200);
    const second = await post(env.baseUrl, "/v1/messages", anthropicBody({ text: "due" }), headers);
    assert.equal(second.status, 200);
    assert.equal(
      env.calls.filter((call) => call.headers.Authorization === "Bearer token-acct-1").length,
      1,
      "the session must stay on the account it was using",
    );
    assert.equal(env.calls.filter((call) => call.headers.Authorization === "Bearer token-acct-2").length, 2);
  } finally {
    await env.stop();
  }
});

test("cache e2e: se l'account preferito e' in cooldown la richiesta va sull'altro (nessun errore extra)", async () => {
  const env = await boot({
    providers: [
      { id: "acct-1", provider: "deepseek", default_model: "deepseek-v4-flash" },
      { id: "acct-2", provider: "deepseek", default_model: "deepseek-v4-flash" },
    ],
    route: (entry) => (entry.headers.Authorization === "Bearer token-acct-1"
      ? httpError(429, { error: { message: "rate limited" } })
      : chatOk("served by acct-2")),
  });
  try {
    const headers = { "x-session-affinity": "sessione-cooldown" };
    const first = await post(env.baseUrl, "/v1/messages", anthropicBody({ text: "uno" }), headers);
    const second = await post(env.baseUrl, "/v1/messages", anthropicBody({ text: "due" }), headers);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(env.calls.filter((call) => call.headers.Authorization === "Bearer token-acct-1").length, 1, "cooling account is not retried");
    assert.equal(env.calls.filter((call) => call.headers.Authorization === "Bearer token-acct-2").length, 2);
  } finally {
    await env.stop();
  }
});

test("strict provider probe: un errore dell'account testato non viene mascherato dal fallback", async () => {
  const env = await boot({
    providers: [
      { id: "acct-1", provider: "deepseek", default_model: "deepseek-v4-flash" },
      { id: "acct-2", provider: "deepseek", default_model: "deepseek-v4-flash" },
    ],
    route: (entry) => (entry.headers.Authorization === "Bearer token-acct-1"
      ? httpError(403, { error: { message: "workspace access denied" } })
      : chatOk("served by acct-2")),
  });
  try {
    const res = await post(
      env.baseUrl,
      "/v1/messages",
      anthropicBody({ provider: "acct-1" }),
      { "x-llmproxy-strict-provider": "true", "x-llmproxy-strict-model": "true" },
    );
    assert.equal(res.status, 403);
    assert.equal(env.calls.length, 1, "strict probing must not call another account");
    assert.equal(env.calls[0].headers.Authorization, "Bearer token-acct-1");
    assert.equal(env.calls[0].body.model, "deepseek-v4-flash");
  } finally {
    await env.stop();
  }
});

// ---------------------------------------------------------------------------
// 8. Body upstream invariato (chiave della cache)
// ---------------------------------------------------------------------------

test("cache e2e: system, messages e tools inviati al provider restano identici e nello stesso ordine", async () => {
  const tools = [
    { name: "read_file", description: "Legge un file", input_schema: { type: "object", properties: { path: { type: "string" } } } },
    { name: "write_file", description: "Scrive un file", input_schema: { type: "object", properties: { path: { type: "string" } } } },
  ];
  const env = await boot({ providers: deepseek(), route: () => chatOk("ok") });
  try {
    const res = await post(env.baseUrl, "/v1/messages", {
      model: "deepseek-v4-flash",
      max_tokens: 32,
      system: [{ type: "text", text: "Sei un assistente", cache_control: { type: "ephemeral" } }],
      messages: [
        { role: "user", content: [{ type: "text", text: "prima", cache_control: { type: "ephemeral" } }] },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        { role: "user", content: [{ type: "text", text: "seconda" }] },
      ],
      tools,
    });
    assert.equal(res.status, 200);
    const sent = env.calls[0].body;
    assert.deepEqual(sent.messages.map((message) => message.role), ["system", "user", "assistant", "user"]);
    assert.equal(sent.messages[0].content, "Sei un assistente");
    assert.equal(sent.messages[1].content, "prima");
    assert.equal(sent.messages[3].content, "seconda");
    assert.deepEqual(sent.tools.map((tool) => tool.function.name), ["read_file", "write_file"]);
    assert.deepEqual(sent.tools.map((tool) => tool.function.description), ["Legge un file", "Scrive un file"]);
    assert.equal(sent.prompt_cache_key, undefined, "prompt_cache_key only for Responses models");
  } finally {
    await env.stop();
  }
});

test("cache e2e: il prompt_cache_key del client (/v1/responses) fissa la sessione", async () => {
  const env = await boot({
    providers: [{ id: "acct-oc", provider: "opencode-go", default_model: "grok-4.6" }],
    route: () => jsonOk(responsesPayload),
  });
  try {
    const res = await post(env.baseUrl, "/v1/responses", {
      model: "grok-4.6",
      input: [{ role: "user", content: [{ type: "input_text", text: "ciao" }] }],
      prompt_cache_key: "cliente-sessione-9",
    });
    assert.equal(res.status, 200);
    assert.equal(env.calls[0].body.prompt_cache_key, "cliente-sessione-9");
  } finally {
    await env.stop();
  }
});
