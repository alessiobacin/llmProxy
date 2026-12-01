"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  GROUP_PREFIX,
  normalizeGroupName,
  providerGroupName,
  listProviderGroups,
  parseGroupLabel,
  findProviderGroup,
  instanceModelId,
} = require("../lib/provider-groups");

const meta = (n) => ({ id: `opencode-go-m${n}`, provider: "opencode-go", name: `Meta ${n}`, default_model: "muse-spark-1.3-contributor", access_token: `t-m${n}` });
const ds = (n) => ({ id: `opencode-go-d${n}`, provider: "opencode-go", name: `DS ${n}`, default_model: "deepseek-v4.1-flash", access_token: `t-d${n}` });

test("normalizeGroupName lowercases, trims and replaces spaces and unsafe characters", () => {
  assert.equal(normalizeGroupName("  Meta 1.3 Contributor "), "meta-1.3-contributor");
  assert.equal(normalizeGroupName("Muse_Spark@1.3!"), "muse_spark-1.3");
  assert.equal(normalizeGroupName("tencent/hy3:free"), "tencent/hy3:free");
  assert.equal(normalizeGroupName(""), "");
  assert.equal(normalizeGroupName(null), "");
  assert.equal(normalizeGroupName(undefined), "");
});

test("providerGroupName prefers the explicit group, else the default model", () => {
  assert.equal(providerGroupName({ ...meta(1), group: "Team Meta" }), "team-meta");
  assert.equal(providerGroupName(meta(1)), "muse-spark-1.3-contributor");
  assert.equal(providerGroupName({ id: "x", access_token: "t" }), "");
});

test("accounts sharing the same model form an automatic group; singletons do not", () => {
  const groups = listProviderGroups([meta(1), meta(2), meta(3), ds(1), ds(2), ds(3), ds(4), { id: "solo", provider: "groq", default_model: "llama-9", access_token: "t" }]);
  assert.deepEqual(groups.map((g) => g.name).sort(), ["deepseek-v4.1-flash", "muse-spark-1.3-contributor"]);
  const m = groups.find((g) => g.name === "muse-spark-1.3-contributor");
  assert.equal(m.members.length, 3);
  assert.equal(m.explicit, false);
  assert.deepEqual(m.models, ["muse-spark-1.3-contributor"]);
  assert.equal(groups.find((g) => g.name === "deepseek-v4.1-flash").members.length, 4);
});

test("an explicit group is listed even with a single member and overrides the model-derived one", () => {
  const providers = [{ ...meta(1), group: "veloci" }, meta(2), meta(3), { ...ds(1), group: "veloci" }];
  const groups = listProviderGroups(providers);
  const veloci = groups.find((g) => g.name === "veloci");
  assert.ok(veloci);
  assert.equal(veloci.explicit, true);
  assert.deepEqual(veloci.members.map((p) => p.id).sort(), ["opencode-go-d1", "opencode-go-m1"]);
  assert.deepEqual(veloci.models.sort(), ["deepseek-v4.1-flash", "muse-spark-1.3-contributor"]);
  // m1 left the automatic group: m2 and m3 still form it
  assert.equal(groups.find((g) => g.name === "muse-spark-1.3-contributor").members.length, 2);
  const single = listProviderGroups([{ ...meta(1), group: "solo" }]);
  assert.equal(single.length, 1);
  assert.equal(single[0].members.length, 1);
});

test("disabled providers and providers without credentials never join a group", () => {
  const groups = listProviderGroups([meta(1), meta(2), { ...meta(3), disabled: true }, { ...meta(4), access_token: "" }]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].members.length, 2);
  assert.deepEqual(listProviderGroups([meta(1), { ...meta(2), disabled: true }]), []);
});

test("members follow the configured provider order, then the input order", () => {
  const providers = [meta(1), meta(2), meta(3)];
  const ordered = listProviderGroups(providers, { order: ["opencode-go-m3", "opencode-go-m1"] })[0];
  assert.deepEqual(ordered.members.map((p) => p.id), ["opencode-go-m3", "opencode-go-m1", "opencode-go-m2"]);
  const plain = listProviderGroups(providers)[0];
  assert.deepEqual(plain.members.map((p) => p.id), ["opencode-go-m1", "opencode-go-m2", "opencode-go-m3"]);
});

test("listProviderGroups does not mutate its input", () => {
  const providers = [meta(2), meta(1)];
  const snapshot = JSON.stringify(providers);
  listProviderGroups(providers, { order: ["opencode-go-m1"] });
  assert.equal(JSON.stringify(providers), snapshot);
});

test("groups are sorted by size (largest first) and then by name", () => {
  const groups = listProviderGroups([meta(1), meta(2), ds(1), ds(2), ds(3)]);
  assert.deepEqual(groups.map((g) => g.name), ["deepseek-v4.1-flash", "muse-spark-1.3-contributor"]);
});

test("parseGroupLabel recognises group:<name> only", () => {
  assert.equal(GROUP_PREFIX, "group:");
  assert.equal(parseGroupLabel("group:muse-spark-1.3-contributor"), "muse-spark-1.3-contributor");
  assert.equal(parseGroupLabel("  GROUP:Meta 1.3 "), "meta-1.3");
  assert.equal(parseGroupLabel("group:tencent/hy3:free"), "tencent/hy3:free");
  assert.equal(parseGroupLabel("group:"), null);
  assert.equal(parseGroupLabel("deepseek:deepseek-v4-flash"), null);
  assert.equal(parseGroupLabel("opencode#x"), null);
  assert.equal(parseGroupLabel("llmproxy"), null);
  assert.equal(parseGroupLabel(""), null);
  assert.equal(parseGroupLabel(undefined), null);
});

test("findProviderGroup matches by normalized name", () => {
  const providers = [meta(1), meta(2)];
  assert.equal(findProviderGroup(providers, "MUSE-SPARK-1.3-CONTRIBUTOR").members.length, 2);
  assert.equal(findProviderGroup(providers, "nope"), null);
  assert.equal(findProviderGroup(providers, ""), null);
});

test("instanceModelId builds the model@account label the router already understands", () => {
  assert.equal(instanceModelId(meta(2)), "muse-spark-1.3-contributor@opencode-go-m2");
  assert.equal(instanceModelId({ id: "x", default_model: "" }), "");
});

test("resolveImplicitGroupName maps a bare model name (exact or unique prefix) to the group serving it", () => {
  const { resolveImplicitGroupName } = require("../lib/provider-groups");
  const p = (id, model, extra = {}) => ({ id, provider: "opencode", access_token: "x", default_model: model, ...extra });
  const providers = [
    p("e1", "ernie-5.5-flash"), p("e2", "ernie-5.5-flash"), p("e3", "ernie-5.5-flash"),
    p("d1", "deepseek-v4-pro"), p("d2", "deepseek-v4-pro"), p("f1", "deepseek-v4-flash"), p("f2", "deepseek-v4-flash"),
    p("solo", "llama-3.3-70b"),
  ];
  assert.equal(resolveImplicitGroupName(providers, "ernie-5.5-flash"), "ernie-5.5-flash");
  assert.equal(resolveImplicitGroupName(providers, "ERNIE"), "ernie-5.5-flash", "unique prefix");
  assert.equal(resolveImplicitGroupName(providers, "deepseek"), null, "two deepseek groups: ambiguous");
  assert.equal(resolveImplicitGroupName(providers, "llama"), null, "a lone account is not a group");
  assert.equal(resolveImplicitGroupName(providers, "opencode"), null, "a provider kind is not a model");
  assert.equal(resolveImplicitGroupName(providers, "e1"), null, "an account id is not a model");
  assert.equal(resolveImplicitGroupName(providers, ""), null);
  assert.equal(resolveImplicitGroupName(providers, "zzz"), null);
});
