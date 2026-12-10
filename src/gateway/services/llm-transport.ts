// Gateway transport service — provider selection and proxy execution.
// Wraps the existing JS copilot-proxy.js behind a typed seam.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const copilotProxy: any = require("../../../copilot-proxy");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const providerRegistryModule: any = require("../../../provider-registry");

const proxyAnthropicRequest = copilotProxy.proxyAnthropicRequest;
const API_KEY_PROVIDER_CONFIGS = copilotProxy.API_KEY_PROVIDER_CONFIGS;
const SUPPORTED_PROVIDERS = providerRegistryModule.SUPPORTED_PROVIDERS;

const IMPLEMENTED_API_KEY_PROVIDERS = new Set<string>(Object.keys(API_KEY_PROVIDER_CONFIGS));

// ---------- types ----------

interface HierarchyContext {
  master_company: string | null;
  tenant_id: string | null;
  agency_id: string | null;
  client_id: string | null;
  project_id: string | null;
  user_id: string | null;
  master_user_id: string | null;
  tenant_user_id: string | null;
  client_user_id: string | null;
  project_user_id: string | null;
  roles: string[];
  scope_type: string;
  scope_id: string;
}

interface ProviderSelection {
  provider: string;
  defaultModel: string | null;
  source: string;
  providerCandidates?: Record<string, unknown>[];
}

interface LocalProviderEntry {
  id?: string;
  provider?: string;
  default_model?: string;
  access_token?: string;
  custom_endpoint?: string;
  custom_protocol?: string;
  auth_type?: string;
  token_type?: string;
  scope?: string;
  endpoint_variant?: string;
  vision?: boolean;
  free_model?: boolean;
  proxy_rotation?: boolean;
  max_concurrent?: number;
  proxy_order?: string[];
  proxy_url?: string;
  proxy_api_key?: string;
  name?: string;
  disabled?: boolean;
}

interface ProviderSelectionError {
  error: {
    status: number;
    body: {
      code: string;
      message: string;
      trace_id: string | null;
    };
  };
}

interface MeteringContext {
  caller_module: string | null;
  operation_id: string | null;
  request_purpose: string | null;
  cost_accounting_required: boolean;
  custom_dimensions: Record<string, unknown> | null;
}

interface GatewayRequestParams {
  anthropicBody: Record<string, unknown>;
  req: unknown;
  res: unknown;
  requestId: string;
  traceId: string | null;
  hierarchyContext: HierarchyContext | null;
  meteringContext: MeteringContext | null;
  meteringSink: unknown;
  eventBusSink: unknown;
  provider: string;
  projectName: string | null;
  configuredModel: string | null;
  inlineInferenceInfo?: boolean | null;
  tokenStore: unknown;
  logger: unknown;
  fetchFn: typeof fetch;
  endpointPreferences: unknown;
  availableModels: string[];
  providerCandidates?: Record<string, unknown>[] | null;
  preferRequestedModel?: boolean;
  proxyRegistryFile?: string;
  loadBalancer?: unknown;
}

// ---------- provider selection ----------

/**
 * Extract an explicit provider from a `model@provider` label, e.g.
 * "deepseek-v4-flash-free@opencode-bacin" -> { model, provider }.
 * Returns provider === null when no `@provider` suffix is present.
 */
function normalizeProviderAlias(value: string): string {
  return value === "openrouter-openai" ? "openrouter" : value;
}

function parseProviderModelAtLabel(value: unknown): { model: string; provider: string | null } {
  const raw = String(value || "").trim();
  const atIndex = raw.lastIndexOf("@");
  if (atIndex < 0) {
    return { model: raw, provider: null };
  }
  return {
    model: raw.slice(0, atIndex).trim(),
    provider: normalizeProviderAlias(raw.slice(atIndex + 1).trim()),
  };
}

/**
 * Normalizes a stored provider entry into the candidate shape the proxy loop
 * consumes (credentials, default model and per-account limits).
 */
function toProviderCandidate(p: LocalProviderEntry): Record<string, unknown> {
  return {
    id: p.id || p.provider || "unknown",
    name: String(p.name || p.provider || "unknown"),
    provider: String(p.provider || "copilot"),
    access_token: String(p.access_token || ""),
    auth_type: String(p.auth_type || (p.provider === "copilot" ? "oauth" : "api_key")),
    token_type: String(p.token_type || (p.provider === "copilot" ? "bearer" : "api_key")),
    scope: String(p.scope || (p.provider === "copilot" ? "read:user" : "api_key")),
    default_model: p.default_model || "",
    endpoint_variant: String(p.endpoint_variant || ""),
    ...(p.custom_endpoint ? { custom_endpoint: String(p.custom_endpoint) } : {}),
    ...(p.custom_protocol ? { custom_protocol: String(p.custom_protocol) } : {}),
    ...(p.vision === true || p.vision === false ? { vision: p.vision } : {}),
    ...(p.free_model === true || p.free_model === false ? { free_model: p.free_model } : {}),
    ...(p.proxy_rotation === true || p.proxy_rotation === false ? { proxy_rotation: p.proxy_rotation } : {}),
    ...(typeof p.max_concurrent === "number" ? { max_concurrent: p.max_concurrent } : {}),
    ...(p.proxy_url ? { proxy_url: String(p.proxy_url) } : {}),
    ...(p.proxy_api_key ? { proxy_api_key: String(p.proxy_api_key) } : {}),
  };
}

function resolveProviderSelection({
  requestedProvider,
  requestedModel,
  hierarchyContext,
  traceId,
  tokenStore,
  providerRegistry,
}: {
  requestedProvider: string;
  requestedModel?: string | null;
  hierarchyContext: HierarchyContext | null;
  traceId: string | null;
  tokenStore: unknown;
  providerRegistry: unknown;
}): ProviderSelection | ProviderSelectionError {
  const provider = requestedProvider && requestedProvider !== "auto" ? requestedProvider : null;
  const canonicalProvider = provider ? normalizeProviderAlias(provider) : null;
  const localTokenStore = tokenStore as {
    getProvider?: (id: string) => LocalProviderEntry | null;
    listProviders?: () => LocalProviderEntry[];
    getProviderOrder?: () => string[];
  };

  if (provider) {
    const exactLocalProvider = localTokenStore.getProvider?.(provider) || (canonicalProvider ? localTokenStore.getProvider?.(canonicalProvider) : null);
    if (exactLocalProvider?.access_token) {
      return {
        provider,
        defaultModel: requestedModel && requestedModel.trim() ? requestedModel.trim() : (exactLocalProvider.default_model || null),
        source: "local",
        providerCandidates: [{
          id: exactLocalProvider.id || provider,
          name: String(exactLocalProvider.name || exactLocalProvider.provider || provider),
          provider: String(exactLocalProvider.provider || provider),
          access_token: String(exactLocalProvider.access_token || ""),
          auth_type: String(exactLocalProvider.auth_type || (exactLocalProvider.provider === "copilot" ? "oauth" : "api_key")),
          token_type: String(exactLocalProvider.token_type || (exactLocalProvider.provider === "copilot" ? "bearer" : "api_key")),
          scope: String(exactLocalProvider.scope || (exactLocalProvider.provider === "copilot" ? "read:user" : "api_key")),
          default_model: exactLocalProvider.default_model || "",
          endpoint_variant: String(exactLocalProvider.endpoint_variant || ""),
          ...(exactLocalProvider.custom_endpoint ? { custom_endpoint: String(exactLocalProvider.custom_endpoint) } : {}),
          ...(exactLocalProvider.custom_protocol ? { custom_protocol: String(exactLocalProvider.custom_protocol) } : {}),
          ...(exactLocalProvider.vision === true || exactLocalProvider.vision === false ? { vision: exactLocalProvider.vision } : {}),
          ...(exactLocalProvider.free_model === true || exactLocalProvider.free_model === false ? { free_model: exactLocalProvider.free_model } : {}),
          ...(exactLocalProvider.proxy_rotation === true || exactLocalProvider.proxy_rotation === false ? { proxy_rotation: exactLocalProvider.proxy_rotation } : {}),
          ...(typeof exactLocalProvider.max_concurrent === "number" ? { max_concurrent: exactLocalProvider.max_concurrent } : {}),
          ...(Array.isArray(exactLocalProvider.proxy_order) ? { proxy_order: exactLocalProvider.proxy_order.map((entry) => String(entry || "").trim()).filter((entry) => entry.length > 0) } : {}),
          ...(exactLocalProvider.proxy_url ? { proxy_url: String(exactLocalProvider.proxy_url) } : {}),
          ...(exactLocalProvider.proxy_api_key ? { proxy_api_key: String(exactLocalProvider.proxy_api_key) } : {}),
        }],
      };
    }
  }

  if (provider && !SUPPORTED_PROVIDERS.includes(canonicalProvider || provider)) {
    const localProvider = localTokenStore.getProvider?.(provider) || (canonicalProvider ? localTokenStore.getProvider?.(canonicalProvider) : null);
    if (!localProvider) {
      return {
        error: {
          status: 400,
          body: {
            code: "UNSUPPORTED_PROVIDER",
            message: `unknown provider: ${provider}`,
            trace_id: traceId,
          },
        },
      };
    }
    return {
      provider,
      defaultModel: requestedModel && requestedModel.trim() ? requestedModel.trim() : (localProvider.default_model || null),
      source: "local",
    };
  }

  const resolved = (providerRegistry as {
    resolveCandidates: (hc: HierarchyContext | null, req: string) => Array<{
      provider: string;
      default_model?: string;
      credentials?: Record<string, string>;
      metadata?: Record<string, unknown>;
      priority?: number;
    }>;
  }).resolveCandidates(hierarchyContext, requestedProvider);

  if (resolved.length > 0) {
    const implementedCandidates = resolved.filter((entry) => entry.provider === "copilot" || IMPLEMENTED_API_KEY_PROVIDERS.has(entry.provider));
    const firstCandidate = implementedCandidates[0];
    if (!firstCandidate) {
      return {
        error: {
          status: 501,
          body: {
            code: "PROVIDER_NOT_IMPLEMENTED",
            message: `provider adapter not implemented yet: ${resolved[0]!.provider}`,
            trace_id: traceId,
          },
        },
      };
    }
    return {
      provider: provider && provider !== "auto" ? firstCandidate.provider : "auto",
      defaultModel: requestedModel && requestedModel.trim() ? requestedModel.trim() : (firstCandidate.default_model || null),
      source: "registry",
      providerCandidates: implementedCandidates.map((entry) => {
        const authType = String(entry.metadata?.auth_type || (entry.provider === "copilot" ? "oauth" : "api_key"));
        return {
          id: String((entry as { id?: string }).id || entry.provider),
          name: String(entry.metadata?.name || entry.provider),
          provider: entry.provider,
          access_token: String(entry.credentials?.access_token || entry.credentials?.api_key || ""),
          auth_type: authType,
          token_type: String(entry.metadata?.token_type || (authType === "api_key" ? "api_key" : "bearer")),
          scope: String(entry.metadata?.scope || (authType === "api_key" ? "api_key" : "read:user")),
          default_model: entry.default_model || "",
          endpoint_variant: entry.metadata?.endpoint_variant ? String(entry.metadata.endpoint_variant) : "",
          ...(entry.metadata?.vision === true || entry.metadata?.vision === false ? { vision: entry.metadata.vision } : {}),
          ...(entry.metadata?.free_model === true || entry.metadata?.free_model === false ? { free_model: entry.metadata.free_model } : {}),
          ...(entry.metadata?.proxy_url ? { proxy_url: String(entry.metadata.proxy_url) } : {}),
          ...(entry.metadata?.proxy_api_key ? { proxy_api_key: String(entry.metadata.proxy_api_key) } : {}),
        };
      }),
    };
  }

  if (provider && provider !== "copilot" && !IMPLEMENTED_API_KEY_PROVIDERS.has(provider)) {
    return {
      error: {
        status: 501,
        body: {
          code: "PROVIDER_NOT_IMPLEMENTED",
          message: `provider adapter not implemented yet: ${provider}`,
          trace_id: traceId,
        },
      },
    };
  }

  // Fallback: use token store providers when registry is empty
  const tokenStoreProviders = localTokenStore.listProviders?.();
  if (Array.isArray(tokenStoreProviders) && tokenStoreProviders.length > 0) {
    const validProviders = tokenStoreProviders.filter((p) => p && p.access_token && !p.disabled);
    if (validProviders.length > 0) {
      // Sort by registry order (user-defined priority) before picking first
      const providerOrder = localTokenStore.getProviderOrder?.() ?? [];
      if (providerOrder.length > 0) {
        validProviders.sort((a, b) => {
          const aId = a.id || "";
          const bId = b.id || "";
          const aIdx = providerOrder.indexOf(aId);
          const bIdx = providerOrder.indexOf(bId);
          const aPos = aIdx === -1 ? Number.MAX_SAFE_INTEGER : aIdx;
          const bPos = bIdx === -1 ? Number.MAX_SAFE_INTEGER : bIdx;
          return aPos - bPos;
        });
      }
      return {
        provider: provider && provider !== "auto" ? provider : "auto",
        // Deliberately no top-level defaultModel here: when the caller did not
        // ask for a specific model, pinning the FIRST provider's default model
        // onto the whole request (app.js modelOverride) would force every
        // fallback provider to try that model before its own default. The
        // per-provider default_model in providerCandidates is what the retry
        // loop uses.
        defaultModel: requestedModel && requestedModel.trim() ? requestedModel.trim() : null,
        source: "token-store",
        providerCandidates: validProviders.map((p) => toProviderCandidate(p)),
      };
    }
  }

  return {
    provider: provider && provider !== "auto" ? provider : "copilot",
    defaultModel: null,
    source: "default",
  };
}

// ---------- proxy execution ----------

async function executeGatewayRequest(params: GatewayRequestParams): Promise<void> {
  await proxyAnthropicRequest({
    anthropicBody: params.anthropicBody,
    req: params.req,
    res: params.res,
    requestId: params.requestId,
    traceId: params.traceId,
    hierarchyContext: params.hierarchyContext,
    meteringContext: params.meteringContext,
    meteringSink: params.meteringSink,
    eventBusSink: params.eventBusSink,
    provider: params.provider,
    projectName: params.projectName,
    configuredModel: params.configuredModel,
    inlineInferenceInfo: params.inlineInferenceInfo,
    tokenStore: params.tokenStore,
    logger: params.logger,
    fetchFn: params.fetchFn,
    endpointPreferences: params.endpointPreferences,
    availableModels: params.availableModels,
    providerCandidates: params.providerCandidates,
    preferRequestedModel: params.preferRequestedModel,
    proxyRegistryFile: params.proxyRegistryFile,
    loadBalancer: params.loadBalancer,
    });
}

export {
  toProviderCandidate,
  parseProviderModelAtLabel,
  resolveProviderSelection,
  executeGatewayRequest,
  SUPPORTED_PROVIDERS,
  IMPLEMENTED_API_KEY_PROVIDERS,
};

export type {
  HierarchyContext,
  MeteringContext,
  ProviderSelection,
  ProviderSelectionError,
  GatewayRequestParams,
};
