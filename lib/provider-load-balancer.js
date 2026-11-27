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
const MAX_COOLDOWN_MS = 300_000;
// Quota / credit exhausted accounts stay sidelined for a long time: retrying them every few
// seconds only burns a request per call. A cooldown of at least QUOTA_MIN_COOLDOWN_MS is
// persisted (see createFileHealthStore) so a restart does not forget it.
const QUOTA_MIN_COOLDOWN_MS = 15 * 60_000;
const QUOTA_MAX_COOLDOWN_MS = 6 * 60 * 60_000;
const PERSIST_MIN_COOLDOWN_MS = 10 * 60_000;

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

function createProviderLoadBalancer(options = {}) {
  const now = typeof options.now === "function" ? options.now : Date.now;
  const config = {
    maxConcurrent: toNonNegativeInt(options.maxConcurrent, DEFAULT_MAX_CONCURRENT),
    queueMs: toNonNegativeInt(options.queueMs, DEFAULT_QUEUE_MS),
  };
  const state = new Map();
  const waiters = new Set();
  const onProviderExhausted = typeof options.onProviderExhausted === "function" ? options.onProviderExhausted : null;
  const persistence = options.persistence && typeof options.persistence.save === "function" ? options.persistence : null;
  const persisted = new Set();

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
      };
      state.set(key, current);
    }
    return current;
  }

  function persistState() {
    if (!persistence) return;
    const out = {};
    for (const id of persisted) {
      const current = state.get(id);
      if (current && current.cooldownUntil > now()) {
        out[id] = {
          cooldownUntil: current.cooldownUntil,
          kind: current.lastKind,
          consecutiveFailures: current.consecutiveFailures,
          lastStatus: current.lastStatus,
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
      const until = Number(item?.cooldownUntil);
      if (!Number.isFinite(until) || until <= now()) continue;
      const current = entry(id);
      current.cooldownUntil = until;
      current.lastKind = item.kind || "quota";
      current.consecutiveFailures = Math.max(1, Number(item.consecutiveFailures) || 1);
      current.lastStatus = Number(item.lastStatus) || null;
      persisted.add(id);
    }
  }

  function capFor(provider) {
    const own = provider && provider.max_concurrent;
    if (own !== undefined && own !== null && String(own).trim() !== "") {
      return toNonNegativeInt(own, config.maxConcurrent);
    }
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

  function orderProviders(providers) {
    const list = Array.isArray(providers) ? providers : [];
    const available = [];
    const saturated = [];
    const cooling = [];
    list.forEach((provider, index) => {
      const current = entry(provider?.id);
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
    return [...available, ...saturated.map((x) => x.provider), ...cooling.map((x) => x.provider)];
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
    let cooldownMs;
    switch (classification.kind) {
      case "rate_limit": {
        const hinted = Number(details.retryAfterMs);
        cooldownMs = Number.isFinite(hinted) && hinted > 0
          ? Math.min(MAX_COOLDOWN_MS, hinted)
          : backoff(5000, current.consecutiveFailures, 60_000);
        break;
      }
      case "quota": {
        const hint = parseResetHintMs(details.error);
        cooldownMs = hint
          ? Math.min(QUOTA_MAX_COOLDOWN_MS, Math.max(QUOTA_MIN_COOLDOWN_MS, hint))
          : backoff(QUOTA_MIN_COOLDOWN_MS, current.consecutiveFailures, QUOTA_MAX_COOLDOWN_MS);
        break;
      }
      case "billing":
        cooldownMs = 300_000;
        break;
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
    if (cooldownMs >= PERSIST_MIN_COOLDOWN_MS) persisted.add(current.id);
    if (persisted.has(current.id)) persistState();
    notifyWaiters();
    if (onProviderExhausted && (classification.kind === "quota" || classification.kind === "billing")) {
      try {
        const outcome = onProviderExhausted({
          providerId: current.id,
          kind: classification.kind,
          cooldownMs,
          status,
          error: current.lastError,
        });
        if (outcome && typeof outcome.catch === "function") outcome.catch(() => {});
      } catch {
        // le notifiche non devono mai rompere il routing
      }
    }
    return { kind: classification.kind, cooldownMs };
  }

  function reportSuccess(providerId) {
    const current = entry(providerId);
    current.successes += 1;
    current.consecutiveFailures = 0;
    current.cooldownUntil = 0;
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
  async function reserve(providers, timeoutMs) {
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
    const ordered = orderProviders(list);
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
      cooldownRemainingMs: Math.max(0, current.cooldownUntil - t),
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

createProviderLoadBalancer.fromEnv = function fromEnv(env = process.env, extra = {}) {
  return createProviderLoadBalancer({
    ...extra,
    maxConcurrent: toNonNegativeInt(env.LLMPROXY_PROVIDER_MAX_CONCURRENT, DEFAULT_MAX_CONCURRENT),
    queueMs: toNonNegativeInt(env.LLMPROXY_PROVIDER_QUEUE_MS, DEFAULT_QUEUE_MS),
  });
};

module.exports = {
  createProviderLoadBalancer,
  parseRetryAfter,
  parseResetHintMs,
  classifyUpstreamFailure,
  createFileHealthStore,
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_QUEUE_MS,
};
