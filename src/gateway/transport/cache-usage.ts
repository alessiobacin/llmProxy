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

type UsageLike = Record<string, unknown>;

export type CacheCounters = { cacheReadTokens: number; cacheWriteTokens: number };

export type CacheUsage = CacheCounters & { inputTokens: number; outputTokens: number };

export type AnthropicUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
};

export type OpenAiUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  prompt_tokens_details?: { cached_tokens: number };
};

export type ResponsesUsage = {
  input_tokens: number;
  output_tokens: number;
  input_tokens_details?: { cached_tokens: number };
};

function asUsage(rawUsage: unknown): UsageLike {
  return rawUsage && typeof rawUsage === "object" ? (rawUsage as UsageLike) : {};
}

function nested(usage: UsageLike, key: string): UsageLike {
  return asUsage(usage[key]);
}

function nonNegative(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function firstNonNegative(...values: unknown[]): number | null {
  for (const value of values) {
    const parsed = nonNegative(value);
    if (parsed !== null) return parsed;
  }
  return null;
}

export function extractCacheCounters(rawUsage: unknown): CacheCounters {
  const usage = asUsage(rawUsage);
  const promptDetails = nested(usage, "prompt_tokens_details");
  const inputDetails = nested(usage, "input_tokens_details");
  const cacheReadTokens = firstNonNegative(
    promptDetails.cached_tokens,
    inputDetails.cached_tokens,
    usage.prompt_cache_hit_tokens,
    usage.cache_read_input_tokens,
  ) ?? 0;
  const cacheWriteTokens = firstNonNegative(usage.cache_creation_input_tokens, promptDetails.cache_creation_tokens) ?? 0;
  return { cacheReadTokens, cacheWriteTokens };
}

/** True when input_tokens is Anthropic's uncached remainder instead of a total. */
function reportsAnthropicSplit(usage: UsageLike): boolean {
  return usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined;
}

export function extractUsage(rawUsage: unknown): CacheUsage {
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

export function toAnthropicUsage(usage: CacheUsage): AnthropicUsage {
  const out: AnthropicUsage = {
    input_tokens: Math.max(0, usage.inputTokens - usage.cacheReadTokens - usage.cacheWriteTokens),
    output_tokens: usage.outputTokens,
  };
  if (usage.cacheReadTokens > 0) out.cache_read_input_tokens = usage.cacheReadTokens;
  if (usage.cacheWriteTokens > 0) out.cache_creation_input_tokens = usage.cacheWriteTokens;
  return out;
}

export function toOpenAiUsage(usage: CacheUsage): OpenAiUsage {
  const out: OpenAiUsage = { prompt_tokens: usage.inputTokens, completion_tokens: usage.outputTokens };
  if (usage.cacheReadTokens > 0) out.prompt_tokens_details = { cached_tokens: usage.cacheReadTokens };
  return out;
}

export function toResponsesUsage(usage: CacheUsage): ResponsesUsage {
  const out: ResponsesUsage = { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens };
  if (usage.cacheReadTokens > 0) out.input_tokens_details = { cached_tokens: usage.cacheReadTokens };
  return out;
}

/** Total input tokens: what metering, quota and stats must count. */
export function totalInputTokens(rawUsage: unknown): number {
  return extractUsage(rawUsage).inputTokens;
}
