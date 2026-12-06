"use strict";

/**
 * Provider load balancer (in-process).
 *
 * Problem it solves: every request used to start from the first provider in
 * the configured order, so a burst of parallel inferences hit the same
 * provider, collected 429s, and then every request walked the same fallback
 * chain. This module keeps per-provider runtime state so that:
 *
 *  - providers with spare capacity are tried first (configured order preserved
 *    when there is no load);
 *  - providers at their concurrency limit are tried after those with capacity,
 *    least loaded first (never rejected: the upstream stays the judge);
 *  - providers that just failed with 429/402/401/403/5xx/network errors sit in
 *    a cooldown (honouring Retry-After) and are tried last.
 */

const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_QUEUE_MS = 5000;
// Gli account gratuiti reggono meno richieste parallele: un overload li fa fallire.
const DEFAULT_FREE_MAX_CONCURRENT = 2;
const MAX_SESSION_AFFINITY = 5000;
const SESSION_AFFINITY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_COOLDOWN_MS = 300_000;
// Exhausted accounts (quota/credits finished: 402, or 429 without a Retry-After) have no timer:
// they sit at the bottom of the call order until every account is exhausted, then they are
// retried oldest failure first. The only expiry is a reset time stated by the provider itself
// ("resets in 2d 8h"). The state is persisted (see createFileHealthStore) across restarts.

function parseRetryAfter(value, now = Date.now()) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text) * 1000);
  if (!/[a-z]/i.test(text)) return null;
  const date = Date.parse(text);
  if (Number.isFinite(date)) return Math.max(0, date - now);
  return null;
}

function isNetworkErrorText(text) {
  return /socket|econnreset|econnrefused|etimedout|und_err|network|fetch failed|timeout|temporar|enotfound|eai_again/i.test(String(text || ""));
}

function isQuotaExhaustedText(text) {
  return /usage limit reached|go ?usage ?limit|insufficient (balance|credits?|funds)|exceeded your (current )?quota|quota (exceeded|exhausted)|out of credits?|credits? (exhausted|depleted)/i.test(String(text || ""));
}

/** "resets in 13d 19h" / "resets in 1h 30m" -> milliseconds, or null when no hint is present. */
function parseResetHintMs(text) {
  const match = /resets?\s+in\s+((?:\d+\s*[dhm]\b\s*)+)/i.exec(String(text || ""));
  if (!match) return null;
  const unit = { d: 86_400_000, h: 3_600_000, m: 60_000 };
  let total = 0;
  for (const part of match[1].matchAll(/(\d+)\s*([dhm])\b/gi)) total += Number(part[1]) * unit[part[2].toLowerCase()];
  return total > 0 ? total : null;
}

/** Returns { kind } for statuses that justify temporarily sidelining a provider, else null. */
function classifyUpstreamFailure(status, errorText = "") {
  const code = Number(status) || 0;
  if ((code === 429 || code === 402 || code === 403) && isQuotaExhaustedText(errorText)) return { kind: "quota" };
  if (code === 429) return { kind: "rate_limit" };
  if (code === 402) return { kind: "billing" };
  if (code === 401 || code === 403) return { kind: "auth" };
  if (code === 500 || code === 502 || code === 503 || code === 504 || code === 529) return { kind: "server" };
  if (code === 0 && isNetworkErrorText(errorText)) return { kind: "network" };
  // Qualsiasi altro fallimento (4xx, errore sconosciuto): il provider scende in fondo per un breve backoff.
  if (code >= 400 || code === 0) return { kind: "error" };
  return null;
}

function toNonNegativeInt(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
}

/** Fornitore di un account: gli account dello stesso fornitore sono intercambiabili. */
function providerSortKind(provider) {
  return String(provider?.provider || provider?.kind || provider?.id || "");
}

/** Account che servono lo stesso modello (o, senza modello, lo stesso fornitore): si bilanciano tra loro. */
function balanceKey(provider) {
  const model = String(provider?.default_model || "").trim().toLowerCase();
  return model ? `model:${model}` : `kind:${providerSortKind(provider)}`;
}

function createProviderLoadBalancer(options = {}) {
  const now = typeof options.now === "function" ? options.now : Date.now;
  const config = {
    maxConcurrent: toNonNegativeInt(options.maxConcurrent, DEFAULT_MAX_CONCURRENT),
    queueMs: toNonNegativeInt(options.queueMs, DEFAULT_QUEUE_MS),
    freeMaxConcurrent: toNonNegativeInt(options.freeMaxConcurrent, DEFAULT_FREE_MAX_CONCURRENT),
  };
  const state = new Map();
  const waiters = new Set();
  // Sessione di prompt cache -> account che l'ha servita (LRU con persistenza e TTL).
  const sessionAffinity = new Map();
  const sessionPersistence = options.sessionPersistence && typeof options.sessionPersistence.save === "function"
    ? options.sessionPersistence
    : null;
  const onProviderExhausted = typeof options.onProviderExhausted === "function" ? options.onProviderExhausted : null;
  const persistence = options.persistence && typeof options.persistence.save === "function" ? options.persistence : null;
  const persisted = new Set();

  if (sessionPersistence && typeof sessionPersistence.load === "function") {
    let savedSessions = {};
    try { savedSessions = sessionPersistence.load() || {}; } catch { savedSessions = {}; }
    const nowMs = now();
    for (const [key, value] of Object.entries(savedSessions)) {
      const providerId = String(value?.providerId || "");
      const updatedAt = Number(value?.updatedAt) || 0;
      if (!key || !providerId || nowMs - updatedAt > SESSION_AFFINITY_TTL_MS) continue;
      sessionAffinity.set(key, { providerId, updatedAt });
    }
    while (sessionAffinity.size > MAX_SESSION_AFFINITY) sessionAffinity.delete(sessionAffinity.keys().next().value);
  }

  function persistSessionAffinity() {
    if (!sessionPersistence) return;
    const out = {};
    for (const [key, value] of sessionAffinity) out[key] = value;
    try { sessionPersistence.save(out); } catch { /* best effort */ }
  }

  function entry(id) {
    const key = String(id || "");
    let current = state.get(key);
    if (!current) {
      current = {
        id: key,
        inFlight: 0,
        cooldownUntil: 0,
        consecutiveFailures: 0,
        failures: 0,
        successes: 0,
        lastStatus: null,
        lastKind: null,
        lastError: null,
        lastFailureAt: null,
        exhausted: false,
      };
      state.set(key, current);
    }
    return current;
  }

  function isExhausted(current) {
    return current.exhausted === true && current.cooldownUntil > now();
  }

  function persistState() {
    if (!persistence) return;
    const out = {};
    for (const id of persisted) {
      const current = state.get(id);
      if (current && isExhausted(current)) {
        out[id] = {
          exhausted: true,
          cooldownUntil: Number.isFinite(current.cooldownUntil) ? current.cooldownUntil : null,
          kind: current.lastKind,
          consecutiveFailures: current.consecutiveFailures,
          lastStatus: current.lastStatus,
          lastError: current.lastError,
          lastFailureAt: current.lastFailureAt,
        };
      } else {
        persisted.delete(id);
      }
    }
    try { persistence.save(out); } catch { /* health persistence is best-effort */ }
  }

  if (persistence && typeof persistence.load === "function") {
    let saved = {};
    try { saved = persistence.load() || {}; } catch { saved = {}; }
    for (const [id, item] of Object.entries(saved)) {
      // Older files stored quota/billing as a timed cooldown: they are exhausted accounts all the same.
      const legacyExhausted = item?.kind === "quota" || item?.kind === "billing";
      if (!item || (item.exhausted !== true && !legacyExhausted)) continue;
      const until = item.exhausted === true && item.cooldownUntil != null && Number.isFinite(Number(item.cooldownUntil))
        ? Number(item.cooldownUntil)
        : Number.POSITIVE_INFINITY;
      if (until <= now()) continue;
      const current = entry(id);
      current.exhausted = true;
      current.cooldownUntil = until;
      current.lastKind = item.kind || "quota";
      current.consecutiveFailures = Math.max(1, Number(item.consecutiveFailures) || 1);
      current.lastStatus = Number(item.lastStatus) || null;
      current.lastError = item.lastError || null;
      current.lastFailureAt = Number(item.lastFailureAt) || null;
      persisted.add(id);
    }
  }

  function capFor(provider) {
    const own = provider && provider.max_concurrent;
    if (own !== undefined && own !== null && String(own).trim() !== "") {
      return toNonNegativeInt(own, config.maxConcurrent);
    }
    if (provider && provider.free_model === true) return config.freeMaxConcurrent;
    return config.maxConcurrent;
  }

  function isCooling(current) {
    return current.cooldownUntil > now();
  }

  function isSaturated(provider) {
    const cap = capFor(provider);
    return cap > 0 && entry(provider?.id).inFlight >= cap;
  }

  function isUsable(provider) {
    return !isCooling(entry(provider?.id)) && !isSaturated(provider);
  }

  function notifyWaiters() {
    for (const wake of Array.from(waiters)) wake();
  }

  function rememberSession(sessionKey, providerId) {
    const key = String(sessionKey || "");
    const id = String(providerId || "");
    if (!key || !id) return;
    sessionAffinity.delete(key);
    sessionAffinity.set(key, { providerId: id, updatedAt: now() });
    if (sessionAffinity.size > MAX_SESSION_AFFINITY) sessionAffinity.delete(sessionAffinity.keys().next().value);
    persistSessionAffinity();
  }

  function preferredProviderId(sessionKey) {
    if (!sessionKey) return undefined;
    const key = String(sessionKey);
    const value = sessionAffinity.get(key);
    if (!value) return undefined;
    if (now() - value.updatedAt > SESSION_AFFINITY_TTL_MS) {
      sessionAffinity.delete(key);
      persistSessionAffinity();
      return undefined;
    }
    sessionAffinity.delete(key);
    sessionAffinity.set(key, value);
    return value.providerId;
  }

  function orderProviders(providers, affinityKey) {
    const list = Array.isArray(providers) ? providers : [];
    const available = [];
    const saturated = [];
    const cooling = [];
    const exhausted = [];
    list.forEach((provider, index) => {
      const current = entry(provider?.id);
      if (isExhausted(current)) {
        exhausted.push({ provider, index, failedAt: current.lastFailureAt || 0 });
        return;
      }
      if (isCooling(current)) {
        cooling.push({ provider, index, until: current.cooldownUntil });
        return;
      }
      const cap = capFor(provider);
      if (cap > 0 && current.inFlight >= cap) {
        saturated.push({ provider, index, load: current.inFlight });
        return;
      }
      available.push(provider);
    });
    saturated.sort((a, b) => a.load - b.load || a.index - b.index);
    cooling.sort((a, b) => a.until - b.until || a.index - b.index);
    // Exhausted accounts go last; once every account is exhausted the oldest failure is retried first.
    exhausted.sort((a, b) => a.failedAt - b.failedAt || a.index - b.index);
    // Prompt cache: la stessa sessione torna sull'account che l'ha servita, ma solo tra account
    // dello stesso fornitore (ed e' la sola cosa che puo' cambiare l'ordine configurato) e solo se
    // quell'account e' finito nella partizione "available". Cooldown, saturazione ed esaurimento
    // restano prioritari, quindi il failover non peggiora mai.
    // Meno carico prima: tra gli account che servono lo stesso modello, quello con meno richieste in
    // corso passa davanti (a parita' vale l'ordine configurato). Gli account restano negli stessi
    // "slot": l'interleaving con altri modelli non cambia, e un account unico non viene mai spostato.
    const byModel = new Map();
    available.forEach((provider, slot) => {
      const key = balanceKey(provider);
      if (!byModel.has(key)) byModel.set(key, []);
      byModel.get(key).push({ provider, slot });
    });
    for (const members of byModel.values()) {
      if (members.length < 2) continue;
      const slots = members.map((m) => m.slot);
      const sorted = members
        .map((m, order) => ({ ...m, order, load: entry(m.provider?.id).inFlight }))
        .sort((x, y) => x.load - y.load || x.order - y.order);
      sorted.forEach((m, i) => { available[slots[i]] = m.provider; });
    }
    // Prompt cache: preferisci l'account preciso che ha servito la sessione, anche tra provider
    // diversi. Una scelta non disponibile (cooldown, esaurimento o saturazione) resta esclusa.
    const preferredId = preferredProviderId(affinityKey);
    const preferredIndex = preferredId ? available.findIndex((provider) => String(provider?.id || "") === preferredId) : -1;
    if (preferredIndex > 0) {
      available.unshift(available.splice(preferredIndex, 1)[0]);
    }
    return [...available, ...saturated.map((x) => x.provider), ...cooling.map((x) => x.provider), ...exhausted.map((x) => x.provider)];
  }

  function acquire(providerId) {
    const current = entry(providerId);
    current.inFlight += 1;
    let released = false;
    return {
      providerId: current.id,
      release() {
        if (released) return;
        released = true;
        current.inFlight = Math.max(0, current.inFlight - 1);
        notifyWaiters();
      },
    };
  }

  function backoff(base, consecutive, cap) {
    return Math.min(cap, base * 2 ** Math.max(0, consecutive - 1));
  }

  function reportFailure(providerId, details = {}) {
    const current = entry(providerId);
    const status = Number(details.status) || 0;
    current.failures += 1;
    current.lastStatus = status || null;
    current.lastError = details.error ? String(details.error).slice(0, 200) : null;
    current.lastFailureAt = now();
    const classification = classifyUpstreamFailure(status, details.error);
    if (!classification) return null;

    current.consecutiveFailures += 1;
    const retryAfterGiven = Number.isFinite(Number(details.retryAfterMs)) && Number(details.retryAfterMs) > 0;
    const exhaustion = classification.kind === "quota"
      || classification.kind === "billing"
      || (classification.kind === "rate_limit" && !retryAfterGiven);
    if (exhaustion) {
      const wasExhausted = isExhausted(current);
      const hint = parseResetHintMs(details.error);
      current.exhausted = true;
      current.cooldownUntil = hint ? now() + hint : Number.POSITIVE_INFINITY;
      current.lastKind = classification.kind;
      persisted.add(current.id);
      persistState();
      notifyWaiters();
      if (onProviderExhausted && !wasExhausted) {
        try {
          const outcome = onProviderExhausted({
            providerId: current.id,
            kind: classification.kind,
            cooldownMs: hint || null,
            status,
            error: current.lastError,
          });
          if (outcome && typeof outcome.catch === "function") outcome.catch(() => {});
        } catch {
          // le notifiche non devono mai rompere il routing
        }
      }
      return { kind: classification.kind, cooldownMs: hint || null, exhausted: true };
    }
    current.exhausted = false;
    let cooldownMs;
    switch (classification.kind) {
      case "rate_limit": {
        const hinted = Number(details.retryAfterMs);
        cooldownMs = Number.isFinite(hinted) && hinted > 0
          ? Math.min(MAX_COOLDOWN_MS, hinted)
          : backoff(5000, current.consecutiveFailures, 60_000);
        break;
      }
      case "auth":
        cooldownMs = 60_000;
        break;
      case "server":
        cooldownMs = backoff(3000, current.consecutiveFailures, 30_000);
        break;
      case "error":
        cooldownMs = backoff(3000, current.consecutiveFailures, 60_000);
        break;
      default:
        cooldownMs = backoff(2000, current.consecutiveFailures, 30_000);
    }
    current.cooldownUntil = Math.max(current.cooldownUntil, now() + cooldownMs);
    current.lastKind = classification.kind;
    notifyWaiters();
    return { kind: classification.kind, cooldownMs };
  }

  function reportSuccess(providerId) {
    const current = entry(providerId);
    current.successes += 1;
    current.consecutiveFailures = 0;
    current.cooldownUntil = 0;
    current.exhausted = false;
    if (persisted.delete(current.id)) persistState();
    notifyWaiters();
  }

  /** Lifts the cooldown of one provider (or of all when no id is given). Returns how many were cooling. */
  function clearCooldown(providerId) {
    let cleared = 0;
    const targets = providerId === undefined || providerId === null || providerId === ""
      ? Array.from(state.values())
      : [entry(providerId)];
    for (const current of targets) {
      if (current.cooldownUntil > now()) cleared += 1;
      current.cooldownUntil = 0;
      current.exhausted = false;
      current.consecutiveFailures = 0;
      persisted.delete(current.id);
    }
    persistState();
    notifyWaiters();
    return cleared;
  }

  /**
   * Resolves true as soon as at least one of the providers is out of cooldown,
   * false if none recovers within queueMs. Never rejects.
   */
  function waitForAvailable(providers, timeoutMs) {
    const list = Array.isArray(providers) ? providers : [];
    const budget = timeoutMs === undefined ? config.queueMs : toNonNegativeInt(timeoutMs, config.queueMs);
    const anyUsable = () => list.some(isUsable);
    if (list.length === 0 || anyUsable()) return Promise.resolve(true);
    if (budget <= 0) return Promise.resolve(false);
    // Waiting only makes sense if a slot can free up (some provider is merely
    // busy) or if somebody recovers from cooldown inside the queue budget.
    const mayFreeUp = list.some((provider) => !isCooling(entry(provider?.id)));
    if (!mayFreeUp) {
      const soonestRecovery = Math.min(...list.map((provider) => entry(provider?.id).cooldownUntil)) - now();
      if (soonestRecovery > budget) return Promise.resolve(false);
    }

    return new Promise((resolve) => {
      let timer = null;
      let poll = null;
      const finish = (value) => {
        if (timer) clearTimeout(timer);
        if (poll) clearTimeout(poll);
        waiters.delete(check);
        resolve(value);
      };
      const check = () => { if (anyUsable()) finish(true); };
      const schedulePoll = () => {
        const cooling = list.map((provider) => entry(provider?.id).cooldownUntil).filter((until) => until > now());
        const soonest = cooling.length > 0 ? Math.min(...cooling) : now() + 250;
        const wait = Math.max(5, Math.min(250, soonest - now()));
        poll = setTimeout(() => {
          if (anyUsable()) finish(true);
          else schedulePoll();
        }, wait);
      };
      waiters.add(check);
      timer = setTimeout(() => finish(anyUsable()), budget);
      schedulePoll();
    });
  }

  /**
   * Atomically picks the provider order for a request and leases its first
   * candidate. When nothing is usable (everyone busy or cooling) it queues for
   * at most queueMs; after that it proceeds anyway on the best-ordered provider
   * so the upstream, not the proxy, has the final word.
   */
  async function reserve(providers, timeoutMs, affinityKey) {
    const list = Array.isArray(providers) ? providers : [];
    const budget = timeoutMs === undefined ? config.queueMs : toNonNegativeInt(timeoutMs, config.queueMs);
    const startedAt = Date.now();
    for (;;) {
      const remaining = budget - (Date.now() - startedAt);
      if (list.length === 0 || list.some(isUsable) || remaining <= 0) break;
      const woke = await waitForAvailable(list, remaining);
      if (!woke) break;
    }
    // No await from here to the lease: ordering and acquisition are atomic.
    const ordered = orderProviders(list, affinityKey);
    const first = ordered[0];
    return { providers: ordered, lease: first ? acquire(first.id) : null };
  }

  function isProviderCooling(providerId) {
    return isCooling(entry(providerId));
  }

  function snapshot() {
    const t = now();
    return Array.from(state.values()).map((current) => ({
      id: current.id,
      inFlight: current.inFlight,
      maxConcurrent: config.maxConcurrent,
      cooling: current.cooldownUntil > t,
      exhausted: isExhausted(current),
      cooldownRemainingMs: Number.isFinite(current.cooldownUntil) ? Math.max(0, current.cooldownUntil - t) : null,
      consecutiveFailures: current.consecutiveFailures,
      failures: current.failures,
      successes: current.successes,
      lastStatus: current.lastStatus,
      lastKind: current.lastKind,
      lastError: current.lastError,
      lastFailureAt: current.lastFailureAt,
    }));
  }

  function configure(next = {}) {
    if (next.maxConcurrent !== undefined) config.maxConcurrent = toNonNegativeInt(next.maxConcurrent, config.maxConcurrent);
    if (next.freeMaxConcurrent !== undefined) config.freeMaxConcurrent = toNonNegativeInt(next.freeMaxConcurrent, config.freeMaxConcurrent);
    if (next.queueMs !== undefined) config.queueMs = toNonNegativeInt(next.queueMs, config.queueMs);
    notifyWaiters();
  }

  function getConfig() {
    return { ...config };
  }

  return {
    orderProviders,
    acquire,
    reportFailure,
    reportSuccess,
    rememberSession,
    clearCooldown,
    waitForAvailable,
    reserve,
    isCooling: isProviderCooling,
    snapshot,
    configure,
    getConfig,
  };
}

/** Small JSON file that keeps long cooldowns across restarts. Never throws. */
function createFileHealthStore(filePath) {
  const fs = require("node:fs");
  const path = require("node:path");
  return {
    load() {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return {};
      }
    },
    save(data) {
      try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const tmp = `${filePath}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o644 });
        fs.renameSync(tmp, filePath);
      } catch {
        /* best effort */
      }
    },
  };
}

/** Small JSON store for session-to-provider affinity; callers provide hashed session IDs. */
function createFileSessionAffinityStore(filePath) {
  const fs = require("node:fs");
  const path = require("node:path");
  return {
    load() {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return {};
      }
    },
    save(data) {
      try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const tmp = `${filePath}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
        fs.renameSync(tmp, filePath);
      } catch {
        /* best effort */
      }
    },
  };
}

createProviderLoadBalancer.fromEnv = function fromEnv(env = process.env, extra = {}) {
  return createProviderLoadBalancer({
    ...extra,
    maxConcurrent: toNonNegativeInt(env.LLMPROXY_PROVIDER_MAX_CONCURRENT, DEFAULT_MAX_CONCURRENT),
    queueMs: toNonNegativeInt(env.LLMPROXY_PROVIDER_QUEUE_MS, DEFAULT_QUEUE_MS),
    freeMaxConcurrent: toNonNegativeInt(env.LLMPROXY_PROVIDER_FREE_MAX_CONCURRENT, DEFAULT_FREE_MAX_CONCURRENT),
  });
};

module.exports = {
  createProviderLoadBalancer,
  parseRetryAfter,
  parseResetHintMs,
  classifyUpstreamFailure,
  createFileHealthStore,
  createFileSessionAffinityStore,
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_QUEUE_MS,
  DEFAULT_FREE_MAX_CONCURRENT,
};
