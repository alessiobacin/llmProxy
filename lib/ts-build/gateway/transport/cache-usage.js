"use strict";
// Prompt cache counters (0.3.136).
//
// One canonical shape for every provider/protocol:
//   { inputTokens /* totale, cache inclusa */, outputTokens, cacheReadTokens, cacheWriteTokens }
//
// Providers disagree on the wire:
//  - OpenAI chat:      prompt_tokens (total) + prompt_tokens_details.cached_tokens
//  - OpenAI responses: input_tokens (total) + input_tokens_details.cached_tokens
//  - DeepSeek:         prompt_tokens (total) + prompt_cache_hit_tokens
//  - Anthropic:        input_tokens (uncached remainder) + cache_read/cache_creation_input_tokens
//                       (total = input_tokens + cache_read + cache_creation)
Object.defineProperty(exports, "__esModule", { value: true });
exports.extractCacheCounters = extractCacheCounters;
exports.extractUsage = extractUsage;
exports.toAnthropicUsage = toAnthropicUsage;
exports.toOpenAiUsage = toOpenAiUsage;
exports.toResponsesUsage = toResponsesUsage;
exports.totalInputTokens = totalInputTokens;
function asUsage(rawUsage) {
    return rawUsage && typeof rawUsage === "object" ? rawUsage : {};
}
function nested(usage, key) {
    return asUsage(usage[key]);
}
function nonNegative(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}
function firstNonNegative(...values) {
    for (const value of values) {
        const parsed = nonNegative(value);
        if (parsed !== null)
            return parsed;
    }
    return null;
}
function extractCacheCounters(rawUsage) {
    const usage = asUsage(rawUsage);
    const promptDetails = nested(usage, "prompt_tokens_details");
    const inputDetails = nested(usage, "input_tokens_details");
    const cacheReadTokens = firstNonNegative(promptDetails.cached_tokens, inputDetails.cached_tokens, usage.prompt_cache_hit_tokens, usage.cache_read_input_tokens) ?? 0;
    const cacheWriteTokens = firstNonNegative(usage.cache_creation_input_tokens, promptDetails.cache_creation_tokens) ?? 0;
    return { cacheReadTokens, cacheWriteTokens };
}
/** True when input_tokens is Anthropic's uncached remainder instead of a total. */
function reportsAnthropicSplit(usage) {
    return usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined;
}
function extractUsage(rawUsage) {
    const usage = asUsage(rawUsage);
    const { cacheReadTokens, cacheWriteTokens } = extractCacheCounters(usage);
    const totalTokens = firstNonNegative(usage.total_tokens, usage.totalTokens);
    const outputTokens = firstNonNegative(usage.output_tokens, usage.completion_tokens, usage.outputTokens, usage.completionTokens);
    const reportedInput = firstNonNegative(usage.input_tokens, usage.prompt_tokens, usage.inputTokens, usage.promptTokens);
    const totalInput = reportedInput ?? Math.max(0, (totalTokens ?? 0) - (outputTokens ?? 0));
    const inputTokens = reportsAnthropicSplit(usage) ? totalInput + cacheReadTokens + cacheWriteTokens : totalInput;
    return {
        inputTokens,
        outputTokens: outputTokens ?? Math.max(0, (totalTokens ?? 0) - inputTokens),
        cacheReadTokens,
        cacheWriteTokens,
    };
}
function toAnthropicUsage(usage) {
    const out = {
        input_tokens: Math.max(0, usage.inputTokens - usage.cacheReadTokens - usage.cacheWriteTokens),
        output_tokens: usage.outputTokens,
    };
    if (usage.cacheReadTokens > 0)
        out.cache_read_input_tokens = usage.cacheReadTokens;
    if (usage.cacheWriteTokens > 0)
        out.cache_creation_input_tokens = usage.cacheWriteTokens;
    return out;
}
function toOpenAiUsage(usage) {
    const out = { prompt_tokens: usage.inputTokens, completion_tokens: usage.outputTokens };
    if (usage.cacheReadTokens > 0)
        out.prompt_tokens_details = { cached_tokens: usage.cacheReadTokens };
    return out;
}
function toResponsesUsage(usage) {
    const out = { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens };
    if (usage.cacheReadTokens > 0)
        out.input_tokens_details = { cached_tokens: usage.cacheReadTokens };
    return out;
}
/** Total input tokens: what metering, quota and stats must count. */
function totalInputTokens(rawUsage) {
    return extractUsage(rawUsage).inputTokens;
}
