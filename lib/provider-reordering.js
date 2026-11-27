"use strict";

const fs = require("node:fs");
const path = require("node:path");

const VALID_CRITERIA = ["price", "power", "speed"];

const { fetchCodingScore, fetchModelPricing, pickCurrentPricingOption } = require("./cloudprice-client");

function parseReorderingCriteria(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return [];
  const tokens = raw.split("-").map((token) => token.trim()).filter(Boolean);
  const seen = new Set();
  const criteria = [];
  for (const token of tokens) {
    if (!VALID_CRITERIA.includes(token)) {
      throw new Error(`LLMPROXY_REORDERING: criterio non valido "${token}" (ammessi: ${VALID_CRITERIA.join(", ")})`);
    }
    if (seen.has(token)) {
      throw new Error(`LLMPROXY_REORDERING: criterio duplicato "${token}"`);
    }
    seen.add(token);
    criteria.push(token);
  }
  return criteria;
}

function resolveReorderingCriteria(envSource) {
  const source = envSource || process.env;
  return parseReorderingCriteria(source.LLMPROXY_REORDERING);
}

function resolveReorderingMinutes(override, envSource) {
  if (typeof override === "number" && override > 0) return override;
  const source = envSource || process.env;
  const criteria = parseReorderingCriteria(source.LLMPROXY_REORDERING);
  if (criteria.length === 0) return 0;
  const raw = String(source.LLMPROXY_REORDERING_MINUTES || "").trim();
  const num = Number(raw);
  if (Number.isFinite(num) && num > 0) return num;
  return 5;
}

function isFreeModelProvider(provider) {
  return provider?.free_model === true;
}

async function fetchPriceMetric(provider, fetchFn, cache) {
  if (isFreeModelProvider(provider)) return 0;
  const model = String(provider?.default_model || "").trim();
  if (!model || typeof fetchFn !== "function") return null;
  const data = await fetchModelPricing(model, fetchFn, cache);
  if (!data) return null;
  const option = pickCurrentPricingOption(data.options, provider);
  const cost = Number(option?.total_cost);
  return Number.isFinite(cost) ? cost : null;
}

async function fetchPowerMetric(provider, fetchFn, cache) {
  const model = String(provider?.default_model || "").trim();
  if (!model || typeof fetchFn !== "function") return null;
  const score = await fetchCodingScore(model, fetchFn, cache);
  return typeof score === "number" ? score : null;
}

async function fetchSpeedMetric(provider, probeFn, fetchFn, options = {}) {
  if (typeof probeFn !== "function") return null;
  const model = String(provider?.default_model || "").trim();
  const samples = Math.max(1, Math.floor(Number(options.samples) || 3));
  const nowFn = typeof options.nowFn === "function" ? options.nowFn : Date.now;
  const latencies = [];
  const failures = [];
  for (let index = 0; index < samples; index += 1) {
    const startedAt = nowFn();
    try {
      const result = await probeFn({ provider, model, fetchFn, sample: index + 1 });
      if (result?.ok === true) latencies.push(Math.max(0, nowFn() - startedAt));
      else failures.push(normalizeProbeFailure(result?.error));
    } catch {
      failures.push("network-error");
    }
  }
  if (failures.length > 0 && typeof options.onError === "function") {
    const providerLabel = String(provider?.id || provider?.provider || "unknown-provider");
    options.onError(new Error(`speed probe ${providerLabel}: ${failures.length}/${samples} samples failed (${failures[0]})`));
  }
  if (latencies.length === 0) return null;
  latencies.sort((a, b) => a - b);
  const middle = Math.floor(latencies.length / 2);
  return latencies.length % 2 === 1
    ? latencies[middle]
    : (latencies[middle - 1] + latencies[middle]) / 2;
}

function normalizeProbeFailure(error) {
  const value = String(error || "").trim().toLowerCase();
  const httpStatus = value.match(/^http\s+(\d{3})$/);
  if (httpStatus) return `http ${httpStatus[1]}`;
  if (/timeout|abort/.test(value)) return "timeout";
  if (/network|fetch|socket|connection/.test(value)) return "network-error";
  return "probe-error";
}

async function fetchBenchmarkMetric(provider, fetchFn) {
  const model = String(provider?.default_model || "").trim();
  if (!model || typeof fetchFn !== "function") return null;
  const score = await fetchCodingScore(model, fetchFn, new Map());
  return typeof score === "number" ? score : null;
}

async function computeProviderScores(providers, criteria, options = {}) {
  const {
    fetchFn = fetch,
    probeFn = null,
    priceCache = new Map(),
    powerCache = new Map(),
    speedSamples = 3,
    nowFn,
    onProbeError,
  } = options;
  const needsPrice = criteria.includes("price");
  const needsPower = criteria.includes("power");
  const needsSpeed = criteria.includes("speed");
  const scores = new Map();
  await Promise.all((Array.isArray(providers) ? providers : []).map(async (provider) => {
    const entry = {};
    if (needsPrice) entry.price = await fetchPriceMetric(provider, fetchFn, priceCache);
    if (needsPower) entry.power = await fetchPowerMetric(provider, fetchFn, powerCache);
    if (needsSpeed) entry.speed = await fetchSpeedMetric(provider, probeFn, fetchFn, { samples: speedSamples, nowFn, onError: onProbeError });
    scores.set(provider.id, entry);
  }));
  return scores;
}

const CRITERION_DIRECTIONS = { price: "asc", power: "desc", speed: "asc" };

function rankProvidersByCriteria(providers, criteria, scores) {
  const list = Array.isArray(providers) ? providers : [];
  if (list.length <= 1 || !Array.isArray(criteria) || criteria.length === 0) {
    return list.slice();
  }
  const indexed = list.map((provider, index) => ({ provider, index }));
  indexed.sort((a, b) => {
    for (const criterion of criteria) {
      const direction = CRITERION_DIRECTIONS[criterion];
      const rawA = scores.get(a.provider.id)?.[criterion];
      const rawB = scores.get(b.provider.id)?.[criterion];
      const validA = typeof rawA === "number" && Number.isFinite(rawA);
      const validB = typeof rawB === "number" && Number.isFinite(rawB);
      if (validA !== validB) return validA ? -1 : 1;
      if (!validA) continue;
      const difference = direction === "desc" ? rawB - rawA : rawA - rawB;
      if (difference !== 0) return difference;
    }
    return a.index - b.index;
  });
  return indexed.map((entry) => entry.provider);
}

const DEFAULT_REORDERING_FILE = "provider-reordering.json";

function readReorderingStore(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { criteria: [], order: [], scores: {}, lastUpdatedMs: 0 };
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return { criteria: [], order: [], scores: {}, lastUpdatedMs: 0 };
    return {
      criteria: Array.isArray(parsed.criteria) ? parsed.criteria : [],
      order: Array.isArray(parsed.order) ? parsed.order : [],
      scores: parsed.scores && typeof parsed.scores === "object" ? parsed.scores : {},
      lastUpdatedMs: Number(parsed.lastUpdatedMs) || 0,
    };
  } catch {
    return { criteria: [], order: [], scores: {}, lastUpdatedMs: 0 };
  }
}

function writeReorderingStore(filePath, store) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(store, null, 2));
}

function buildDefaultProbeFn(options = {}) {
  const proxyStore = options.proxyStore || null;
  const timeoutMs = Math.max(1, Number(options.timeoutMs) || 30000);
  return async ({ provider, model, fetchFn }) => {
    const pType = (provider.provider || "").toLowerCase();
    let proxyUrl = provider.proxy_url || "";
    if (!proxyUrl && provider.proxy_rotation && proxyStore) {
      const proxies = proxyStore.listProxies();
      if (proxies.length > 0) proxyUrl = proxies[0].url;
    }
    const signal = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined;

    if (pType !== "copilot") {
      try {
        const { probeApiKeyProviderModel } = require("./copilot-proxy");
        const result = await probeApiKeyProviderModel({
          provider,
          apiKey: provider.access_token,
          model,
          maxTokens: 1,
          acceptBillingErrors: false,
          fetchFn,
          proxyUrl,
          signal,
        });
        if (result?.ok === true) return { ok: true };
        if (result?.status) return { ok: false, error: `http ${result.status}` };
        return { ok: false, error: signal?.aborted ? "timeout" : "network-error" };
      } catch {
        return { ok: false, error: signal?.aborted ? "timeout" : "network-error" };
      }
    }

    const proxyFetch = (() => {
      if (!proxyUrl) return fetchFn;
      try {
        const { ProxyAgent, fetch: undiciFetch } = require("undici");
        const agent = new ProxyAgent(proxyUrl);
        return (url, requestOptions = {}) => undiciFetch(url, { ...requestOptions, dispatcher: agent });
      } catch {
        return fetchFn;
      }
    })();
    try {
      const { buildCopilotHeaders } = require("./copilot-proxy");
      const res = await proxyFetch("https://api.githubcopilot.com/chat/completions", {
        method: "POST",
        headers: buildCopilotHeaders(provider.access_token || ""),
        body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "hi" }] }),
        signal,
      });
      if (res.ok) return { ok: true };
      return { ok: false, error: `http ${res.status}` };
    } catch {
      return { ok: false, error: signal?.aborted ? "timeout" : "network-error" };
    }
  };
}

function createProviderReordering({ tokenStore, filePath, fetchFn = fetch, probeFn = null, onError = null, onWarning = null } = {}) {
  if (!tokenStore) throw new Error("provider-reordering tokenStore required");
  if (!filePath) throw new Error("provider-reordering filePath required");
  let intervalHandle = null;
  let generation = 0;
  let activeCycle = false;
  let pendingCycle = null;

  function reportError(error) {
    if (typeof onError !== "function") return;
    try {
      onError(error instanceof Error ? error : new Error(String(error || "provider reordering failed")));
    } catch {
      // Error reporting must not stop the scheduler.
    }
  }

  function reportWarning(error) {
    if (typeof onWarning !== "function") return;
    try {
      onWarning(error instanceof Error ? error : new Error(String(error || "provider reordering warning")));
    } catch {
      // Warnings must not stop scoring or the scheduler.
    }
  }

  function getStore() {
    return readReorderingStore(filePath);
  }

  function getLastResult() {
    return getStore();
  }

  async function runCycle(envSource, options = {}) {
    const criteria = resolveReorderingCriteria(envSource);
    if (criteria.length === 0) return null;
    const providers = (typeof tokenStore.listProviders === "function" ? tokenStore.listProviders() : [])
      .filter((provider) => provider && provider.access_token);
    if (providers.length === 0) return null;

    const scores = await computeProviderScores(providers, criteria, { fetchFn, probeFn, onProbeError: reportWarning });
    const ranked = rankProvidersByCriteria(providers, criteria, scores);
    const order = ranked.map((provider) => provider.id);
    if (typeof options.isCurrent === "function" && !options.isCurrent()) return null;
    tokenStore.setProviderOrder(order);

    const store = {
      criteria,
      order,
      scores: Object.fromEntries(providers.map((provider) => [provider.id, scores.get(provider.id) || {}])),
      lastUpdatedMs: Date.now(),
    };
    writeReorderingStore(filePath, store);
    return store;
  }

  function runScheduledCycle(envSource, cycleGeneration) {
    if (activeCycle) {
      pendingCycle = { envSource, generation: cycleGeneration };
      return;
    }
    activeCycle = true;
    Promise.resolve()
      .then(() => runCycle(envSource, { isCurrent: () => generation === cycleGeneration }))
      .catch(reportError)
      .finally(() => {
        activeCycle = false;
        const next = pendingCycle;
        pendingCycle = null;
        if (next && next.generation === generation) runScheduledCycle(next.envSource, next.generation);
      });
  }

  function configure(envSource) {
    const source = envSource || process.env;
    const criteria = resolveReorderingCriteria(source);
    const minutes = resolveReorderingMinutes(null, source);
    stop();
    if (criteria.length === 0 || !minutes) return false;

    const configuredEnv = {
      ...source,
      LLMPROXY_REORDERING: criteria.join("-"),
      LLMPROXY_REORDERING_MINUTES: String(minutes),
    };
    const configuredGeneration = generation;
    const tick = () => runScheduledCycle(configuredEnv, configuredGeneration);
    tick();
    intervalHandle = setInterval(tick, minutes * 60 * 1000);
    if (intervalHandle && typeof intervalHandle.unref === "function") intervalHandle.unref();
    return true;
  }

  function start(_unusedProvidersHint, envSource) {
    return configure(envSource);
  }

  function stop() {
    generation += 1;
    pendingCycle = null;
    if (intervalHandle) {
      clearInterval(intervalHandle);
      intervalHandle = null;
    }
  }

  function isRunning() {
    return Boolean(intervalHandle);
  }

  return { filePath, getStore, getLastResult, runCycle, start, configure, stop, isRunning };
}

module.exports = {
  VALID_CRITERIA,
  parseReorderingCriteria,
  resolveReorderingCriteria,
  resolveReorderingMinutes,
  isFreeModelProvider,
  computeProviderScores,
  rankProvidersByCriteria,
  createProviderReordering,
  buildDefaultProbeFn,
  fetchSpeedMetric,
  fetchBenchmarkMetric,
  readReorderingStore,
  writeReorderingStore,
  DEFAULT_REORDERING_FILE,
};
