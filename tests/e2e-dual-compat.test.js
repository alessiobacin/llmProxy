"use strict";

/**
 * End-to-end matrix: every client dialect llmProxy speaks (Anthropic Messages,
 * OpenAI Chat Completions, OpenAI Responses) against every upstream dialect it
 * can talk to (OpenAI-chat-style and Anthropic-Messages-style), with real HTTP
 * sockets on both sides, streaming and non-streaming, plus a tool-call round trip.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const TEST_HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-e2e-compat-home-"));
fs.mkdirSync(path.join(TEST_HOME_DIR, ".claude"), { recursive: true });
fs.writeFileSync(path.join(TEST_HOME_DIR, ".claude", "settings.json"), JSON.stringify({
}, null, 2));
process.env.HOME = TEST_HOME_DIR;

const { createApp } = require("../lib/app");
const { createTokenStore } = require("../lib/token-store");

const UPSTREAMS = {
  openai: { providerKind: "deepseek", host: "api.deepseek.com", label: "OpenAI-style upstream" },
  anthropic: { providerKind: "anthropic", host: "api.anthropic.com", label: "Anthropic-style upstream" },
};

function sse(res, lines) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const line of lines) res.write(line);
  res.end();
}

function startUpstream(kind) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || "{}");
    seen.push({ url: req.url, headers: req.headers, body });
    const wantsTool = Array.isArray(body.tools) && body.tools.length > 0;
    const toolName = wantsTool ? (body.tools[0].function?.name || body.tools[0].name) : null;
    const model = body.model || "m";

    if (kind === "openai") {
      if (body.stream) {
        const chunk = (delta, finish = null, extra = {}) =>
          `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
        return sse(res, wantsTool
          ? [
              chunk({ role: "assistant", content: "" }),
              chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: toolName, arguments: "" } }] }),
              chunk({ tool_calls: [{ index: 0, function: { arguments: "{\"city\":\"Torino\"}" } }] }),
              chunk({}, "tool_calls", { usage: { prompt_tokens: 7, completion_tokens: 4 } }),
              "data: [DONE]\n\n",
            ]
          : [
              chunk({ role: "assistant", content: "" }),
              chunk({ content: "ciao " }),
              chunk({ content: "dal mondo" }),
              chunk({}, "stop", { usage: { prompt_tokens: 7, completion_tokens: 4 } }),
              "data: [DONE]\n\n",
            ]);
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({
        id: "chatcmpl-1", object: "chat.completion", model,
        choices: [{
          index: 0,
          message: wantsTool
            ? { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: toolName, arguments: "{\"city\":\"Torino\"}" } }] }
            : { role: "assistant", content: "ciao dal mondo" },
          finish_reason: wantsTool ? "tool_calls" : "stop",
        }],
        usage: { prompt_tokens: 7, completion_tokens: 4 },
      }));
    }

    // Anthropic Messages upstream
    if (body.stream) {
      const ev = (name, data) => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`;
      return sse(res, wantsTool
        ? [
            ev("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model, content: [], usage: { input_tokens: 7, output_tokens: 0 } } }),
            ev("content_block_start", { index: 0, content_block: { type: "tool_use", id: "toolu_1", name: toolName, input: {} } }),
            ev("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: "{\"city\":\"Torino\"}" } }),
            ev("content_block_stop", { index: 0 }),
            ev("message_delta", { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 4 } }),
            ev("message_stop", {}),
          ]
        : [
            ev("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model, content: [], usage: { input_tokens: 7, output_tokens: 0 } } }),
            ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
            ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ciao " } }),
            ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "dal mondo" } }),
            ev("content_block_stop", { index: 0 }),
            ev("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } }),
            ev("message_stop", {}),
          ]);
    }
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({
      id: "msg_1", type: "message", role: "assistant", model,
      content: wantsTool
        ? [{ type: "tool_use", id: "toolu_1", name: toolName, input: { city: "Torino" } }]
        : [{ type: "text", text: "ciao dal mondo" }],
      stop_reason: wantsTool ? "tool_use" : "end_turn",
      usage: { input_tokens: 7, output_tokens: 4 },
    }));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, seen, port: server.address().port })));
}

async function boot(kind) {
  const def = UPSTREAMS[kind];
  const upstream = await startUpstream(kind);
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-e2e-compat-"));
  const tokenStore = createTokenStore({ filePath: path.join(dataRoot, "copilot-token.json") });
  tokenStore.saveProvider(def.providerKind, {
    access_token: "token-x", token_type: "api_key", scope: "api_key", provider: def.providerKind, auth_type: "api_key",
    default_model: kind === "openai" ? "deepseek-v4-flash" : "claude-sonnet-4.5",
  }, { name: def.providerKind });
  const fetchFn = (url, options) => {
    const parsed = new URL(String(url));
    if (parsed.host !== def.host) throw new Error(`unexpected upstream ${url}`);
    return fetch(`http://127.0.0.1:${upstream.port}${parsed.pathname}${parsed.search}`, options);
  };
  const app = createApp({ dataRoot, tokenStore, fetchFn, env: { LLMPROXY_RUNTIME_PROFILE: "development" } });
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const stop = async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => upstream.server.close(resolve));
  };
  return { baseUrl, upstream, stop };
}

const HEADERS = { "content-type": "application/json", "x-project-path": "/Users/example/e2e-compat" };
const post = (baseUrl, route, body) => fetch(`${baseUrl}${route}`, { method: "POST", headers: HEADERS, body: JSON.stringify(body) });

const WEATHER_TOOL_OPENAI = { type: "function", function: { name: "get_weather", description: "weather", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } } };
const WEATHER_TOOL_ANTHROPIC = { name: "get_weather", description: "weather", input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } };

function parseSse(text) {
  return text.split("\n\n").map((block) => block.trim()).filter(Boolean).map((block) => {
    const lines = block.split("\n");
    const event = lines.find((l) => l.startsWith("event:"))?.slice(6).trim() || null;
    const dataLine = lines.find((l) => l.startsWith("data:"))?.slice(5).trim() || "";
    let data = dataLine;
    if (dataLine && dataLine !== "[DONE]") { try { data = JSON.parse(dataLine); } catch { /* keep raw */ } }
    return { event, data };
  });
}

for (const kind of Object.keys(UPSTREAMS)) {
  const label = UPSTREAMS[kind].label;

  test(`E2E [${label}] Anthropic client /v1/messages, non-streaming`, async () => {
    const env = await boot(kind);
    try {
      const response = await post(env.baseUrl, "/v1/messages", { model: "m", max_tokens: 32, messages: [{ role: "user", content: "ciao" }] });
      assert.equal(response.status, 200);
      const payload = await response.json();
      assert.equal(payload.type, "message");
      assert.equal(payload.role, "assistant");
      assert.match(payload.content.map((b) => b.text || "").join(""), /ciao dal mondo/);
      assert.equal(payload.stop_reason, "end_turn");
      assert.equal(env.upstream.seen.length, 1);
    } finally { await env.stop(); }
  });

  test(`E2E [${label}] Anthropic client /v1/messages, streaming`, async () => {
    const env = await boot(kind);
    try {
      const response = await post(env.baseUrl, "/v1/messages", { model: "m", max_tokens: 32, stream: true, messages: [{ role: "user", content: "ciao" }] });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") || "", /text\/event-stream/);
      const events = parseSse(await response.text());
      const names = events.map((e) => e.event);
      assert.equal(names[0], "message_start");
      assert.ok(names.includes("content_block_delta"));
      assert.equal(names[names.length - 1], "message_stop");
      const text = events.filter((e) => e.event === "content_block_delta").map((e) => e.data.delta?.text || "").join("");
      assert.match(text, /ciao dal mondo/);
    } finally { await env.stop(); }
  });

  test(`E2E [${label}] OpenAI client /v1/chat/completions, non-streaming`, async () => {
    const env = await boot(kind);
    try {
      const response = await post(env.baseUrl, "/v1/chat/completions", { model: "m", max_tokens: 32, messages: [{ role: "user", content: "ciao" }] });
      assert.equal(response.status, 200);
      const payload = await response.json();
      assert.equal(payload.object, "chat.completion");
      assert.equal(payload.choices[0].message.role, "assistant");
      assert.match(payload.choices[0].message.content, /ciao dal mondo/);
      assert.equal(payload.choices[0].finish_reason, "stop");
      assert.ok(payload.usage.total_tokens >= 0 || payload.usage.prompt_tokens >= 0);
    } finally { await env.stop(); }
  });

  test(`E2E [${label}] OpenAI client /v1/chat/completions, streaming ends with [DONE]`, async () => {
    const env = await boot(kind);
    try {
      const response = await post(env.baseUrl, "/v1/chat/completions", { model: "m", max_tokens: 32, stream: true, messages: [{ role: "user", content: "ciao" }] });
      assert.equal(response.status, 200);
      const events = parseSse(await response.text());
      assert.equal(events[events.length - 1].data, "[DONE]");
      const chunks = events.filter((e) => typeof e.data === "object");
      assert.ok(chunks.every((c) => c.data.object === "chat.completion.chunk"));
      const text = chunks.map((c) => c.data.choices?.[0]?.delta?.content || "").join("");
      assert.match(text, /ciao dal mondo/);
      assert.ok(chunks.some((c) => c.data.choices?.[0]?.finish_reason === "stop"));
    } finally { await env.stop(); }
  });

  test(`E2E [${label}] OpenAI Responses client /v1/responses, non-streaming and streaming`, async () => {
    const env = await boot(kind);
    try {
      const plain = await post(env.baseUrl, "/v1/responses", { model: "m", input: "ciao", max_output_tokens: 32 });
      assert.equal(plain.status, 200);
      const payload = await plain.json();
      assert.equal(payload.object, "response");
      const text = JSON.stringify(payload.output);
      assert.match(text, /ciao dal mondo/);

      const streamed = await post(env.baseUrl, "/v1/responses", { model: "m", input: "ciao", max_output_tokens: 32, stream: true });
      assert.equal(streamed.status, 200);
      const raw = await streamed.text();
      assert.match(raw, /response\.created/);
      assert.match(raw, /response\.output_text\.delta/);
      assert.match(raw, /response\.completed/);
      assert.match(raw, /ciao dal mondo|ciao /);
    } finally { await env.stop(); }
  });

  test(`E2E [${label}] tool call round trip: OpenAI client gets tool_calls, Anthropic client gets tool_use`, async () => {
    const env = await boot(kind);
    try {
      const openai = await post(env.baseUrl, "/v1/chat/completions", {
        model: "m", max_tokens: 64, tools: [WEATHER_TOOL_OPENAI],
        messages: [{ role: "user", content: "che tempo fa a Torino?" }],
      });
      assert.equal(openai.status, 200);
      const o = await openai.json();
      assert.equal(o.choices[0].finish_reason, "tool_calls");
      const call = o.choices[0].message.tool_calls[0];
      assert.equal(call.type, "function");
      assert.equal(call.function.name, "get_weather");
      assert.deepEqual(JSON.parse(call.function.arguments), { city: "Torino" });

      const anthropic = await post(env.baseUrl, "/v1/messages", {
        model: "m", max_tokens: 64, tools: [WEATHER_TOOL_ANTHROPIC],
        messages: [{ role: "user", content: "che tempo fa a Torino?" }],
      });
      assert.equal(anthropic.status, 200);
      const a = await anthropic.json();
      assert.equal(a.stop_reason, "tool_use");
      const block = a.content.find((b) => b.type === "tool_use");
      assert.equal(block.name, "get_weather");
      assert.deepEqual(block.input, { city: "Torino" });
    } finally { await env.stop(); }
  });

  test(`E2E [${label}] tool result is carried back to the upstream in its own dialect`, async () => {
    const env = await boot(kind);
    try {
      const response = await post(env.baseUrl, "/v1/chat/completions", {
        model: "m", max_tokens: 64, tools: [WEATHER_TOOL_OPENAI],
        messages: [
          { role: "user", content: "che tempo fa a Torino?" },
          { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"Torino\"}" } }] },
          { role: "tool", tool_call_id: "call_1", content: "soleggiato, 18 gradi" },
        ],
      });
      assert.equal(response.status, 200);
      const sent = env.upstream.seen[0].body;
      const serialized = JSON.stringify(sent.messages);
      assert.match(serialized, /soleggiato, 18 gradi/);
      if (kind === "anthropic") assert.match(serialized, /tool_result/, "Anthropic upstream must receive a tool_result block");
      else assert.match(serialized, /"role":"tool"/, "OpenAI upstream must receive a tool message");
    } finally { await env.stop(); }
  });
}

test("E2E: upstream authentication uses each dialect's own headers", async () => {
  const openai = await boot("openai");
  const anthropic = await boot("anthropic");
  try {
    await post(openai.baseUrl, "/v1/messages", { model: "m", max_tokens: 8, messages: [{ role: "user", content: "x" }] });
    await post(anthropic.baseUrl, "/v1/chat/completions", { model: "m", max_tokens: 8, messages: [{ role: "user", content: "x" }] });
    const o = openai.upstream.seen[0];
    const a = anthropic.upstream.seen[0];
    assert.equal(o.headers.authorization, "Bearer token-x");
    assert.equal(a.headers["x-api-key"], "token-x");
    assert.ok(a.headers["anthropic-version"], "anthropic-version header is required by the Anthropic API");
    assert.match(o.url, /\/chat\/completions$/);
    assert.match(a.url, /\/messages$/);
  } finally {
    await openai.stop();
    await anthropic.stop();
  }
});

test("E2E: /v1/models lists the virtual llmproxy model plus configured provider models", async () => {
  const env = await boot("openai");
  try {
    const response = await fetch(`${env.baseUrl}/v1/models`);
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.object, "list");
    const ids = payload.data.map((m) => m.id);
    assert.ok(ids.some((id) => /^llmproxy/i.test(id)), `virtual model missing: ${ids}`);
    assert.ok(ids.some((id) => /deepseek/i.test(id)));
    assert.deepEqual(payload.models, payload.data);
  } finally { await env.stop(); }
});
