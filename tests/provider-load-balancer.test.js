"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createProviderLoadBalancer,
  parseRetryAfter,
  classifyUpstreamFailure,
} = require("../lib/provider-load-balancer");

function makeClock(start = 1_000_000) {
  const clock = { t: start, now: () => clock.t, advance(ms) { clock.t += ms; } };
  return clock;
}

const P = (id, extra = {}) => ({ id, provider: id, access_token: "x", ...extra });
const ids = (list) => list.map((p) => p.id);

test("parseRetryAfter reads seconds and HTTP dates, ignores garbage", () => {
  const now = Date.UTC(2026, 10, 24, 12, 0, 0);
  assert.equal(parseRetryAfter("7", now), 7000);
  assert.equal(parseRetryAfter("0", now), 0);
  assert.equal(parseRetryAfter(new Date(now + 30_000).toUTCString(), now), 30_000);
  assert.equal(parseRetryAfter("", now), null);
  assert.equal(parseRetryAfter(undefined, now), null);
  assert.equal(parseRetryAfter("soon", now), null);
  assert.equal(parseRetryAfter("-5", now), null);
});

test("classifyUpstreamFailure maps statuses to kinds", () => {
  assert.equal(classifyUpstreamFailure(429).kind, "rate_limit");
  assert.equal(classifyUpstreamFailure(402).kind, "billing");
  assert.equal(classifyUpstreamFailure(401).kind, "auth");
  assert.equal(classifyUpstreamFailure(403).kind, "auth");
  assert.equal(classifyUpstreamFailure(503).kind, "server");
  assert.equal(classifyUpstreamFailure(529).kind, "server");
  assert.equal(classifyUpstreamFailure(0, "fetch failed").kind, "network");
  assert.equal(classifyUpstreamFailure(400).kind, "error");
  assert.equal(classifyUpstreamFailure(404).kind, "error");
  assert.equal(classifyUpstreamFailure(422).kind, "error");
  assert.equal(classifyUpstreamFailure(0, "something odd").kind, "error");
  assert.equal(classifyUpstreamFailure(200), null);
});

test("with no load the configured provider order is preserved", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now });
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b"), P("c")])), ["a", "b", "c"]);
});

test("orderProviders never mutates its input", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now, maxConcurrent: 1 });
  const input = [P("a"), P("b")];
  lb.acquire("a");
  const out = lb.orderProviders(input);
  assert.deepEqual(ids(input), ["a", "b"]);
  assert.notEqual(out, input);
});

test("a saturated provider is pushed behind providers that still have capacity", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now, maxConcurrent: 2 });
  lb.acquire("a");
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b"), P("c")])), ["a", "b", "c"]);
  lb.acquire("a");
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b"), P("c")])), ["b", "c", "a"]);
});

test("saturated providers are ordered by least in-flight", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now, maxConcurrent: 1 });
  lb.acquire("a"); lb.acquire("a"); lb.acquire("a");
  lb.acquire("b");
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b")])), ["b", "a"]);
});

test("per-provider max_concurrent overrides the default", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now, maxConcurrent: 10 });
  lb.acquire("a");
  const order = lb.orderProviders([P("a", { max_concurrent: 1 }), P("b")]);
  assert.deepEqual(ids(order), ["b", "a"]);
});

test("maxConcurrent 0 disables the concurrency cap", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now, maxConcurrent: 0 });
  for (let i = 0; i < 50; i += 1) lb.acquire("a");
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b")])), ["a", "b"]);
});

test("release frees the slot and is idempotent", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now, maxConcurrent: 1 });
  const lease = lb.acquire("a");
  assert.equal(lb.snapshot().find((s) => s.id === "a").inFlight, 1);
  lease.release();
  lease.release();
  assert.equal(lb.snapshot().find((s) => s.id === "a").inFlight, 0);
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b")])), ["a", "b"]);
});

test("a 429 puts the provider in cooldown; it sorts last and recovers after the delay", () => {
  const clock = makeClock();
  const lb = createProviderLoadBalancer({ now: clock.now });
  const info = lb.reportFailure("a", { status: 429, retryAfterMs: 5000 });
  assert.equal(info.kind, "rate_limit");
  assert.ok(info.cooldownMs > 0);
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b")])), ["b", "a"]);
  clock.advance(info.cooldownMs + 1);
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b")])), ["a", "b"]);
});

test("Retry-After from the upstream wins over the default backoff", () => {
  const clock = makeClock();
  const lb = createProviderLoadBalancer({ now: clock.now });
  const info = lb.reportFailure("a", { status: 429, retryAfterMs: 12_000 });
  assert.equal(info.cooldownMs, 12_000);
  clock.advance(11_999);
  assert.equal(lb.snapshot().find((s) => s.id === "a").cooling, true);
  clock.advance(2);
  assert.equal(lb.snapshot().find((s) => s.id === "a").cooling, false);
});

test("Retry-After is capped so a hostile header cannot park a provider for hours", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now });
  const info = lb.reportFailure("a", { status: 429, retryAfterMs: 6 * 3600_000 });
  assert.ok(info.cooldownMs <= 300_000);
});

test("consecutive failures back off exponentially and a success resets them", () => {
  const clock = makeClock();
  const lb = createProviderLoadBalancer({ now: clock.now });
  const first = lb.reportFailure("a", { status: 503 }).cooldownMs;
  clock.advance(first + 1);
  const second = lb.reportFailure("a", { status: 503 }).cooldownMs;
  assert.ok(second > first);
  clock.advance(second + 1);
  lb.reportSuccess("a");
  const afterSuccess = lb.reportFailure("a", { status: 503 }).cooldownMs;
  assert.equal(afterSuccess, first);
});

test("a success clears an active cooldown", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now });
  lb.reportFailure("a", { status: 429 });
  lb.reportSuccess("a");
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b")])), ["a", "b"]);
});

test("auth failures use a long cooldown, other errors a short one that still demotes; 402 means exhausted", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now });
  assert.equal(lb.reportFailure("a", { status: 402 }).exhausted, true);
  assert.equal(lb.reportFailure("b", { status: 401 }).cooldownMs, 60_000);
  assert.equal(lb.reportFailure("c", { status: 400 }).cooldownMs, 3000);
  assert.equal(lb.reportFailure("d", { status: 0, error: "weird failure" }).kind, "error");
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("c"), P("e"), P("d")])), ["e", "c", "d", "a"]);
});

test("network errors cool down the provider briefly", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now });
  const info = lb.reportFailure("a", { status: 0, error: "fetch failed" });
  assert.equal(info.kind, "network");
  assert.ok(info.cooldownMs > 0 && info.cooldownMs <= 30_000);
});

test("cooling providers are ordered by soonest recovery", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now });
  lb.reportFailure("a", { status: 429, retryAfterMs: 30_000 });
  lb.reportFailure("b", { status: 429, retryAfterMs: 5_000 });
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b")])), ["b", "a"]);
});

test("a burst spreads over providers instead of stacking on the first one", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now, maxConcurrent: 2 });
  const providers = [P("a"), P("b"), P("c")];
  const picks = [];
  for (let i = 0; i < 6; i += 1) {
    const first = lb.orderProviders(providers)[0];
    lb.acquire(first.id);
    picks.push(first.id);
  }
  const counts = picks.reduce((acc, id) => ({ ...acc, [id]: (acc[id] || 0) + 1 }), {});
  assert.deepEqual(counts, { a: 2, b: 2, c: 2 });
});

test("waitForAvailable resolves immediately when someone is usable", async () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now });
  assert.equal(await lb.waitForAvailable([P("a")]), true);
});

test("waitForAvailable waits for the earliest cooldown, bounded by queueMs", async () => {
  const clock = makeClock();
  const lb = createProviderLoadBalancer({ now: clock.now, queueMs: 50 });
  lb.reportFailure("a", { status: 429, retryAfterMs: 20 });
  const started = Date.now();
  // real timers for the wait itself; the injected clock is advanced to match
  const waiting = lb.waitForAvailable([P("a")]);
  setTimeout(() => clock.advance(25), 20);
  assert.equal(await waiting, true);
  assert.ok(Date.now() - started < 1000);
});

test("waitForAvailable gives up after queueMs and returns false", async () => {
  const clock = makeClock();
  const lb = createProviderLoadBalancer({ now: clock.now, queueMs: 30 });
  lb.reportFailure("a", { status: 429, retryAfterMs: 60_000 });
  assert.equal(await lb.waitForAvailable([P("a")]), false);
});

test("waitForAvailable with queueMs 0 never waits", async () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now, queueMs: 0 });
  lb.reportFailure("a", { status: 429, retryAfterMs: 60_000 });
  assert.equal(await lb.waitForAvailable([P("a")]), false);
});

test("snapshot exposes in-flight, cooldown and counters", () => {
  const clock = makeClock();
  const lb = createProviderLoadBalancer({ now: clock.now, maxConcurrent: 3 });
  lb.acquire("a");
  lb.reportFailure("b", { status: 503 });
  lb.reportSuccess("a");
  const snap = Object.fromEntries(lb.snapshot().map((s) => [s.id, s]));
  assert.equal(snap.a.inFlight, 1);
  assert.equal(snap.a.maxConcurrent, 3);
  assert.equal(snap.a.successes, 1);
  assert.equal(snap.b.cooling, true);
  assert.equal(snap.b.lastStatus, 503);
  assert.equal(snap.b.failures, 1);
  assert.ok(snap.b.cooldownRemainingMs > 0);
});

test("configure updates limits at runtime", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now, maxConcurrent: 1 });
  lb.acquire("a");
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b")])), ["b", "a"]);
  lb.configure({ maxConcurrent: 5 });
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b")])), ["a", "b"]);
});

test("createProviderLoadBalancer.fromEnv reads the documented variables", () => {
  const lb = createProviderLoadBalancer.fromEnv({
    LLMPROXY_PROVIDER_MAX_CONCURRENT: "2",
    LLMPROXY_PROVIDER_QUEUE_MS: "0",
  });
  assert.equal(lb.getConfig().maxConcurrent, 2);
  assert.equal(lb.getConfig().queueMs, 0);
  const defaults = createProviderLoadBalancer.fromEnv({});
  assert.equal(defaults.getConfig().maxConcurrent, 4);
  assert.equal(defaults.getConfig().queueMs, 5000);
  const bad = createProviderLoadBalancer.fromEnv({ LLMPROXY_PROVIDER_MAX_CONCURRENT: "abc" });
  assert.equal(bad.getConfig().maxConcurrent, 4);
});

test("isCooling reflects the cooldown window", () => {
  const clock = makeClock();
  const lb = createProviderLoadBalancer({ now: clock.now });
  assert.equal(lb.isCooling("a"), false);
  lb.reportFailure("a", { status: 429, retryAfterMs: 1000 });
  assert.equal(lb.isCooling("a"), true);
  clock.advance(1001);
  assert.equal(lb.isCooling("a"), false);
});

test("waitForAvailable does not wait when the earliest recovery is beyond the queue budget", async () => {
  const clock = makeClock();
  const lb = createProviderLoadBalancer({ now: clock.now, queueMs: 5000 });
  lb.reportFailure("a", { status: 402 });
  const started = Date.now();
  assert.equal(await lb.waitForAvailable([P("a")]), false);
  assert.ok(Date.now() - started < 100, "must return immediately");
});

test("reserve orders and leases the first provider in one step", async () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now, maxConcurrent: 1 });
  const first = await lb.reserve([P("a"), P("b")]);
  assert.deepEqual(ids(first.providers), ["a", "b"]);
  assert.equal(first.lease.providerId, "a");
  const second = await lb.reserve([P("a"), P("b")]);
  assert.equal(second.lease.providerId, "b");
  assert.equal(lb.snapshot().find((s) => s.id === "a").inFlight, 1);
  assert.equal(lb.snapshot().find((s) => s.id === "b").inFlight, 1);
});

test("reserve queues when every provider is at its limit and resumes on release", async () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now, maxConcurrent: 1, queueMs: 2000 });
  const a = await lb.reserve([P("a"), P("b")]);
  await lb.reserve([P("a"), P("b")]);
  let settled = false;
  const third = lb.reserve([P("a"), P("b")]).then((r) => { settled = true; return r; });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(settled, false, "must be queued while both providers are full");
  a.lease.release();
  const result = await third;
  assert.equal(result.lease.providerId, "a");
});

test("one freed slot wakes exactly one queued request", async () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now, maxConcurrent: 1, queueMs: 300 });
  const holder = await lb.reserve([P("a")]);
  const waiters = [1, 2, 3].map(() => lb.reserve([P("a")]));
  await new Promise((resolve) => setTimeout(resolve, 30));
  holder.lease.release();
  const early = await Promise.race([
    Promise.all(waiters),
    new Promise((resolve) => setTimeout(() => resolve("pending"), 100)),
  ]);
  assert.equal(early, "pending", "the other two must still be waiting");
  assert.equal(lb.snapshot().find((s) => s.id === "a").inFlight, 1);
  const all = await Promise.all(waiters);
  assert.equal(all.length, 3, "after queueMs the remaining ones proceed on the least loaded provider");
});

test("reserve gives up queueing after queueMs and still returns a lease", async () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now, maxConcurrent: 1, queueMs: 30 });
  await lb.reserve([P("a")]);
  const started = Date.now();
  const overflow = await lb.reserve([P("a")]);
  assert.equal(overflow.lease.providerId, "a");
  assert.ok(Date.now() - started >= 25);
  assert.equal(lb.snapshot().find((s) => s.id === "a").inFlight, 2);
});

test("reserve with an empty list returns no lease", async () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now });
  const result = await lb.reserve([]);
  assert.deepEqual(result.providers, []);
  assert.equal(result.lease, null);
});

// ---- Quota-exhausted accounts sink to the bottom for a long time ----------------------------

const {
  parseResetHintMs,
  createFileHealthStore,
} = require("../lib/provider-load-balancer");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const MIN = 60_000;
const HOUR = 60 * MIN;
const QUOTA_MSG = (when) => JSON.stringify({ type: "error", error: { type: "GoUsageLimitError", message: `OpenCode Go usage limit reached (monthly, resets in ${when}). To keep going now, turn on Extra Usage.` } });

test("parseResetHintMs reads 'resets in 13d 19h' style hints", () => {
  assert.equal(parseResetHintMs(QUOTA_MSG("13d 19h")), (13 * 24 + 19) * HOUR);
  assert.equal(parseResetHintMs("limit reached, resets in 2d 8h"), (2 * 24 + 8) * HOUR);
  assert.equal(parseResetHintMs("resets in 45m"), 45 * MIN);
  assert.equal(parseResetHintMs("resets in 1h 30m"), 90 * MIN);
  assert.equal(parseResetHintMs("nothing useful"), null);
  assert.equal(parseResetHintMs(""), null);
});

test("classifyUpstreamFailure tells quota exhaustion from a transient 429", () => {
  assert.equal(classifyUpstreamFailure(429, QUOTA_MSG("2d 8h")).kind, "quota");
  assert.equal(classifyUpstreamFailure(402, "Insufficient balance. Top up at https://x").kind, "quota");
  assert.equal(classifyUpstreamFailure(429, "Rate limit exceeded, slow down").kind, "rate_limit");
  assert.equal(classifyUpstreamFailure(402).kind, "billing");
});

test("a success brings a demoted account back immediately", () => {
  const clock = makeClock();
  const lb = createProviderLoadBalancer({ now: clock.now });
  lb.reportFailure("a", { status: 402, error: "Insufficient balance" });
  lb.reportSuccess("a");
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b")])), ["a", "b"]);
});

test("clearCooldown re-enables one account or all of them", () => {
  const clock = makeClock();
  const lb = createProviderLoadBalancer({ now: clock.now });
  lb.reportFailure("a", { status: 402, error: "Insufficient balance" });
  lb.reportFailure("b", { status: 402, error: "Insufficient balance" });
  assert.equal(lb.clearCooldown("a"), 1);
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b"), P("c")])), ["a", "c", "b"]);
  assert.equal(lb.clearCooldown(), 1);
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b"), P("c")])), ["a", "b", "c"]);
});

test("a corrupt or missing health file never breaks the balancer", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lb-health-"));
  const file = path.join(dir, "provider-health.json");
  fs.writeFileSync(file, "{not json");
  const lb = createProviderLoadBalancer({ now: makeClock().now, persistence: createFileHealthStore(file) });
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b")])), ["a", "b"]);
  lb.reportFailure("a", { status: 402, error: "Insufficient balance" });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))), ["a"]);
});


const DAY = 24 * HOUR;

test("402 and quota 429 put an account at the bottom with no timer: it stays there for days", () => {
  const clock = makeClock();
  const lb = createProviderLoadBalancer({ now: clock.now });
  const a = lb.reportFailure("a", { status: 402, error: "Insufficient balance" });
  assert.equal(a.exhausted, true);
  assert.equal(a.cooldownMs, null);
  assert.equal(lb.reportFailure("b", { status: 429, error: QUOTA_MSG("") }).exhausted, true);
  clock.advance(30 * DAY);
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b"), P("c"), P("d")])), ["c", "d", "a", "b"]);
  assert.equal(lb.snapshot().find((x) => x.id === "a").exhausted, true);
});

test("a plain 429 without Retry-After counts as exhausted; with Retry-After it is a short cooldown", () => {
  const clock = makeClock();
  const lb = createProviderLoadBalancer({ now: clock.now });
  assert.equal(lb.reportFailure("a", { status: 429 }).exhausted, true);
  const b = lb.reportFailure("b", { status: 429, retryAfterMs: 4000 });
  assert.equal(b.exhausted, undefined);
  clock.advance(4001);
  assert.deepEqual(ids(lb.orderProviders([P("b"), P("c")])), ["b", "c"]);
});

test("a reset hint in the message re-admits the account when the hint expires, not before", () => {
  const clock = makeClock();
  const lb = createProviderLoadBalancer({ now: clock.now });
  lb.reportFailure("a", { status: 429, error: QUOTA_MSG("2d 8h") });
  clock.advance(2 * DAY);
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b")])), ["b", "a"]);
  clock.advance(9 * HOUR);
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b")])), ["a", "b"]);
});

test("when every account is exhausted they are retried oldest failure first; a success restores one", () => {
  const clock = makeClock();
  const lb = createProviderLoadBalancer({ now: clock.now });
  lb.reportFailure("b", { status: 402 });
  clock.advance(1000);
  lb.reportFailure("a", { status: 402 });
  clock.advance(1000);
  lb.reportFailure("c", { status: 402 });
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b"), P("c")])), ["b", "a", "c"]);
  clock.advance(1000);
  lb.reportFailure("b", { status: 402 });
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b"), P("c")])), ["a", "c", "b"], "a failure again sends it to the back of the queue");
  lb.reportSuccess("c");
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b"), P("c")])), ["c", "a", "b"]);
});

test("exhausted accounts are never waited on", async () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now, queueMs: 5000 });
  lb.reportFailure("a", { status: 402 });
  lb.reportFailure("b", { status: 402 });
  const started = Date.now();
  const r = await lb.reserve([P("a"), P("b")]);
  assert.ok(Date.now() - started < 500);
  assert.equal(r.providers[0].id, "a");
  r.lease.release();
});

test("exhaustion survives a restart with no expiry and the failure order is kept", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lb-health-"));
  const file = path.join(dir, "provider-health.json");
  const clock = makeClock();
  const first = createProviderLoadBalancer({ now: clock.now, persistence: createFileHealthStore(file) });
  first.reportFailure("b", { status: 402 });
  clock.advance(1000);
  first.reportFailure("a", { status: 402 });
  first.reportFailure("t", { status: 503, error: "boom" });
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(saved).sort(), ["a", "b"], "only exhausted accounts are stored");

  clock.advance(10 * DAY);
  const second = createProviderLoadBalancer({ now: clock.now, persistence: createFileHealthStore(file) });
  assert.deepEqual(ids(second.orderProviders([P("a"), P("b"), P("c"), P("t")])), ["c", "t", "b", "a"]);
  second.reportSuccess("a");
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))), ["b"]);
});

test("old health files (quota cooldown with an expiry) are loaded as exhausted", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lb-health-"));
  const file = path.join(dir, "provider-health.json");
  const clock = makeClock();
  fs.writeFileSync(file, JSON.stringify({ a: { cooldownUntil: clock.now() + HOUR, kind: "quota", consecutiveFailures: 2, lastStatus: 429 } }));
  const lb = createProviderLoadBalancer({ now: clock.now, persistence: createFileHealthStore(file) });
  clock.advance(5 * HOUR);
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b")])), ["b", "a"]);
});

test("onProviderExhausted fires only when an account becomes exhausted, not on repeated failures", () => {
  const events = [];
  const lb = createProviderLoadBalancer({ now: makeClock().now, onProviderExhausted: (e) => events.push(e) });
  lb.reportFailure("opencode-go:acc1", { status: 429, error: "Go usage limit reached" });
  lb.reportFailure("opencode-go:acc1", { status: 429, error: "Go usage limit reached" });
  lb.reportFailure("opencode-go:acc2", { status: 500, error: "boom" });
  assert.equal(events.length, 1);
  assert.equal(events[0].providerId, "opencode-go:acc1");
  assert.equal(events[0].kind, "quota");
  lb.reportSuccess("opencode-go:acc1");
  lb.reportFailure("opencode-go:acc1", { status: 402 });
  assert.equal(events.length, 2);
});

// ---------------------------------------------------------------------------
// Prompt cache (0.3.136): affinita' di sessione sull'account
// ---------------------------------------------------------------------------

test("session affinity: la stessa sessione torna sull'account che l'ha servita", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now });
  const accounts = [P("a", { provider: "opencode-go" }), P("b", { provider: "opencode-go" }), P("c", { provider: "opencode-go" })];
  lb.rememberSession("sessione-1", "b");
  assert.deepEqual(ids(lb.orderProviders(accounts, "sessione-1")), ["b", "a", "c"]);
  assert.deepEqual(ids(lb.orderProviders(accounts, "altra-sessione")), ["a", "b", "c"]);
  assert.deepEqual(ids(lb.orderProviders(accounts)), ["a", "b", "c"]);
  lb.rememberSession("sessione-1", "c");
  assert.deepEqual(ids(lb.orderProviders(accounts, "sessione-1")), ["c", "a", "b"]);
});

test("session affinity: non cambia l'ordine tra fornitori diversi (un provider che si riprende torna davanti)", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now });
  lb.rememberSession("sessione-6", "groq");
  assert.deepEqual(ids(lb.orderProviders([P("deepseek"), P("groq")], "sessione-6")), ["deepseek", "groq"]);
});

test("session affinity: cooldown, esaurimento e saturazione restano prioritari (failover invariato)", () => {
  const clock = makeClock();
  const lb = createProviderLoadBalancer({ now: clock.now, maxConcurrent: 1 });
  lb.rememberSession("sessione-2", "a");
  lb.reportFailure("a", { status: 429, error: "rate limited" });
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b")], "sessione-2")), ["b", "a"], "cooling account goes last");

  const lb2 = createProviderLoadBalancer({ now: clock.now, maxConcurrent: 1 });
  lb2.rememberSession("sessione-3", "a");
  lb2.reportFailure("a", { status: 429, error: "Go usage limit reached" });
  assert.deepEqual(ids(lb2.orderProviders([P("a"), P("b")], "sessione-3")), ["b", "a"], "exhausted account goes last");

  const lb3 = createProviderLoadBalancer({ now: clock.now, maxConcurrent: 1 });
  lb3.rememberSession("sessione-4", "a");
  lb3.acquire("a");
  assert.deepEqual(ids(lb3.orderProviders([P("a"), P("b")], "sessione-4")), ["b", "a"], "saturated account goes last");
});

test("session affinity: reserve leasa l'account preferito della sessione", async () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now });
  const accounts = [P("a", { provider: "opencode-go" }), P("b", { provider: "opencode-go" })];
  lb.rememberSession("sessione-5", "b");
  const reservation = await lb.reserve(accounts, 0, "sessione-5");
  assert.equal(reservation.lease.providerId, "b");
  reservation.lease.release();
  assert.deepEqual(ids(reservation.providers), ["b", "a"]);
});

test("session affinity: la mappa e' limitata (le sessioni vecchie vengono scartate)", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now });
  const accounts = [P("a", { provider: "opencode-go" }), P("b", { provider: "opencode-go" })];
  for (let i = 0; i < 600; i += 1) lb.rememberSession(`s-${i}`, "b");
  assert.deepEqual(ids(lb.orderProviders(accounts, "s-0")), ["a", "b"], "oldest entry evicted");
  assert.deepEqual(ids(lb.orderProviders(accounts, "s-599")), ["b", "a"], "newest entry kept");
});

// ── Bilanciamento: meno carico prima, tra gli account dello stesso modello ───────────────────────
const M = (id, model, extra = {}) => P(id, { provider: "opencode", default_model: model, ...extra });

test("same-model accounts are ordered by load: a burst of requests spreads instead of filling the first account", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now });
  const list = [M("a", "ernie"), M("b", "ernie"), M("c", "ernie")];
  const served = [];
  for (let i = 0; i < 4; i += 1) {
    const first = lb.orderProviders(list)[0];
    served.push(first.id);
    lb.acquire(first.id);
  }
  assert.deepEqual(served, ["a", "b", "c", "a"], "ties keep the configured order, then it wraps");
});

test("with no load the configured order is untouched", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now });
  assert.deepEqual(ids(lb.orderProviders([M("a", "ernie"), M("b", "ernie")])), ["a", "b"]);
});

test("different models keep the configured order whatever the load; same-model accounts swap inside their slots", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now });
  lb.acquire("a1");
  const list = [M("a1", "x"), M("b", "y"), M("a2", "x")];
  assert.deepEqual(ids(lb.orderProviders(list)), ["a2", "b", "a1"]);
  lb.acquire("b");
  assert.deepEqual(ids(lb.orderProviders([M("b", "y"), M("c", "z")])), ["b", "c"], "single accounts are never reordered");
});

test("free accounts get a lower concurrency cap than paid ones, and an own max_concurrent wins", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now, maxConcurrent: 4, freeMaxConcurrent: 2 });
  const free = M("f", "ernie", { free_model: true });
  const paid = M("p", "ernie");
  const own = M("o", "ernie", { free_model: true, max_concurrent: 3 });
  lb.acquire("f"); lb.acquire("f");
  for (let i = 0; i < 3; i += 1) { lb.acquire("p"); lb.acquire("o"); }
  assert.deepEqual(ids(lb.orderProviders([free, paid, own])), ["p", "f", "o"], "free saturated at 2, own cap 3 saturated, paid (cap 4) still has room");
  lb.acquire("p");
  assert.deepEqual(ids(lb.orderProviders([free, paid, own])), ["f", "o", "p"], "everyone saturated: least loaded first");
});

test("fromEnv reads LLMPROXY_PROVIDER_FREE_MAX_CONCURRENT and configure() hot-reloads it", () => {
  const lb = createProviderLoadBalancer.fromEnv({ LLMPROXY_PROVIDER_FREE_MAX_CONCURRENT: "1" });
  assert.equal(lb.getConfig().freeMaxConcurrent, 1);
  lb.configure({ freeMaxConcurrent: 3 });
  assert.equal(lb.getConfig().freeMaxConcurrent, 3);
  assert.equal(createProviderLoadBalancer().getConfig().freeMaxConcurrent, 2, "default");
});

test("session affinity yields to load: the preferred account is dropped once it is 2+ requests busier than a sibling", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now, maxConcurrent: 10 });
  const list = [M("a", "ernie"), M("b", "ernie")];
  lb.rememberSession("s1", "b");
  assert.deepEqual(ids(lb.orderProviders(list, "s1")), ["b", "a"], "idle: affinity wins (prompt cache)");
  lb.acquire("b");
  assert.deepEqual(ids(lb.orderProviders(list, "s1")), ["b", "a"], "one request busier: still worth the cache");
  lb.acquire("b");
  assert.deepEqual(ids(lb.orderProviders(list, "s1")), ["a", "b"], "two busier: the load wins");
});
