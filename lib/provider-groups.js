"use strict";

/**
 * Model groups ("categorie di LLM").
 *
 * A group collects every configured account (provider instance) that serves the
 * same LLM, so a client can pick "the Meta 1.3 group" and llmProxy spreads the
 * traffic over all those accounts (see provider-load-balancer.js).
 *
 *  - Automatic groups: accounts whose default model is identical (two or more).
 *  - Explicit groups: accounts tagged with `group` (provider:update --group).
 *    An explicit tag wins over the model-derived group and is listed even with
 *    a single account.
 *
 * Selection label used by clients: `group:<name>`.
 */

const GROUP_PREFIX = "group:";

function normalizeGroupName(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9._:/-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
}

function isUsableProvider(provider) {
  return Boolean(provider && String(provider.access_token || "").trim() && !provider.disabled);
}

function explicitGroupName(provider) {
  return normalizeGroupName(provider?.group);
}

function providerGroupName(provider) {
  return explicitGroupName(provider) || normalizeGroupName(provider?.default_model);
}

function listProviderGroups(providers, options = {}) {
  const list = Array.isArray(providers) ? providers : [];
  const order = Array.isArray(options.order) ? options.order.map((id) => String(id || "").trim()) : [];
  const groups = new Map();

  list.forEach((provider, index) => {
    if (!isUsableProvider(provider)) return;
    const name = providerGroupName(provider);
    if (!name) return;
    let group = groups.get(name);
    if (!group) {
      group = { name, explicit: false, members: [], models: [] };
      groups.set(name, group);
    }
    if (explicitGroupName(provider)) group.explicit = true;
    group.members.push({ provider, index });
    const model = String(provider.default_model || "").trim();
    if (model && !group.models.includes(model)) group.models.push(model);
  });

  const rank = (id) => {
    const position = order.indexOf(String(id || "").trim());
    return position === -1 ? Number.MAX_SAFE_INTEGER : position;
  };

  return [...groups.values()]
    .filter((group) => group.explicit || group.members.length >= 2)
    .map((group) => ({
      name: group.name,
      explicit: group.explicit,
      models: group.models,
      members: group.members
        .slice()
        .sort((a, b) => rank(a.provider.id) - rank(b.provider.id) || a.index - b.index)
        .map((entry) => entry.provider),
    }))
    .sort((a, b) => b.members.length - a.members.length || a.name.localeCompare(b.name));
}

function parseGroupLabel(value) {
  const match = /^\s*group:(.*)$/i.exec(String(value ?? ""));
  if (!match) return null;
  const name = normalizeGroupName(match[1]);
  return name || null;
}

function findProviderGroup(providers, name, options = {}) {
  const wanted = normalizeGroupName(name);
  if (!wanted) return null;
  return listProviderGroups(providers, options).find((group) => group.name === wanted) || null;
}

// A bare model name ("ernie-5.5-flash", or just "ernie") behaves like the group serving that model:
// llmProxy balances across, and fails over between, the accounts that provide it. Exact group name
// first; otherwise a prefix that names exactly one group. Provider kinds and account ids are not
// models, so they keep their legacy meaning.
function resolveImplicitGroupName(providers, model, options = {}) {
  const wanted = normalizeGroupName(model);
  if (!wanted) return null;
  const list = Array.isArray(providers) ? providers : [];
  const isProviderName = list.some((provider) => {
    const kind = normalizeGroupName(provider?.provider || provider?.kind);
    return normalizeGroupName(provider?.id) === wanted || (kind && kind === wanted);
  });
  if (isProviderName) return null;
  const groups = listProviderGroups(list, options);
  const exact = groups.find((group) => group.name === wanted);
  if (exact) return exact.name;
  const byPrefix = groups.filter((group) => {
    const tail = group.name.split("/").pop();
    return tail === wanted || tail.startsWith(`${wanted}-`) || tail.startsWith(`${wanted}.`) || tail.startsWith(`${wanted}:`);
  });
  return byPrefix.length === 1 ? byPrefix[0].name : null;
}

function instanceModelId(provider) {
  const model = String(provider?.default_model || "").trim();
  const id = String(provider?.id || "").trim();
  return model && id ? `${model}@${id}` : "";
}

function formatProviderGroupsText(groups) {
  if (!Array.isArray(groups) || groups.length === 0) {
    return [
      "Nessun gruppo di LLM.",
      "Gli account che usano lo stesso modello formano un gruppo automatico (servono almeno due account).",
      "Per creare un gruppo a mano: llmproxy provider:update <id> --group <nome>",
      "",
    ].join("\n");
  }
  const lines = [`Gruppi di LLM (${groups.length}):`, ""];
  for (const group of groups) {
    const kind = group.explicit ? "manuale" : "automatico";
    lines.push(`${GROUP_PREFIX}${group.name}  [${kind} - ${group.members.length} account]`);
    lines.push(`  modello: ${group.models.join(", ") || "n/a"}`);
    lines.push(`  account: ${group.members.map((member) => member.id).join(", ")}`);
    lines.push("");
  }
  lines.push("Nel client scegli:");
  lines.push("  group:<nome>      smista tra tutti gli account del gruppo, bilanciando il carico");
  lines.push("  <modello>@<id>    usa un solo account");
  lines.push("  llmproxy          sceglie llmProxy tra tutti i provider");
  lines.push("");
  return lines.join("\n");
}

module.exports = {
  formatProviderGroupsText,
  GROUP_PREFIX,
  normalizeGroupName,
  providerGroupName,
  listProviderGroups,
  parseGroupLabel,
  findProviderGroup,
  resolveImplicitGroupName,
  instanceModelId,
};
