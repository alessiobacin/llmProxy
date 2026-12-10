const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createTokenStore } = require("../lib/token-store");

test("token store migrates legacy single-token data into an ordered provider registry", { concurrency: false }, () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-token-legacy-"));
  const tokenFile = path.join(tempRoot, "copilot-token.json");

  fs.writeFileSync(tokenFile, JSON.stringify({
    access_token: "legacy-token",
    token_type: "bearer",
    scope: "read:user",
    created_at: 123,
  }, null, 2));

  const store = createTokenStore({ filePath: tokenFile });
  const providers = store.listProviders();

  assert.equal(providers.length, 1);
  assert.equal(providers[0].id, "default");
  assert.equal(providers[0].access_token, "legacy-token");
  assert.equal(store.getAccessToken(), "legacy-token");
});

test("token store persists multiple providers and fallback order", { concurrency: false }, () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-token-multi-"));
  const tokenFile = path.join(tempRoot, "copilot-token.json");
  const store = createTokenStore({ filePath: tokenFile });

  store.saveProvider("primary", {
    access_token: "token-primary",
    token_type: "bearer",
    scope: "read:user",
  }, { name: "Primary Copilot" });
  store.saveProvider("backup", {
    access_token: "token-backup",
    token_type: "bearer",
    scope: "read:user",
  }, { name: "Backup Copilot" });
  store.setProviderOrder(["backup", "primary"]);

  const reloaded = createTokenStore({ filePath: tokenFile });
  const providers = reloaded.listProviders();

  assert.deepEqual(providers.map((provider) => provider.id), ["backup", "primary"]);
  assert.equal(reloaded.getAccessToken(), "token-backup");
  assert.equal(reloaded.getProvider("primary").name, "Primary Copilot");
});

test("token store persists free_model flags for provider/model instances", { concurrency: false }, () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-token-free-model-"));
  const tokenFile = path.join(tempRoot, "copilot-token.json");
  const store = createTokenStore({ filePath: tokenFile });

  store.saveProvider("opencode", {
    access_token: "token-opencode",
    token_type: "api_key",
    scope: "api_key",
    provider: "opencode",
    auth_type: "api_key",
    default_model: "deepseek-v4-flash-free",
    free_model: true,
  }, { name: "OpenCode" });

  const reloaded = createTokenStore({ filePath: tokenFile });
  assert.equal(reloaded.getProvider("opencode").free_model, true);
});

test("token store persists custom compatible endpoint settings across reloads", { concurrency: false }, () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-token-custom-endpoint-"));
  const tokenFile = path.join(tempRoot, "copilot-token.json");
  const store = createTokenStore({ filePath: tokenFile });

  store.saveProvider("orcarouter", {
    access_token: "sk-orcarouter-test",
    token_type: "api_key",
    scope: "api_key",
    provider: "custom-openai",
    auth_type: "api_key",
    default_model: "orcarouter/free",
    custom_endpoint: "https://api.orcarouter.ai/v1",
    custom_protocol: "openai",
  });

  const reloaded = createTokenStore({ filePath: tokenFile });
  assert.equal(reloaded.getProvider("orcarouter").custom_endpoint, "https://api.orcarouter.ai/v1");
  assert.equal(reloaded.getProvider("orcarouter").custom_protocol, "openai");
});

test("token store persists proxy_rotation flags for provider/model instances", { concurrency: false }, () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-token-store-proxy-rotation-"));
  const tokenFile = path.join(tempRoot, "copilot-token.json");
  const store = createTokenStore({ filePath: tokenFile });

  store.saveProvider("opencode", {
    access_token: "sk-zen-test",
    token_type: "api_key",
    scope: "api_key",
    provider: "opencode",
    auth_type: "api_key",
    default_model: "deepseek-v4-flash-free",
    proxy_rotation: true,
  }, { name: "OpenCode Zen" });

  const reloaded = createTokenStore({ filePath: tokenFile });
  assert.equal(reloaded.getProvider("opencode").proxy_rotation, true);
});

test("token store persists provider-specific proxy order", { concurrency: false }, () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-token-store-proxy-order-"));
  const tokenFile = path.join(tempRoot, "copilot-token.json");
  const store = createTokenStore({ filePath: tokenFile });

  store.saveProvider("opencode", {
    access_token: "sk-zen-test",
    token_type: "api_key",
    scope: "api_key",
    provider: "opencode",
    auth_type: "api_key",
    default_model: "deepseek-v4-flash-free",
    proxy_rotation: true,
    proxy_order: ["37.27.55.17", "77.42.22.198"],
  }, { name: "OpenCode Zen" });

  const reloaded = createTokenStore({ filePath: tokenFile });
  assert.deepEqual(reloaded.getProvider("opencode").proxy_order, ["37.27.55.17", "77.42.22.198"]);
});

test("token store keeps provider order stable when updating an existing provider", { concurrency: false }, () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-token-update-order-"));
  const tokenFile = path.join(tempRoot, "copilot-token.json");
  const store = createTokenStore({ filePath: tokenFile });

  store.saveProvider("qwen", {
    access_token: "token-qwen",
    token_type: "api_key",
    scope: "api_key",
    provider: "qwen",
    auth_type: "api_key",
    default_model: "qwen3.7-max",
  }, { name: "Qwen" });
  store.saveProvider("deepseek", {
    access_token: "token-deepseek",
    token_type: "api_key",
    scope: "api_key",
    provider: "deepseek",
    auth_type: "api_key",
    default_model: "deepseek-v4-pro",
  }, { name: "DeepSeek" });
  store.setProviderOrder(["qwen", "deepseek"]);

  store.saveProvider("qwen", {
    access_token: "token-qwen-updated",
    token_type: "api_key",
    scope: "api_key",
    provider: "qwen",
    auth_type: "api_key",
    default_model: "qwen3.7-max",
  }, { name: "Qwen" });

  assert.deepEqual(store.listProviders().map((provider) => provider.id), ["qwen", "deepseek"]);
  assert.equal(store.getProvider("qwen").access_token, "token-qwen-updated");
});

test("token store loads legacy api-key providers saved without access_token", { concurrency: false }, () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-token-legacy-apikey-"));
  const tokenFile = path.join(tempRoot, "copilot-token.json");

  fs.writeFileSync(tokenFile, JSON.stringify({
    version: 2,
    providers: [
      {
        id: "nvidia",
        name: "NVIDIA",
        provider: "nvidia",
        auth_type: "api_key",
        api_key: "nvapi-legacy",
        default_model: "z-ai/glm-5.2",
      },
      {
        id: "openrouter",
        name: "OpenRouter",
        provider: "openrouter",
        auth_type: "api_key",
        credentials: { api_key: "sk-or-legacy" },
        default_model: "openai/gpt-4o",
      },
    ],
    order: ["nvidia", "openrouter"],
  }, null, 2));

  const store = createTokenStore({ filePath: tokenFile });
  const providers = store.listProviders();

  assert.deepEqual(providers.map((provider) => provider.id), ["nvidia", "openrouter"]);
  assert.equal(store.getProvider("nvidia").access_token, "nvapi-legacy");
  assert.equal(store.getProvider("openrouter").access_token, "sk-or-legacy");
});

test("token store persists the model group of a provider and normalizes its name", { concurrency: false }, () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-token-group-"));
  const tokenFile = path.join(tempRoot, "copilot-token.json");
  const store = createTokenStore({ filePath: tokenFile });

  store.saveProvider("opencode-go-a", {
    access_token: "token-a", token_type: "api_key", scope: "api_key", provider: "opencode-go", auth_type: "api_key",
    default_model: "muse-spark-1.3-contributor", group: "  Team Meta ",
  }, { name: "A" });
  store.saveProvider("opencode-go-b", {
    access_token: "token-b", token_type: "api_key", scope: "api_key", provider: "opencode-go", auth_type: "api_key",
    default_model: "muse-spark-1.3-contributor",
  }, { name: "B" });

  const reloaded = createTokenStore({ filePath: tokenFile });
  assert.equal(reloaded.getProvider("opencode-go-a").group, "team-meta");
  assert.equal(reloaded.getProvider("opencode-go-b").group, undefined);
});

test("provider:update can set, change and clear the group", { concurrency: false }, () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-token-group-update-"));
  const store = createTokenStore({ filePath: path.join(tempRoot, "copilot-token.json") });
  store.saveProvider("opencode-go-a", {
    access_token: "token-a", token_type: "api_key", scope: "api_key", provider: "opencode-go", auth_type: "api_key",
    default_model: "deepseek-v4.1-flash",
  }, { name: "A" });

  assert.equal(store.updateProvider("opencode-go-a", { group: "Veloci" }).group, "veloci");
  assert.equal(store.getProvider("opencode-go-a").group, "veloci");
  assert.equal(store.updateProvider("opencode-go-a", { group: "lenti" }).group, "lenti");
  const cleared = store.updateProvider("opencode-go-a", { group: "" });
  assert.equal(cleared.group, undefined);
  assert.equal(store.getProvider("opencode-go-a").group, undefined);
  store.updateProvider("opencode-go-a", { group: "x" });
  assert.equal(store.updateProvider("opencode-go-a", { group: null }).group, undefined);
  assert.throws(() => store.updateProvider("opencode-go-a", { group: "group:" }), /gruppo/i);
  assert.throws(() => store.updateProvider("missing", { group: "x" }), /non trovato/i);
});

test("media capabilities (image/video + default models) are stored, reloaded and updatable", { concurrency: false }, () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-token-media-"));
  const file = path.join(tempRoot, "copilot-token.json");
  const store = createTokenStore({ filePath: file });
  store.saveProvider("kie-1", {
    access_token: "k", token_type: "api_key", scope: "api_key", provider: "kie", auth_type: "api_key",
    image: true, video: false, image_model: "nano-banana-pro", video_model: " veo3 ",
  }, { name: "Kie" });
  const saved = store.getProvider("kie-1");
  assert.equal(saved.image, true);
  assert.equal(saved.video, false);
  assert.equal(saved.image_model, "nano-banana-pro");
  assert.equal(saved.video_model, "veo3");
  assert.equal(createTokenStore({ filePath: file }).getProvider("kie-1").image, true);

  const updated = store.updateProvider("kie-1", { video: true, image_model: "flux-2/pro-text-to-image" });
  assert.equal(updated.video, true);
  assert.equal(updated.image, true, "untouched flag kept");
  assert.equal(updated.image_model, "flux-2/pro-text-to-image");
  assert.equal(store.updateProvider("kie-1", { image: false }).image, false);
  assert.equal(store.updateProvider("kie-1", { image_model: "" }).image_model, undefined, "empty clears the default model");
  assert.throws(() => store.updateProvider("kie-1", { image: "maybe" }), /--img/);
  assert.throws(() => store.updateProvider("kie-1", { video: "maybe" }), /--vid/);
});

test("providers without media flags carry no media fields", { concurrency: false }, () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llmproxy-token-media-none-"));
  const store = createTokenStore({ filePath: path.join(tempRoot, "copilot-token.json") });
  store.saveProvider("p", { access_token: "t", token_type: "api_key", scope: "api_key", provider: "groq", auth_type: "api_key", default_model: "m" }, { name: "P" });
  const p = store.getProvider("p");
  for (const key of ["image", "video", "image_model", "video_model"]) assert.equal(p[key], undefined);
});
