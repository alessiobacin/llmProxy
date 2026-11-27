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
  const info = lb.reportFailure("a", { status: 429 });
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
  const first = lb.reportFailure("a", { status: 429 }).cooldownMs;
  clock.advance(first + 1);
  const second = lb.reportFailure("a", { status: 429 }).cooldownMs;
  assert.ok(second > first);
  clock.advance(second + 1);
  lb.reportSuccess("a");
  const afterSuccess = lb.reportFailure("a", { status: 429 }).cooldownMs;
  assert.equal(afterSuccess, first);
});

test("a success clears an active cooldown", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now });
  lb.reportFailure("a", { status: 429 });
  lb.reportSuccess("a");
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b")])), ["a", "b"]);
});

test("billing and auth failures use long cooldowns, other errors a short one that still demotes", () => {
  const lb = createProviderLoadBalancer({ now: makeClock().now });
  assert.equal(lb.reportFailure("a", { status: 402 }).cooldownMs, 300_000);
  assert.equal(lb.reportFailure("b", { status: 401 }).cooldownMs, 60_000);
  assert.equal(lb.reportFailure("c", { status: 400 }).cooldownMs, 3000);
  assert.equal(lb.reportFailure("d", { status: 0, error: "weird failure" }).kind, "error");
  assert.deepEqual(ids(lb.orderProviders([P("c"), P("e"), P("d")])), ["e", "c", "d"]);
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

test("a quota-exhausted account is sidelined for at least 15 minutes, capped at 6 hours", () => {
  const clock = makeClock();
  const lb = createProviderLoadBalancer({ now: clock.now });
  const hinted = lb.reportFailure("a", { status: 429, error: QUOTA_MSG("13d 19h") });
  assert.equal(hinted.kind, "quota");
  assert.equal(hinted.cooldownMs, 6 * HOUR, "a 13-day reset is capped at 6h");
  const short = lb.reportFailure("b", { status: 429, error: QUOTA_MSG("5m") });
  assert.equal(short.cooldownMs, 15 * MIN, "a short hint is floored at 15 min");
  const noHint = lb.reportFailure("c", { status: 402, error: "Insufficient balance" });
  assert.equal(noHint.kind, "quota");
  assert.equal(noHint.cooldownMs, 15 * MIN, "no hint -> 15 min, then doubles");
  assert.equal(lb.reportFailure("c", { status: 402, error: "Insufficient balance" }).cooldownMs, 30 * MIN);
});

test("quota-exhausted accounts sink below healthy ones and keep their relative order among themselves", () => {
  const clock = makeClock();
  const lb = createProviderLoadBalancer({ now: clock.now });
  lb.reportFailure("a", { status: 402, error: "Insufficient balance" });
  lb.reportFailure("b", { status: 429, error: QUOTA_MSG("2d 8h") });
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b"), P("c"), P("d")])), ["c", "d", "a", "b"]);
  clock.advance(7 * HOUR);
  assert.deepEqual(ids(lb.orderProviders([P("a"), P("b"), P("c"), P("d")])), ["a", "b", "c", "d"], "cooldown expired: configured order is back");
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

test("long cooldowns survive a restart through the health store; short ones are not persisted", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lb-health-"));
  const file = path.join(dir, "provider-health.json");
  const clock = makeClock();
  const first = createProviderLoadBalancer({ now: clock.now, persistence: createFileHealthStore(file) });
  first.reportFailure("a", { status: 402, error: "Insufficient balance" });
  first.reportFailure("b", { status: 503, error: "boom" });
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(saved), ["a"], "only the long cooldown is stored");

  const second = createProviderLoadBalancer({ now: clock.now, persistence: createFileHealthStore(file) });
  assert.deepEqual(ids(second.orderProviders([P("a"), P("b")])), ["b", "a"], "restored after restart");
  second.reportSuccess("a");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {}, "success removes it from the store");
  clock.advance(HOUR);
  const third = createProviderLoadBalancer({ now: clock.now, persistence: createFileHealthStore(file) });
  assert.deepEqual(ids(third.orderProviders([P("a"), P("b")])), ["a", "b"]);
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

test("reportFailure calls onProviderExhausted once when an account is demoted for quota", () => {
  const events = [];
  const lb = createProviderLoadBalancer({ onProviderExhausted: (e) => events.push(e) });
  lb.reportFailure("opencode-go:acc1", { status: 429, error: "Go usage limit reached" });
  lb.reportFailure("opencode-go:acc2", { status: 500, error: "boom" });
  assert.equal(events.length, 1);
  assert.equal(events[0].providerId, "opencode-go:acc1");
  assert.equal(events[0].kind, "quota");
});
