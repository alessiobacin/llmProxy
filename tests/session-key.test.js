"use strict";

// Prompt cache (0.3.136): identita' di sessione stabile per conversazione.
// Precedenza: x-opencode-session -> x-session-affinity -> session_id -> x-session-id ->
// prompt_cache_key -> hash derivato (client key hashed, modello, system, primo messaggio utente).

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  normalizeSessionKey,
  resolveSessionKey,
  deriveSessionKey,
  describeConversation,
  clientKeyIdentity,
} = require("../lib/ts-build/gateway/transport/session-key");

const base = { clientKey: "sk-live-secret", model: "minimax-m3", systemPrompt: "you are helpful", firstUserMessage: "ciao" };

test("resolveSessionKey: x-opencode-session wins over everything else", () => {
  const key = resolveSessionKey({
    ...base,
    headers: { "x-opencode-session": "oc-1", "x-session-affinity": "aff-1", session_id: "sid-1", "x-session-id": "xsid-1" },
    promptCacheKey: "pck-1",
  });
  assert.equal(key, "oc-1");
});

test("resolveSessionKey: header precedence order", () => {
  assert.equal(resolveSessionKey({ ...base, headers: { "x-session-affinity": "aff-1", session_id: "sid-1", "x-session-id": "xsid-1" } }), "aff-1");
  assert.equal(resolveSessionKey({ ...base, headers: { session_id: "sid-1", "x-session-id": "xsid-1" } }), "sid-1");
  assert.equal(resolveSessionKey({ ...base, headers: { "x-session-id": "xsid-1" } }), "xsid-1");
});

test("resolveSessionKey: header lookup is case-insensitive", () => {
  assert.equal(resolveSessionKey({ ...base, headers: { "X-Session-Affinity": "aff-2" } }), "aff-2");
});

test("resolveSessionKey: prompt_cache_key is used when no header is valid", () => {
  assert.equal(resolveSessionKey({ ...base, headers: {}, promptCacheKey: "pck-2" }), "pck-2");
});

test("resolveSessionKey: invalid values are skipped, never an error", () => {
  const long = "a".repeat(129);
  assert.equal(resolveSessionKey({ ...base, headers: { "x-opencode-session": long, "x-session-id": "fallback" } }), "fallback");
  assert.equal(resolveSessionKey({ ...base, headers: { "x-opencode-session": "bad value!", "x-session-id": "fallback" } }), "fallback");
  assert.equal(resolveSessionKey({ ...base, headers: { "x-opencode-session": "   " }, promptCacheKey: "pck-3" }), "pck-3");
  assert.doesNotMatch(resolveSessionKey({ ...base, headers: { "x-opencode-session": long } }), /^a{129}$/);
});

test("normalizeSessionKey: trims, bounds length to 128 and keeps charset A-Za-z0-9._:-", () => {
  assert.equal(normalizeSessionKey("  abc-1_2.3:x  "), "abc-1_2.3:x");
  assert.equal(normalizeSessionKey("a".repeat(128)), "a".repeat(128));
  assert.equal(normalizeSessionKey("a".repeat(129)), null);
  assert.equal(normalizeSessionKey(""), null);
  assert.equal(normalizeSessionKey("with space"), null);
  assert.equal(normalizeSessionKey("sla/sh"), null);
  assert.equal(normalizeSessionKey(undefined), null);
  assert.equal(normalizeSessionKey(42), null);
});

test("derived session: stable across identical conversations, different per conversation", () => {
  const a = resolveSessionKey({ ...base, headers: {} });
  const b = resolveSessionKey({ ...base, headers: {} });
  assert.equal(a, b);
  assert.match(a, /^[a-f0-9]{32}$/);
  assert.notEqual(a, deriveSessionKey({ ...base, firstUserMessage: "altro" }));
  assert.notEqual(a, deriveSessionKey({ ...base, model: "glm-5.3" }));
  assert.notEqual(a, deriveSessionKey({ ...base, systemPrompt: "you are terse" }));
  assert.notEqual(a, deriveSessionKey({ ...base, clientKey: "sk-other" }));
});

test("derived session: the client key never appears in clear", () => {
  const key = resolveSessionKey({ ...base, headers: {} });
  assert.ok(!key.includes("sk-live-secret"));
  assert.ok(!clientKeyIdentity({ authorization: "Bearer sk-live-secret" }).includes("sk-live-secret"));
});

test("clientKeyIdentity: stable hash of the inbound credential, anonymous when absent", () => {
  const viaApiKey = clientKeyIdentity({ "x-api-key": "sk-1" });
  assert.match(viaApiKey, /^[a-f0-9]{16,}$/);
  assert.equal(viaApiKey, clientKeyIdentity({ "X-Api-Key": "sk-1" }));
  assert.notEqual(viaApiKey, clientKeyIdentity({ "x-api-key": "sk-2" }));
  assert.equal(clientKeyIdentity({}), "anonymous");
  assert.equal(clientKeyIdentity(undefined), "anonymous");
});

test("describeConversation: flattens Anthropic system block and first user message", () => {
  const described = describeConversation({
    system: [{ type: "text", text: "part one" }, { type: "text", text: "part two" }],
    messages: [
      { role: "assistant", content: "ignored" },
      { role: "user", content: [{ type: "text", text: "prima domanda" }, { type: "text", text: "+ coda" }] },
    ],
  });
  assert.equal(described.systemPrompt, "part one\npart two");
  assert.equal(described.firstUserMessage, "prima domanda\n+ coda");
});

test("describeConversation: string system/messages and empty body", () => {
  assert.deepEqual(
    describeConversation({ system: "sys", messages: [{ role: "user", content: "hello" }] }),
    { systemPrompt: "sys", firstUserMessage: "hello" },
  );
  assert.deepEqual(describeConversation(undefined), { systemPrompt: "", firstUserMessage: "" });
});

test("different conversations never share a session", () => {
  const one = resolveSessionKey({ ...base, headers: {}, ...describeConversation({ messages: [{ role: "user", content: "domanda A" }] }) });
  const two = resolveSessionKey({ ...base, headers: {}, ...describeConversation({ messages: [{ role: "user", content: "domanda B" }] }) });
  assert.notEqual(one, two);
});
