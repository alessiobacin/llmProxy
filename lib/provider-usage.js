"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const readline = require("node:readline");

const UPSTREAM_TTL_MS = 60_000;
const upstreamCache = new Map();
const PERIODS = ["daily", "weekly", "monthly"];

function startOfUtcDay(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function startOfUtcWeek(date) {
  const start = startOfUtcDay(date);
  const weekday = (start.getUTCDay() + 6) % 7;
  start.setUTCDate(start.getUTCDate() - weekday);
  return start;
}

function startOfUtcMonth(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

function periodBounds(now) {
  const day = startOfUtcDay(now);
  const week = startOfUtcWeek(now);
  const month = startOfUtcMonth(now);
  return {
    daily: { start: day, end: new Date(day.getTime() + 86400000) },
    weekly: { start: week, end: new Date(week.getTime() + 7 * 86400000) },
    monthly: { start: month, end: new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1)) },
  };
}

function makeUsageCounter() {
  return { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

function addRecord(counter, record) {
  if (record.success === false) return;
  const input = Number(record.tokens_input ?? record.prompt_tokens ?? 0) || 0;
  const output = Number(record.tokens_output ?? record.completion_tokens ?? 0) || 0;
  counter.requests++;
  counter.inputTokens += input;
  counter.outputTokens += output;
  counter.totalTokens += input + output;
  counter.cacheReadTokens += Number(record.cache_read_tokens || 0) || 0;
  counter.cacheWriteTokens += Number(record.cache_write_tokens || 0) || 0;
}

function makeLocalAccumulator() {
  return {
    periods: Object.fromEntries(PERIODS.map((period) => [period, makeUsageCounter()])),
    byModel: new Map(),
  };
}

function addLocalRecord(accumulator, record, bounds, timestamp) {
  if (!accumulator || record.success === false) return;
  const model = String(record.model_used || record.model_requested || "unknown");
  if (!accumulator.byModel.has(model)) {
    accumulator.byModel.set(model, Object.fromEntries(PERIODS.map((period) => [period, makeUsageCounter()])));
  }
  for (const period of PERIODS) {
    const { start, end } = bounds[period];
    if (timestamp >= start.getTime() && timestamp < end.getTime()) {
      addRecord(accumulator.periods[period], record);
      addRecord(accumulator.byModel.get(model)[period], record);
    }
  }
}

async function forEachMeteringRecord({ records, meteringFilePath, oldestTimestamp, now }, callback) {
  if (Array.isArray(records)) {
    for (const record of records) {
      const timestamp = Date.parse(record?.timestamp || "");
      if (Number.isFinite(timestamp) && timestamp >= oldestTimestamp && timestamp <= now.getTime()) callback(record, timestamp);
    }
    return;
  }
  if (!meteringFilePath || !fs.existsSync(meteringFilePath)) return;
  const lines = readline.createInterface({ input: fs.createReadStream(meteringFilePath, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let record;
    try { record = JSON.parse(trimmed); } catch { continue; }
    const timestamp = Date.parse(record?.timestamp || "");
    if (Number.isFinite(timestamp) && timestamp >= oldestTimestamp && timestamp <= now.getTime()) callback(record, timestamp);
  }
}

function safeErrorMessage(value) {
  return String(value || "provider usage request failed")
    .replace(/Bearer\s+\S+/ig, "Bearer [redacted]")
    .replace(/sk-[A-Za-z0-9_-]+/g, "[redacted-key]")
    .slice(0, 240);
}

async function getCachedJson(cacheKey, url, accessToken, fetchFn) {
  const now = Date.now();
  const cached = upstreamCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.value;

  const response = await fetchFn(url, {
    method: "GET",
    headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
    signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(6000) : undefined,
  });
  let payload;
  try { payload = await response.json(); } catch { payload = null; }
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status}${payload?.error?.message ? `: ${payload.error.message}` : ""}`);
    error.status = response.status;
    throw error;
  }
  const value = { payload, observedAt: new Date(now).toISOString() };
  upstreamCache.set(cacheKey, { value, expiresAt: now + UPSTREAM_TTL_MS });
  return value;
}

function usageCacheKey(provider) {
  return crypto.createHash("sha256")
    .update(`${provider.id}|${provider.provider}|${provider.access_token || ""}`)
    .digest("hex");
}

function opencodeMeter(value) {
  if (!value || typeof value !== "object") return null;
  const usedPercent = Number(value.percent);
  if (!Number.isFinite(usedPercent)) return null;
  return {
    usedPercent,
    remainingPercent: Math.max(0, 100 - usedPercent),
    status: String(value.status || "unknown"),
    resetsAt: value.resetsAt || null,
    unit: "percent_of_account_allowance",
  };
}

function modelCatalogRows(payload) {
  const models = Array.isArray(payload?.data) ? payload.data : [];
  return models.filter((model) => model?.id).map((model) => ({
    id: String(model.id),
    name: String(model.name || model.id),
    monthlyUsageByPlan: model.go?.monthly_usage || null,
  }));
}

function openRouterQuota(payload) {
  const data = payload?.data || payload || {};
  const readNumber = (key) => Number.isFinite(Number(data[key])) ? Number(data[key]) : null;
  const budgets = Array.isArray(data.budgets) ? data.budgets : [];
  const periods = {};
  for (const [period, upstreamName] of [["daily", "daily"], ["weekly", "weekly"], ["monthly", "monthly"]]) {
    const budget = budgets.find((entry) => String(entry.reset_interval || "").toLowerCase() === period)
      || (String(data.limit_reset || "").toLowerCase() === period ? data.effective_budget || data : null);
    const spend = readNumber(`usage_${upstreamName}`);
    const limit = Number.isFinite(Number(budget?.limit_usd)) ? Number(budget.limit_usd)
      : (String(data.limit_reset || "").toLowerCase() === period ? readNumber("limit") : null);
    const remaining = Number.isFinite(Number(budget?.remaining_usd)) ? Number(budget.remaining_usd)
      : (String(data.limit_reset || "").toLowerCase() === period ? readNumber("limit_remaining") : null);
    periods[period] = {
      usedUsd: spend,
      limitUsd: limit,
      remainingUsd: remaining,
      usedPercent: spend != null && limit > 0 ? Number((spend / limit * 100).toFixed(2)) : null,
      resetsAt: budget?.resets_at || (String(data.limit_reset || "").toLowerCase() === period ? data.limit_reset_at || null : null),
      source: "openrouter-key-api",
    };
  }
  return { periods, isFreeTier: data.is_free_tier ?? null, freeModelDailyRequests: data.free_model_daily_requests || null };
}

async function fetchUpstream(provider, fetchFn) {
  const kind = String(provider.provider || "").toLowerCase();
  const accessToken = String(provider.access_token || "").trim();
  if (!accessToken) return { status: "not_configured" };
  const key = usageCacheKey(provider);

  try {
    if (kind === "opencode-go") {
      const [usageResult, modelResult] = await Promise.all([
        getCachedJson(`${key}:usage`, "https://opencode.ai/inference/go/v1/usage", accessToken, fetchFn),
        getCachedJson(`${key}:models`, "https://opencode.ai/inference/go/v1/models", accessToken, fetchFn).catch(() => null),
      ]);
      const raw = usageResult.payload?.usage || usageResult.payload || {};
      return {
        status: "available",
        source: "opencode-go-usage-api",
        observedAt: usageResult.observedAt,
        periods: {
          rolling5h: opencodeMeter(raw.rolling),
          weekly: opencodeMeter(raw.weekly),
          monthly: opencodeMeter(raw.monthly),
        },
        models: modelCatalogRows(modelResult?.payload),
        note: "La percentuale è sull’allowance dell’account condivisa tra modelli; l’API non restituisce token assoluti.",
      };
    }

    if (kind === "openrouter") {
      const result = await getCachedJson(`${key}:key`, "https://openrouter.ai/api/v1/key", accessToken, fetchFn);
      return { status: "available", source: "openrouter-key-api", observedAt: result.observedAt, ...openRouterQuota(result.payload) };
    }

    if (kind === "deepseek") {
      const result = await getCachedJson(`${key}:balance`, "https://api.deepseek.com/user/balance", accessToken, fetchFn);
      const data = result.payload?.data || result.payload || {};
      return {
        status: "available",
        source: "deepseek-balance-api",
        observedAt: result.observedAt,
        balance: Array.isArray(data.balance_infos) ? data.balance_infos.map((item) => ({
          currency: item.currency || null,
          totalBalance: item.total_balance ?? null,
          grantedBalance: item.granted_balance ?? null,
          toppedUpBalance: item.topped_up_balance ?? null,
        })) : [],
        note: "Saldo account, non quota temporale; uso token da metering llmProxy.",
      };
    }

    return { status: "not_supported", note: "Nessuna API ufficiale di quota temporale collegata; sono mostrati i consumi misurati da llmProxy." };
  } catch (error) {
    return {
      status: "unavailable",
      source: kind === "opencode-go" ? "opencode-go-usage-api" : kind === "openrouter" ? "openrouter-key-api" : "deepseek-balance-api",
      httpStatus: Number(error.status) || null,
      error: safeErrorMessage(error.message),
    };
  }
}

function datePeriods(bounds) {
  return Object.fromEntries(PERIODS.map((period) => [period, {
    startsAt: bounds[period].start.toISOString(),
    endsAt: bounds[period].end.toISOString(),
    resetAt: bounds[period].end.toISOString(),
    timezone: "UTC",
  }]));
}

async function getProviderUsageReport({ providers = [], records, meteringFilePath, fetchFn = fetch, now = new Date() } = {}) {
  const timestamp = now instanceof Date ? now : new Date(now);
  const bounds = periodBounds(timestamp);
  const formattedBounds = datePeriods(bounds);
  const localByAccount = new Map(providers.map((provider) => [String(provider.id), makeLocalAccumulator()]));
  const accountByMeteringId = new Map();
  const accountIdsByKind = new Map();
  for (const provider of providers) {
    const accountId = String(provider.id || "");
    if (!accountId) continue;
    accountByMeteringId.set(accountId, accountId);
    const kind = String(provider.provider || "").toLowerCase();
    if (!accountIdsByKind.has(kind)) accountIdsByKind.set(kind, []);
    accountIdsByKind.get(kind).push(accountId);
  }
  for (const [kind, ids] of accountIdsByKind) if (ids.length === 1) accountByMeteringId.set(kind, ids[0]);
  const oldestTimestamp = Math.min(...Object.values(bounds).map((range) => range.start.getTime()));
  await forEachMeteringRecord({ records, meteringFilePath, oldestTimestamp, now: timestamp }, (record, recordTimestamp) => {
    const accountId = accountByMeteringId.get(String(record.provider || ""));
    if (accountId) addLocalRecord(localByAccount.get(accountId), record, bounds, recordTimestamp);
  });

  const report = await Promise.all(providers.map(async (provider) => {
    const kind = String(provider.provider || "copilot").toLowerCase();
    const local = localByAccount.get(String(provider.id)) || makeLocalAccumulator();
    const upstream = await fetchUpstream(provider, fetchFn);
    const modelIds = new Set([String(provider.default_model || "")]);
    for (const model of local.byModel.keys()) modelIds.add(model);
    const models = [...modelIds].filter(Boolean).map((id) => {
      const periodMap = local.byModel.get(id) || Object.fromEntries(PERIODS.map((period) => [period, makeUsageCounter()]));
      const modelCatalog = upstream.models?.find((item) => item.id === id || item.id.split("/").pop() === id.split("/").pop());
      return {
        id,
        periods: Object.fromEntries(PERIODS.map((period) => [period, { ...formattedBounds[period], ...periodMap[period], source: "llmproxy-metering" }])),
        upstreamMonthlyUsageByPlan: modelCatalog?.monthlyUsageByPlan || null,
      };
    });
    return {
      id: String(provider.id),
      name: String(provider.name || provider.id),
      provider: kind,
      defaultModel: String(provider.default_model || "") || null,
      accountScope: kind === "opencode-go" ? "shared account allowance across models" : "provider account",
      periods: Object.fromEntries(PERIODS.map((period) => [period, { ...formattedBounds[period], ...local.periods[period], source: "llmproxy-metering" }])),
      models,
      upstream,
    };
  }));

  return {
    generatedAt: timestamp.toISOString(),
    timezone: "UTC",
    periods: formattedBounds,
    providerCount: report.length,
    providers: report,
  };
}

function formatProviderUsageReport(report) {
  const lines = ["Consumi e quote per account/provider (finestre UTC):"];
  if (!report.providers.length) return "Nessun provider configurato.";
  for (const provider of report.providers) {
    lines.push(`\n${provider.name} [${provider.id}] · ${provider.provider}`);
    for (const period of PERIODS) {
      const data = provider.periods[period];
      lines.push(`  ${period}: ${data.totalTokens} token (in ${data.inputTokens}, out ${data.outputTokens}, cache ${data.cacheReadTokens}), ${data.requests} req; reset locale ${data.resetAt}`);
    }
    for (const model of provider.models) {
      lines.push(`  Modello ${model.id}: oggi ${model.periods.daily.totalTokens}, settimana ${model.periods.weekly.totalTokens}, mese ${model.periods.monthly.totalTokens} token`);
      if (model.upstreamMonthlyUsageByPlan) {
        lines.push(`    OpenCode Go allowance mensile se si usa solo questo modello: ${JSON.stringify(model.upstreamMonthlyUsageByPlan)}`);
      }
    }
    if (provider.upstream.status === "available" && provider.provider === "opencode-go") {
      for (const [period, meter] of Object.entries(provider.upstream.periods || {})) {
        lines.push(`  OpenCode ${period}: ${meter ? `${meter.usedPercent}% usato, ${meter.remainingPercent}% residuo, reset ${meter.resetsAt} (${meter.status})` : "quota non restituita"}`);
      }
      lines.push(`  Nota: ${provider.upstream.note}`);
    } else if (provider.upstream.status === "available" && provider.provider === "openrouter") {
      for (const [period, quota] of Object.entries(provider.upstream.periods || {})) {
        const usage = quota.usedUsd == null ? "uso non restituito" : `${quota.usedUsd} USD usati`;
        const limit = quota.limitUsd == null ? "limite non restituito" : `limite ${quota.limitUsd} USD`;
        lines.push(`  OpenRouter ${period}: ${usage}; ${limit}${quota.remainingUsd == null ? "" : `; residuo ${quota.remainingUsd} USD`}${quota.resetsAt ? `; reset ${quota.resetsAt}` : ""}`);
      }
    } else if (provider.upstream.balance) {
      const balance = provider.upstream.balance.map((item) => `${item.currency}: ${item.totalBalance}`).join(", ") || "saldo non restituito";
      lines.push(`  Saldo upstream: ${balance}`);
    } else if (provider.upstream.status === "unavailable") {
      lines.push(`  Quota upstream non disponibile (${provider.upstream.httpStatus || "rete"}: ${provider.upstream.error})`);
    } else {
      lines.push("  Soglie upstream: non disponibili via API collegata; i token sopra sono quelli osservati da llmProxy.");
    }
  }
  return lines.join("\n");
}

module.exports = { getProviderUsageReport, formatProviderUsageReport, periodBounds };
