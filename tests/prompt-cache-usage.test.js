"use strict";

// Prompt cache (0.3.136): i contatori di cache del provider vengono letti da tutti i
// formati noti e ri-espressi per protocollo, senza mai perdere il totale di input
// (metering, quota e statistiche contano sempre il totale).

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  extractCacheCounters,
  extractUsage,
  toAnthropicUsage,
  toOpenAiUsage,
  toResponsesUsage,
  totalInputTokens,
} = require("../lib/ts-build/gateway/transport/cache-usage");

test("cache counters: prompt_tokens_details.cached_tokens (OpenAI chat)", () => {
  const counters = extractCacheCounters({ prompt_tokens: 920, prompt_tokens_details: { cached_tokens: 800 } });
  assert.deepEqual(counters, { cacheReadTokens: 800, cacheWriteTokens: 0 });
});

test("cache counters: input_tokens_details.cached_tokens (OpenAI responses)", () => {
  const counters = extractCacheCounters({ input_tokens: 920, input_tokens_details: { cached_tokens: 800 } });
  assert.deepEqual(counters, { cacheReadTokens: 800, cacheWriteTokens: 0 });
});

test("cache counters: prompt_cache_hit_tokens (DeepSeek)", () => {
  const counters = extractCacheCounters({ prompt_tokens: 10, prompt_cache_hit_tokens: 6 });
  assert.deepEqual(counters, { cacheReadTokens: 6, cacheWriteTokens: 0 });
});

test("cache counters: cache_read_input_tokens + cache_creation_input_tokens (Anthropic)", () => {
  const counters = extractCacheCounters({ input_tokens: 120, cache_read_input_tokens: 800, cache_creation_input_tokens: 30 });
  assert.deepEqual(counters, { cacheReadTokens: 800, cacheWriteTokens: 30 });
});

test("cache counters: no cache fields -> zeros", () => {
  assert.deepEqual(extractCacheCounters({ prompt_tokens: 5, completion_tokens: 2 }), { cacheReadTokens: 0, cacheWriteTokens: 0 });
  assert.deepEqual(extractCacheCounters(null), { cacheReadTokens: 0, cacheWriteTokens: 0 });
});

test("extractUsage: OpenAI total is prompt_tokens (cache included)", () => {
  assert.deepEqual(extractUsage({ prompt_tokens: 920, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 800 } }), {
    inputTokens: 920,
    outputTokens: 40,
    cacheReadTokens: 800,
    cacheWriteTokens: 0,
  });
});

test("extractUsage: Anthropic input_tokens is the uncached remainder, total is rebuilt", () => {
  assert.deepEqual(extractUsage({ input_tokens: 120, output_tokens: 40, cache_read_input_tokens: 800, cache_creation_input_tokens: 30 }), {
    inputTokens: 950,
    outputTokens: 40,
    cacheReadTokens: 800,
    cacheWriteTokens: 30,
  });
});

test("toAnthropicUsage: input_tokens is total minus cache, cache fields present only when > 0", () => {
  assert.deepEqual(toAnthropicUsage({ inputTokens: 950, outputTokens: 40, cacheReadTokens: 800, cacheWriteTokens: 30 }), {
    input_tokens: 120,
    output_tokens: 40,
    cache_read_input_tokens: 800,
    cache_creation_input_tokens: 30,
  });
  assert.deepEqual(toAnthropicUsage({ inputTokens: 7, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 }), {
    input_tokens: 7,
    output_tokens: 2,
  });
});

test("toAnthropicUsage: never negative when the provider over-reports cache", () => {
  const usage = toAnthropicUsage({ inputTokens: 10, outputTokens: 1, cacheReadTokens: 900, cacheWriteTokens: 0 });
  assert.equal(usage.input_tokens, 0);
  assert.equal(usage.cache_read_input_tokens, 900);
});

test("round trip: Anthropic split -> total -> Anthropic split", () => {
  const original = { input_tokens: 5, output_tokens: 3, cache_read_input_tokens: 90, cache_creation_input_tokens: 11 };
  assert.deepEqual(toAnthropicUsage(extractUsage(original)), original);
});

test("toOpenAiUsage: prompt_tokens is the total plus cached details", () => {
  assert.deepEqual(toOpenAiUsage(extractUsage({ prompt_tokens: 920, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 800 } })), {
    prompt_tokens: 920,
    completion_tokens: 40,
    prompt_tokens_details: { cached_tokens: 800 },
  });
  assert.deepEqual(toOpenAiUsage(extractUsage({ prompt_tokens: 5, completion_tokens: 2 })), {
    prompt_tokens: 5,
    completion_tokens: 2,
  });
});

test("toResponsesUsage: input_tokens is the total plus input_tokens_details", () => {
  assert.deepEqual(toResponsesUsage(extractUsage({ input_tokens: 120, output_tokens: 40, cache_read_input_tokens: 800 })), {
    input_tokens: 920,
    output_tokens: 40,
    input_tokens_details: { cached_tokens: 800 },
  });
  assert.deepEqual(toResponsesUsage(extractUsage({ input_tokens: 5, output_tokens: 2 })), {
    input_tokens: 5,
    output_tokens: 2,
  });
});

test("totalInputTokens: metering keeps counting the total from an Anthropic usage", () => {
  assert.equal(totalInputTokens({ input_tokens: 120, output_tokens: 40, cache_read_input_tokens: 800, cache_creation_input_tokens: 30 }), 950);
  assert.equal(totalInputTokens({ input_tokens: 7, output_tokens: 2 }), 7);
  assert.equal(totalInputTokens(undefined), 0);
});
