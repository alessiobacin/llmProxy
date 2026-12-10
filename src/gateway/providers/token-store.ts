// V11 token store — local provider token/credential registry.
// This is a legacy compatibility module. Provider credentials should
// eventually be governed by auth-gateway and runtime injection.
// File persistence is injected for testability and future replacement.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const providerGroups: any = require("../../../provider-groups");

const DEFAULT_PROVIDER_ID = "default";
const DEFAULT_PROVIDER_NAME = "Default GitHub Copilot";

interface ProviderToken {
  id: string;
  name: string;
  provider: string;
  auth_type: string;
  access_token: string;
  token_type: string;
  scope: string;
  default_model: string;
  endpoint_variant: string;
  custom_endpoint?: string;
  custom_protocol?: string;
  coding_score?: number;
  vision?: boolean;
  free_model?: boolean;
  image?: boolean;
  video?: boolean;
  image_model?: string;
  video_model?: string;
  proxy_url?: string;
  proxy_api_key?: string;
  proxy_rotation?: boolean;
  proxy_order?: string[];
  group?: string;
  created_at: number;
  updated_at: number;
}

interface ProviderRegistry {
  version: number;
  providers: ProviderToken[];
  order: string[];
}

interface TokenStore {
  filePath: string;
  load: () => ProviderToken | null;
  save: (data: Record<string, unknown>) => ProviderToken;
  clear: () => void;
  listProviders: () => ProviderToken[];
  getProvider: (providerId: string) => ProviderToken | null;
  saveProvider: (providerId: string, data: Record<string, unknown>, metadata?: { name?: string }) => ProviderToken;
  setProviderOrder: (providerIds: string[]) => ProviderToken[];
  moveProvider: (providerId: string, position: number) => ProviderToken[];
  clearProvider: (providerId: string) => ProviderToken[] | null;
  renameProvider: (providerId: string, nextName: string) => ProviderToken;
  updateProvider: (providerId: string, patch: Partial<Pick<ProviderToken, "name" | "vision" | "free_model" | "group" | "image" | "video" | "image_model" | "video_model">> & { group?: string | null }) => ProviderToken;
  getAccessToken: (providerId?: string) => string | null;
  getProviderOrder: () => string[];
}

interface FilePersistence {
  read: () => string | null;
  write: (data: string) => void;
  remove: () => void;
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const nodeCrypto = require("node:crypto") as typeof import("node:crypto");

const ENC_PREFIX = "enc.v1:";

function deriveKey(secret: string | null): Buffer | null {
  if (!secret) return null;
  return nodeCrypto.createHash("sha256").update(String(secret)).digest();
}

function encryptValue(plain: string, secret: string | null): string {
  const key = deriveKey(secret);
  if (!key) return plain;
  const iv = nodeCrypto.randomBytes(12);
  const cipher = nodeCrypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ENC_PREFIX + Buffer.concat([iv, tag, enc]).toString("base64");
}

function decryptValue(value: string, secret: string | null): string {
  if (typeof value !== "string" || !value.startsWith(ENC_PREFIX)) return value;
  const key = deriveKey(secret);
  if (!key) return value;
  const raw = Buffer.from(value.slice(ENC_PREFIX.length), "base64");
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const data = raw.subarray(28);
  const decipher = nodeCrypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

function makeFilePersistence(filePath: string): FilePersistence {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs");
  return {
    read() {
      try {
        if (!fs.existsSync(filePath)) return null;
        return fs.readFileSync(filePath, "utf8");
      } catch {
        return null;
      }
    },
    write(data: string) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const path = require("node:path");
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, data);
    },
    remove() {
      try {
        fs.rmSync(filePath, { force: true });
      } catch {
        // ignore
      }
    },
  };
}

function normalizeProviderId(providerId: unknown): string {
  return String(providerId ?? "").trim();
}

function resolveLegacyAccessToken(provider: Record<string, unknown> | null | undefined): string {
  const directToken = String(provider?.access_token ?? "").trim();
  if (directToken) return directToken;

  const legacyApiKey = String(provider?.api_key ?? "").trim();
  if (legacyApiKey) return legacyApiKey;

  const credentials = provider?.credentials;
  if (credentials && typeof credentials === "object") {
    const nestedToken = String((credentials as Record<string, unknown>).access_token ?? "").trim();
    if (nestedToken) return nestedToken;
    const nestedApiKey = String((credentials as Record<string, unknown>).api_key ?? "").trim();
    if (nestedApiKey) return nestedApiKey;
  }

  return "";
}

function normalizeProvider(provider: Record<string, unknown> | null | undefined, index?: number): ProviderToken {
  const idx = index ?? 0;
  const id = normalizeProviderId(provider?.id) || `${DEFAULT_PROVIDER_ID}-${idx + 1}`;
  const providerKind = String(provider?.provider ?? provider?.kind ?? "copilot").toLowerCase();
  const authType = String(provider?.auth_type ?? (providerKind === "copilot" ? "oauth" : "api_key")).toLowerCase();
  const token: ProviderToken = {
    id,
    name: String(provider?.name ?? (id === DEFAULT_PROVIDER_ID ? DEFAULT_PROVIDER_NAME : id)),
    provider: providerKind,
    auth_type: authType,
    access_token: resolveLegacyAccessToken(provider),
    token_type: String(provider?.token_type ?? (authType === "api_key" ? "api_key" : "bearer")),
    scope: String(provider?.scope ?? "read:user"),
    default_model: provider?.default_model ? String(provider.default_model).trim() : "",
    endpoint_variant: provider?.endpoint_variant ? String(provider.endpoint_variant).trim() : "",
    created_at: Number(provider?.created_at) || Date.now(),
    updated_at: Number(provider?.updated_at) || Date.now(),
  };
  if (provider?.vision === true || provider?.vision === false) {
    token.vision = provider.vision;
  }
  if (provider?.free_model === true || provider?.free_model === false) {
    token.free_model = provider.free_model;
  }
  if (provider?.image === true || provider?.image === false) {
    token.image = provider.image;
  }
  if (provider?.video === true || provider?.video === false) {
    token.video = provider.video;
  }
  if (provider?.image_model) {
    token.image_model = String(provider.image_model).trim();
  }
  if (provider?.custom_endpoint) {
    token.custom_endpoint = String(provider.custom_endpoint).trim();
  }
  if (provider?.custom_protocol) {
    token.custom_protocol = String(provider.custom_protocol).trim().toLowerCase();
  }
  if (provider?.video_model) {
    token.video_model = String(provider.video_model).trim();
  }
  if (provider?.proxy_url) {
    token.proxy_url = String(provider.proxy_url).trim();
  }
  if (provider?.proxy_api_key) {
    token.proxy_api_key = String(provider.proxy_api_key).trim();
  }
  if (provider?.proxy_rotation === true || provider?.proxy_rotation === false) {
    token.proxy_rotation = provider.proxy_rotation;
  }
  if (Array.isArray(provider?.proxy_order)) {
    token.proxy_order = provider.proxy_order
      .map((entry) => String(entry || "").trim())
      .filter((entry) => entry.length > 0);
  }
  const group = providerGroups.normalizeGroupName(provider?.group);
  if (group) {
    token.group = group;
  }
  if (typeof provider?.coding_score === "number" && Number.isFinite(provider.coding_score)) {
    token.coding_score = provider.coding_score;
  }
  return token;
}

function normalizeRegistry(data: Record<string, unknown> | null): ProviderRegistry {
  if (data?.access_token) {
    const provider = normalizeProvider({ ...data, id: DEFAULT_PROVIDER_ID, name: DEFAULT_PROVIDER_NAME });
    return { version: 2, providers: [provider], order: [provider.id] };
  }

  const rawProviders = Array.isArray(data?.providers) ? data.providers as Record<string, unknown>[] : [];
  const providers: ProviderToken[] = [];
  const providerMap = new Map<string, ProviderToken>();

  rawProviders.forEach((provider, index) => {
    const normalized = normalizeProvider(provider, index);
    if (!normalized.access_token) return;
    providerMap.set(normalized.id, normalized);
  });

  const rawOrder: string[] = Array.isArray(data?.order)
    ? (data.order as unknown[]).map((id) => normalizeProviderId(id)).filter((id) => id.length > 0)
    : [];
  const orderedIds: string[] = [];
  for (const id of rawOrder) {
    if (providerMap.has(id) && !orderedIds.includes(id)) orderedIds.push(id);
  }
  for (const id of providerMap.keys()) {
    if (!orderedIds.includes(id)) orderedIds.push(id);
  }
  for (const id of orderedIds) {
    providers.push(providerMap.get(id)!);
  }

  return {
    version: 2,
    providers,
    order: providers.map((p) => p.id),
  };
}

function createTokenStore(options: { filePath?: string; persistence?: FilePersistence; secret?: string | null } = {}): TokenStore {
  const persistence = options.persistence || makeFilePersistence(options.filePath || "copilot-token.json");
  const filePath = options.filePath || "copilot-token.json";
  const secret = options.secret || null;

  function encryptProviderSecrets(registry: ProviderRegistry): ProviderRegistry {
    return {
      ...registry,
      providers: registry.providers.map((p) => ({
        ...p,
        access_token: encryptValue(p.access_token, secret),
        ...(p.proxy_api_key ? { proxy_api_key: encryptValue(p.proxy_api_key, secret) } : {}),
      })),
    };
  }

  function decryptProviderSecrets(registry: ProviderRegistry): ProviderRegistry {
    return {
      ...registry,
      providers: registry.providers.map((p) => ({
        ...p,
        access_token: decryptValue(p.access_token, secret),
        ...(p.proxy_api_key ? { proxy_api_key: decryptValue(p.proxy_api_key, secret) } : {}),
      })),
    };
  }

  function persistRegistry(registry: ProviderRegistry): ProviderRegistry {
    persistence.write(JSON.stringify(encryptProviderSecrets(registry), null, 2));
    return registry;
  }

  function loadRegistry(): ProviderRegistry {
    const raw = persistence.read();
    if (!raw) return normalizeRegistry(null);
    try {
      return decryptProviderSecrets(normalizeRegistry(JSON.parse(raw)));
    } catch {
      return normalizeRegistry(null);
    }
  }

  function load(): ProviderToken | null {
    return listProviders()[0] || null;
  }

  function save(data: Record<string, unknown>): ProviderToken {
    return saveProvider(DEFAULT_PROVIDER_ID, data, { name: DEFAULT_PROVIDER_NAME });
  }

  function clear(): void {
    persistence.remove();
  }

  function listProviders(): ProviderToken[] {
    return loadRegistry().providers;
  }

  function getProvider(providerId: string): ProviderToken | null {
    const targetId = normalizeProviderId(providerId);
    return listProviders().find((p) => p.id === targetId) || null;
  }

  function saveProvider(providerId: string, data: Record<string, unknown>, metadata: { name?: string } = {}): ProviderToken {
    const targetId = normalizeProviderId(providerId);
    if (!targetId) throw new Error("Provider id richiesto");

    const registry = loadRegistry();
    const existing = registry.providers.find((p) => p.id === targetId) || null;
    const nextProvider = normalizeProvider({
      ...existing,
      ...data,
      id: targetId,
      name: metadata.name || existing?.name || (targetId === DEFAULT_PROVIDER_ID ? DEFAULT_PROVIDER_NAME : targetId),
      created_at: existing?.created_at || data?.created_at || Date.now(),
      updated_at: Date.now(),
    });

    registry.providers = registry.providers.filter((p) => p.id !== targetId);
    registry.providers.push(nextProvider);
    if (!existing) {
      registry.order = registry.order.filter((id) => id !== targetId);
      registry.order.push(targetId);
    }
    registry.providers.sort((a, b) => registry.order.indexOf(a.id) - registry.order.indexOf(b.id));
    persistRegistry(registry);
    return nextProvider;
  }

  function setProviderOrder(providerIds: string[]): ProviderToken[] {
    const registry = loadRegistry();
    const normalizedIds = Array.isArray(providerIds) ? providerIds.map(normalizeProviderId).filter((id) => id.length > 0) : [];
    const nextOrder: string[] = [];
    for (const pid of normalizedIds) {
      if (registry.providers.some((p) => p.id === pid) && !nextOrder.includes(pid)) nextOrder.push(pid);
    }
    for (const p of registry.providers) {
      if (!nextOrder.includes(p.id)) nextOrder.push(p.id);
    }
    registry.order = nextOrder;
    registry.providers.sort((a, b) => nextOrder.indexOf(a.id) - nextOrder.indexOf(b.id));
    persistRegistry(registry);
    return registry.providers;
  }

  function moveProvider(providerId: string, position: number): ProviderToken[] {
    const targetId = normalizeProviderId(providerId);
    const order = listProviders().map((p) => p.id);
    const currentIndex = order.indexOf(targetId);
    if (currentIndex === -1) throw new Error(`Provider non trovato: ${targetId}`);
    const targetIndex = Math.max(0, Math.min(order.length - 1, (Number(position) || 1) - 1));
    order.splice(currentIndex, 1);
    order.splice(targetIndex, 0, targetId);
    return setProviderOrder(order);
  }

  function clearProvider(providerId: string): ProviderToken[] | null {
    const targetId = normalizeProviderId(providerId);
    const registry = loadRegistry();
    registry.providers = registry.providers.filter((p) => p.id !== targetId);
    registry.order = registry.order.filter((id) => id !== targetId);
    if (registry.providers.length === 0) {
      clear();
      return null;
    }
    persistRegistry(registry);
    return registry.providers;
  }

  function renameProvider(providerId: string, nextName: string): ProviderToken {
    const targetId = normalizeProviderId(providerId);
    const normalizedName = String(nextName ?? "").trim();
    if (!targetId) throw new Error("Provider id richiesto");
    if (!normalizedName) throw new Error("Provider name richiesto");
    const existing = getProvider(targetId);
    if (!existing) throw new Error(`Provider non trovato: ${targetId}`);
    return saveProvider(targetId, existing as unknown as Record<string, unknown>, { name: normalizedName });
  }

  function updateProvider(
    providerId: string,
    patch: Partial<Pick<ProviderToken, "name" | "vision" | "free_model" | "proxy_rotation" | "proxy_order" | "image" | "video" | "image_model" | "video_model">> & { group?: string | null },
  ): ProviderToken {
    const targetId = normalizeProviderId(providerId);
    if (!targetId) throw new Error("Provider id richiesto");
    const existing = getProvider(targetId);
    if (!existing) throw new Error(`Provider non trovato: ${targetId}`);

    const normalizedPatch: Partial<Pick<ProviderToken, "name" | "vision" | "free_model" | "proxy_rotation" | "proxy_order" | "image" | "video" | "image_model" | "video_model">> = {};
    let groupPatch: { value: string | null } | null = null;
    if (patch && Object.prototype.hasOwnProperty.call(patch, "name")) {
      const newName = String(patch.name ?? "").trim();
      if (!newName) throw new Error("Provider name non valido");
      normalizedPatch.name = newName;
    }
    if (patch && Object.prototype.hasOwnProperty.call(patch, "vision")) {
      if (patch.vision !== true && patch.vision !== false) {
        throw new Error("--vision deve essere true oppure false");
      }
      normalizedPatch.vision = patch.vision;
    }
    if (patch && Object.prototype.hasOwnProperty.call(patch, "free_model")) {
      if (patch.free_model !== true && patch.free_model !== false) {
        throw new Error("--free-model deve essere true oppure false");
      }
      normalizedPatch.free_model = patch.free_model;
    }
    if (patch && Object.prototype.hasOwnProperty.call(patch, "image")) {
      if (patch.image !== true && patch.image !== false) {
        throw new Error("--img deve essere true oppure false");
      }
      normalizedPatch.image = patch.image;
    }
    if (patch && Object.prototype.hasOwnProperty.call(patch, "video")) {
      if (patch.video !== true && patch.video !== false) {
        throw new Error("--vid deve essere true oppure false");
      }
      normalizedPatch.video = patch.video;
    }
    if (patch && Object.prototype.hasOwnProperty.call(patch, "image_model")) {
      normalizedPatch.image_model = String(patch.image_model ?? "").trim();
    }
    if (patch && Object.prototype.hasOwnProperty.call(patch, "video_model")) {
      normalizedPatch.video_model = String(patch.video_model ?? "").trim();
    }
    if (patch && Object.prototype.hasOwnProperty.call(patch, "proxy_rotation")) {
      if (patch.proxy_rotation !== true && patch.proxy_rotation !== false) {
        throw new Error("--proxy deve essere true oppure false");
      }
      normalizedPatch.proxy_rotation = patch.proxy_rotation;
    }
    if (patch && Object.prototype.hasOwnProperty.call(patch, "proxy_order")) {
      if (!Array.isArray(patch.proxy_order)) {
        throw new Error("--proxy-order deve essere una lista");
      }
      normalizedPatch.proxy_order = patch.proxy_order
        .map((entry) => String(entry || "").trim())
        .filter((entry) => entry.length > 0);
    }

    if (patch && Object.prototype.hasOwnProperty.call(patch, "group")) {
      const rawGroup = patch.group === null || patch.group === undefined ? "" : String(patch.group).trim();
      if (!rawGroup) {
        groupPatch = { value: null };
      } else {
        const normalizedGroup = providerGroups.normalizeGroupName(rawGroup);
        if (!normalizedGroup || normalizedGroup.startsWith(providerGroups.GROUP_PREFIX)) {
          throw new Error(`Nome gruppo non valido: '${rawGroup}'`);
        }
        groupPatch = { value: normalizedGroup };
      }
    }

    if (Object.keys(normalizedPatch).length === 0 && !groupPatch) {
      return existing;
    }

    const registry = loadRegistry();
    const idx = registry.providers.findIndex((p) => p.id === targetId);
    if (idx >= 0) {
      const merged: ProviderToken = { ...registry.providers[idx]! };
      if (normalizedPatch.vision !== undefined) merged.vision = normalizedPatch.vision;
      if (normalizedPatch.free_model !== undefined) merged.free_model = normalizedPatch.free_model;
      if (normalizedPatch.image !== undefined) merged.image = normalizedPatch.image;
      if (normalizedPatch.video !== undefined) merged.video = normalizedPatch.video;
      if (normalizedPatch.image_model !== undefined) {
        if (normalizedPatch.image_model) merged.image_model = normalizedPatch.image_model;
        else delete merged.image_model;
      }
      if (normalizedPatch.video_model !== undefined) {
        if (normalizedPatch.video_model) merged.video_model = normalizedPatch.video_model;
        else delete merged.video_model;
      }
      if (normalizedPatch.proxy_rotation !== undefined) merged.proxy_rotation = normalizedPatch.proxy_rotation;
      if (normalizedPatch.proxy_order !== undefined) merged.proxy_order = normalizedPatch.proxy_order;
      if (normalizedPatch.name) merged.name = normalizedPatch.name;
      if (groupPatch) {
        if (groupPatch.value === null) delete merged.group;
        else merged.group = groupPatch.value;
      }
      registry.providers[idx] = merged;
      persistRegistry(registry);
      return registry.providers[idx]!;
    }

    return saveProvider(targetId, existing as unknown as Record<string, unknown>, {
      name: normalizedPatch.name || existing.name,
    });
  }

  function getAccessToken(providerId?: string): string | null {
    if (providerId) return getProvider(providerId)?.access_token || null;
    return listProviders()[0]?.access_token || null;
  }

  function getProviderOrder(): string[] {
    return loadRegistry().order;
  }

  return {
    filePath,
    load,
    save,
    clear,
    listProviders,
    getProvider,
    saveProvider,
    setProviderOrder,
    moveProvider,
    clearProvider,
    renameProvider,
    updateProvider,
    getAccessToken,
    getProviderOrder,
  };
}

export { createTokenStore };
export type { TokenStore, ProviderToken };
