"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  MEDIA_PROVIDER_KINDS,
  sizeToAspectRatio,
  resolveMediaModel,
  encodeMediaTaskId,
  decodeMediaTaskId,
  createKieAdapter,
  createMediaService,
} = require("../lib/media-providers");

const json = (body, status = 200) => ({ ok: status < 400, status, async json() { return body; }, async text() { return JSON.stringify(body); }, headers: new Map() });

// Fake kie.ai: createTask -> task ids; recordInfo returns success after `readyAfter` polls.
function fakeKie({ readyAfter = 1, failCreate = null, veo = false, resultUrls = ["https://cdn.kie/out.png"] } = {}) {
  const calls = [];
  const polls = {};
  const fetchFn = async (url, init = {}) => {
    const u = new URL(String(url));
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method || "GET", path: u.pathname + u.search, auth: init.headers?.Authorization, body });
    if (failCreate && /createTask|\/veo\/generate/.test(u.pathname)) return json(failCreate);
    if (u.pathname.endsWith("/jobs/createTask") || u.pathname.endsWith("/veo/generate")) return json({ code: 200, msg: "success", data: { taskId: `task-${calls.length}` } });
    if (u.pathname.endsWith("/jobs/recordInfo")) {
      const id = u.searchParams.get("taskId");
      polls[id] = (polls[id] || 0) + 1;
      if (polls[id] < readyAfter) return json({ code: 200, data: { taskId: id, state: "generating" } });
      return json({ code: 200, data: { taskId: id, state: "success", resultJson: JSON.stringify({ resultUrls }) } });
    }
    if (u.pathname.endsWith("/veo/record-info")) {
      const id = u.searchParams.get("taskId");
      polls[id] = (polls[id] || 0) + 1;
      if (polls[id] < readyAfter) return json({ code: 200, data: { taskId: id, successFlag: 0 } });
      return json({ code: 200, data: { taskId: id, successFlag: 1, response: { resultUrls } } });
    }
    return json({ code: 404, msg: "not found" }, 404);
  };
  return { fetchFn, calls };
}

const kie = (id, extra = {}) => ({ id, provider: "kie", access_token: `key-${id}`, image: true, video: true, ...extra });

test("kie is the media provider kind and supports both image and video", () => {
  assert.deepEqual(MEDIA_PROVIDER_KINDS.kie, { image: true, video: true });
});

test("sizeToAspectRatio maps OpenAI sizes onto the closest aspect ratio", () => {
  assert.equal(sizeToAspectRatio("1024x1024"), "1:1");
  assert.equal(sizeToAspectRatio("1792x1024"), "16:9");
  assert.equal(sizeToAspectRatio("1024x1792"), "9:16");
  assert.equal(sizeToAspectRatio("1536x1024"), "3:2");
  assert.equal(sizeToAspectRatio("auto"), undefined);
  assert.equal(sizeToAspectRatio(undefined), undefined);
});

test("resolveMediaModel: OpenAI generic names and empty values use the provider default, kie ids pass through", () => {
  const provider = kie("k", { image_model: "nano-banana-pro", video_model: "kling/2.6-text-to-video" });
  assert.equal(resolveMediaModel(provider, "image", ""), "nano-banana-pro");
  assert.equal(resolveMediaModel(provider, "image", "dall-e-3"), "nano-banana-pro");
  assert.equal(resolveMediaModel(provider, "image", "gpt-image-1"), "nano-banana-pro");
  assert.equal(resolveMediaModel(provider, "image", "flux-2/pro-text-to-image"), "flux-2/pro-text-to-image");
  assert.equal(resolveMediaModel(provider, "video", "sora-2"), "kling/2.6-text-to-video");
  assert.equal(resolveMediaModel(kie("plain"), "image", ""), "nano-banana-2", "built-in default");
  assert.equal(resolveMediaModel(kie("plain"), "video", ""), "veo3_fast", "built-in default");
});

test("task ids round-trip provider, api and task", () => {
  const id = encodeMediaTaskId({ providerId: "kie-1", api: "veo", taskId: "abc 123" });
  assert.match(id, /^video_/);
  assert.deepEqual(decodeMediaTaskId(id), { providerId: "kie-1", api: "veo", taskId: "abc 123" });
  assert.equal(decodeMediaTaskId("video_garbage"), null);
  assert.equal(decodeMediaTaskId("nope"), null);
});

test("kie adapter creates a market image task and reads the result", async () => {
  const fake = fakeKie({ readyAfter: 2 });
  const adapter = createKieAdapter({ fetchFn: fake.fetchFn });
  const created = await adapter.createImage(kie("k"), { model: "nano-banana-2", prompt: "a cat", aspectRatio: "16:9" });
  assert.equal(created.api, "market");
  assert.equal(fake.calls[0].path, "/api/v1/jobs/createTask");
  assert.equal(fake.calls[0].auth, "Bearer key-k");
  assert.deepEqual(fake.calls[0].body, { model: "nano-banana-2", input: { prompt: "a cat", aspect_ratio: "16:9" } });
  assert.equal((await adapter.getTask(kie("k"), created)).status, "processing");
  const done = await adapter.getTask(kie("k"), created);
  assert.equal(done.status, "completed");
  assert.deepEqual(done.urls, ["https://cdn.kie/out.png"]);
});

test("kie adapter merges extra model-specific input and reference images", async () => {
  const fake = fakeKie();
  const adapter = createKieAdapter({ fetchFn: fake.fetchFn });
  await adapter.createImage(kie("k"), { model: "m", prompt: "p", extra: { output_format: "png", resolution: "2K" }, imageUrls: ["https://x/y.png"] });
  assert.deepEqual(fake.calls[0].body.input, { prompt: "p", output_format: "png", resolution: "2K", image_input: ["https://x/y.png"], image_urls: ["https://x/y.png"] });
});

test("veo models use the dedicated veo endpoints and successFlag", async () => {
  const fake = fakeKie({ readyAfter: 2, resultUrls: ["https://cdn.kie/v.mp4"] });
  const adapter = createKieAdapter({ fetchFn: fake.fetchFn });
  const created = await adapter.createVideo(kie("k"), { model: "veo3_fast", prompt: "waves", aspectRatio: "16:9" });
  assert.equal(created.api, "veo");
  assert.equal(fake.calls[0].path, "/api/v1/veo/generate");
  assert.deepEqual(fake.calls[0].body, { prompt: "waves", model: "veo3_fast", aspectRatio: "16:9" });
  assert.equal((await adapter.getTask(kie("k"), created)).status, "processing");
  const done = await adapter.getTask(kie("k"), created);
  assert.equal(done.status, "completed");
  assert.deepEqual(done.urls, ["https://cdn.kie/v.mp4"]);
});

test("kie errors come back as HTTP-like failures (code in a 200 body)", async () => {
  const adapter402 = createKieAdapter({ fetchFn: fakeKie({ failCreate: { code: 402, msg: "Insufficient credits" } }).fetchFn });
  await assert.rejects(adapter402.createImage(kie("k"), { model: "m", prompt: "p" }), (e) => e.status === 402 && /Insufficient/.test(e.message));
  const adapter401 = createKieAdapter({ fetchFn: fakeKie({ failCreate: { code: 401, msg: "You do not have access permissions" } }).fetchFn });
  await assert.rejects(adapter401.createImage(kie("k"), { model: "m", prompt: "p" }), (e) => e.status === 401);
});

test("kie reports failed tasks with the provider message", async () => {
  const fetchFn = async (url) => (String(url).includes("createTask")
    ? json({ code: 200, data: { taskId: "t" } })
    : json({ code: 200, data: { state: "fail", failMsg: "content policy" } }));
  const adapter = createKieAdapter({ fetchFn });
  const created = await adapter.createImage(kie("k"), { model: "m", prompt: "p" });
  const task = await adapter.getTask(kie("k"), created);
  assert.equal(task.status, "failed");
  assert.equal(task.error, "content policy");
});

test("credit probe returns ok with the balance, or the failure", async () => {
  const ok = createKieAdapter({ fetchFn: async () => json({ code: 200, data: 1234 }) });
  assert.deepEqual(await ok.probe("k"), { ok: true, credits: 1234 });
  const bad = createKieAdapter({ fetchFn: async () => json({ code: 401, msg: "You do not have access permissions" }) });
  const result = await bad.probe("k");
  assert.equal(result.ok, false);
  assert.equal(result.status, 401);
});

// ── service: ordering, failover, polling ─────────────────────────────────────────────────────────

function makeBalancer() {
  const { createProviderLoadBalancer } = require("../lib/provider-load-balancer");
  return createProviderLoadBalancer();
}

test("generateImages fails over to the next media account when one is out of credit, and demotes it", async () => {
  const balancer = makeBalancer();
  const tokens = {};
  const fetchFn = async (url, init = {}) => {
    const token = String(init.headers?.Authorization || "").replace("Bearer ", "");
    const u = new URL(String(url));
    if (u.pathname.endsWith("/jobs/createTask")) {
      tokens[token] = (tokens[token] || 0) + 1;
      return token === "key-a" ? json({ code: 402, msg: "Insufficient credits" }) : json({ code: 200, data: { taskId: `t-${token}` } });
    }
    return json({ code: 200, data: { state: "success", resultJson: JSON.stringify({ resultUrls: [`https://cdn/${token}.png`] }) } });
  };
  const service = createMediaService({ fetchFn, loadBalancer: balancer, pollIntervalMs: 1, waitMs: 1000 });
  const providers = [kie("a"), kie("b")];
  const result = await service.generateImages({ providers, prompt: "x" });
  assert.equal(result.providerId, "b");
  assert.deepEqual(result.urls, ["https://cdn/key-b.png"]);
  // a is exhausted now: the next request goes straight to b
  await service.generateImages({ providers, prompt: "y" });
  assert.equal(tokens["key-a"], 1);
});

test("generateImages spreads simultaneous requests over the media accounts", async () => {
  const balancer = makeBalancer();
  const used = [];
  const fetchFn = async (url, init = {}) => {
    const token = String(init.headers?.Authorization || "").replace("Bearer ", "");
    if (new URL(String(url)).pathname.endsWith("/jobs/createTask")) {
      used.push(token);
      return json({ code: 200, data: { taskId: `t-${token}-${used.length}` } });
    }
    await new Promise((r) => setTimeout(r, 20));
    return json({ code: 200, data: { state: "success", resultJson: JSON.stringify({ resultUrls: ["https://cdn/x.png"] }) } });
  };
  const service = createMediaService({ fetchFn, loadBalancer: balancer, pollIntervalMs: 1, waitMs: 2000 });
  const providers = [kie("a"), kie("b"), kie("c")];
  await Promise.all([0, 1, 2].map((i) => service.generateImages({ providers, prompt: `p${i}` })));
  assert.deepEqual([...new Set(used)].sort(), ["key-a", "key-b", "key-c"]);
});

test("only providers flagged for the requested kind are used; none -> a clear error", async () => {
  const service = createMediaService({ fetchFn: fakeKie().fetchFn, loadBalancer: makeBalancer(), pollIntervalMs: 1, waitMs: 100 });
  const imageOnly = kie("img", { video: false });
  await assert.rejects(service.createVideo({ providers: [imageOnly], prompt: "x" }), (e) => e.status === 404 && /video/i.test(e.message));
  await assert.rejects(service.generateImages({ providers: [{ id: "chat", provider: "openrouter", access_token: "x" }], prompt: "x" }), (e) => e.status === 404);
});

test("generateImages times out with a 504 and the task id when the provider never finishes", async () => {
  const fetchFn = async (url) => (String(url).includes("createTask")
    ? json({ code: 200, data: { taskId: "slow" } })
    : json({ code: 200, data: { state: "generating" } }));
  const service = createMediaService({ fetchFn, loadBalancer: makeBalancer(), pollIntervalMs: 2, waitMs: 20 });
  await assert.rejects(service.generateImages({ providers: [kie("k")], prompt: "x" }), (e) => e.status === 504);
});

test("getVideo decodes the id, asks the right account and reports OpenAI-style status", async () => {
  const fake = fakeKie({ readyAfter: 1, resultUrls: ["https://cdn.kie/v.mp4"] });
  const service = createMediaService({ fetchFn: fake.fetchFn, loadBalancer: makeBalancer(), pollIntervalMs: 1, waitMs: 100 });
  const providers = [kie("a"), kie("b")];
  const video = await service.createVideo({ providers, prompt: "waves", model: "veo3_fast" });
  assert.equal(video.status, "queued");
  assert.match(video.id, /^video_/);
  const state = await service.getVideo({ providers, id: video.id });
  assert.equal(state.status, "completed");
  assert.deepEqual(state.urls, ["https://cdn.kie/v.mp4"]);
  await assert.rejects(service.getVideo({ providers: [kie("zzz")], id: video.id }), (e) => e.status === 404);
});

test("detectMediaModel tells media models from chat models, only when an account can serve them", () => {
  const { detectMediaModel } = require("../lib/media-providers");
  const both = [kie("k", { image_model: "my-custom-img" })];
  assert.deepEqual(detectMediaModel("nano-banana-2", both), { kind: "image", model: "nano-banana-2" });
  assert.deepEqual(detectMediaModel("flux-2/pro-text-to-image", both), { kind: "image", model: "flux-2/pro-text-to-image" });
  assert.deepEqual(detectMediaModel("veo3_fast", both), { kind: "video", model: "veo3_fast" });
  assert.deepEqual(detectMediaModel("kling/2.6-text-to-video", both), { kind: "video", model: "kling/2.6-text-to-video" });
  assert.deepEqual(detectMediaModel("my-custom-img", both), { kind: "image", model: "my-custom-img" }, "an account's own default model");
  assert.deepEqual(detectMediaModel("image:whatever-1", both), { kind: "image", model: "whatever-1" });
  assert.deepEqual(detectMediaModel("video:whatever-2", both), { kind: "video", model: "whatever-2" });
  assert.equal(detectMediaModel("deepseek-v4-pro", both), null);
  assert.equal(detectMediaModel("llmproxy", both), null);
  assert.equal(detectMediaModel("group:ernie", both), null);
  assert.equal(detectMediaModel("veo3_fast", [kie("i", { video: false })]), null, "no account makes video");
  assert.equal(detectMediaModel("nano-banana-2", []), null);
  assert.equal(detectMediaModel("", both), null);
});
