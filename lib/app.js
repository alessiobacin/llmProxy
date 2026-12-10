const express = require("express");
const crypto = require("node:crypto");
const { createPaths, ensureRuntimeDirs } = require("./paths");
const { createTokenStore } = require("./token-store");
const { createRequestLogger, describeRequestShape } = require("./logger");
const { detectProjectContext, resolveProjectMetadata, resolveClaudeProjectSettings } = require("./project-context");
const { createCopilotEndpointPreferences } = require("./copilot-endpoint-preferences");
const { createCopilotModelCatalogStore } = require("./copilot-models");
const {
  executeGatewayRequest,
  resolveProviderSelection,
  parseProviderModelAtLabel,
  toProviderCandidate,
  IMPLEMENTED_API_KEY_PROVIDERS,
} = require("./gateway/services/llm-transport");
const {
  GROUP_PREFIX,
  listProviderGroups,
  parseGroupLabel,
  findProviderGroup,
  instanceModelId,
  formatProviderGroupsText,
  resolveImplicitGroupName,
} = require("./provider-groups");
const { resolveSupportedModel, translateRequest } = require("./openai-translate");
const { isVisionCapableModel } = require("./copilot-proxy");
const {
  parseHierarchyContext,
  validateHierarchyContextForBilling,
  parseMeteringContext,
  resolveTraceId,
  resolveMode,
  buildHierarchyContextRequiredError,
  buildHierarchyContextInvalidError,
  isAdmin,
} = require("./platform-context");
const { createJsonlMeteringSink, computeMeteringStats, readJsonlFile } = require("./metering");
const { getProviderUsageReport } = require("./provider-usage");
const { createEventBusSink } = require("./event-bus");
const { createProviderRegistry } = require("./provider-registry");
const { createProxyStore } = require("./proxy-store");
const { registerMediaRoutes } = require("./media-routes");
const { isMediaKind } = require("./media-providers");
const { createProviderLoadBalancer, createFileHealthStore, createFileSessionAffinityStore, DEFAULT_MAX_CONCURRENT, DEFAULT_QUEUE_MS, DEFAULT_FREE_MAX_CONCURRENT } = require("./provider-load-balancer");
const { createSendGridNotifier } = require("./sendgrid-notifier");
const { openAIRequestToAnthropic, anthropicResponseToOpenAI, anthropicErrorToOpenAI, createOpenAiStreamTranslator, anthropicSseWriteToOpenAiChunks } = require("./openai-format");
  const {
    responsesRequestToOpenAIChat,
    anthropicResponseToResponses,
    createResponsesStreamTranslator,
    anthropicSseWriteToResponsesEvents,
  } = require("./responses-format");
const { resolveProxyHostPort, resolveRuntimeProfile, resolveServiceUrlForProfile } = require("./runtime-env");
const { assertGlobalServicePortAccess, reapConflictingPortListeners } = require("./port-guard");
const { createProviderReordering, buildDefaultProbeFn, parseReorderingCriteria, DEFAULT_REORDERING_FILE } = require("./provider-reordering");
const path = require("node:path");


function createWritableBuffer() {
  let output = "";
  return {
    write(chunk) {
      output += String(chunk);
    },
    toString() {
      return output;
    },
  };
}

function jsonFromCliResult(cliResult, command) {
  const success = cliResult.exitCode === 0;
  const status = success ? 200 : 400;
  return {
    status,
    payload: {
      success,
      exitCode: cliResult.exitCode,
      command,
      data: {
        output: cliResult.stdout,
        error: cliResult.stderr,
      },
      timestamp: new Date().toISOString(),
    },
  };
}

function createApp(options = {}) {
  const paths = createPaths({ dataRoot: options.dataRoot, packageRoot: options.packageRoot });
  ensureRuntimeDirs(paths);
  const runtimeEnv = options.env || process.env;

  const tokenStore = options.tokenStore || createTokenStore({ filePath: paths.tokenFile, secret: runtimeEnv.LLMPROXY_SECRET || null });
  const logger = options.logger || createRequestLogger({
    logsDir: paths.logsDir,
    retentionDays: Number(runtimeEnv.LLMPROXY_LOG_RETENTION_DAYS || 7),
    maxBytes: Number(runtimeEnv.LLMPROXY_LOG_MAX_BYTES || 5 * 1024 * 1024),
    maxArchivedFiles: Number(runtimeEnv.LLMPROXY_LOG_MAX_FILES || 5),
  });
  const mode = options.mode || resolveMode(runtimeEnv);
  const sendgridNotifier = createSendGridNotifier({
    apiKey: runtimeEnv.LLMPROXY_SENDGRID_API_KEY,
    fromEmail: runtimeEnv.LLMPROXY_SENDGRID_FROM_EMAIL,
    toEmail: runtimeEnv.LLMPROXY_SENDGRID_TO_EMAIL,
    messageTypes: Object.prototype.hasOwnProperty.call(runtimeEnv, "LLMPROXY_SENDGRID_TO_MESSAGE_TYPE")
      ? runtimeEnv.LLMPROXY_SENDGRID_TO_MESSAGE_TYPE
      : undefined,
  });
  const runtimeProfile = resolveRuntimeProfile({ env: runtimeEnv, packageRoot: paths.packageRoot });
  const dbLayerUrl = String(runtimeEnv.DBLAYER_URL || (runtimeProfile === "production"
    ? "http://localhost:7001"
    : runtimeProfile === "staging"
      ? "http://localhost:6001"
      : "http://localhost:5001")).trim();
  const eventBusUrl = resolveServiceUrlForProfile(
    String(runtimeEnv.EVENTBUS_URL || (runtimeProfile === "production"
      ? "http://localhost:7048"
      : runtimeProfile === "staging"
        ? "http://localhost:6048"
        : "http://localhost:5048")).trim(),
    runtimeProfile === "production" ? "7048" : runtimeProfile === "staging" ? "6048" : "5048",
  );
  let meteringSink = options.meteringSink;
  if (!meteringSink) {
    if (mode === "platform") {
      const localFallback = createJsonlMeteringSink({ filePath: paths.meteringFile });
      const { createDbLayerSink } = require("./metering-dblayer");
      meteringSink = createDbLayerSink({
        url: dbLayerUrl,
        fallbackSink: localFallback,
        fetchFn: options.fetchFn || fetch,
        notifier: sendgridNotifier,
      });
    } else {
      meteringSink = createJsonlMeteringSink({ filePath: paths.meteringFile });
    }
  }
  const eventBusSink = options.eventBusSink || createEventBusSink({
    url: mode === "platform" ? eventBusUrl : "",
    fetchFn: options.fetchFn || fetch,
    notifier: sendgridNotifier,
  });
  const providerRegistry = options.providerRegistry || createProviderRegistry({
    filePath: paths.providerRegistryFile,
    secret: runtimeEnv.LLMPROXY_SECRET || null,
  });
  const endpointPreferences = createCopilotEndpointPreferences({ filePath: paths.endpointPreferencesFile });
  const modelCatalogStore = createCopilotModelCatalogStore({ filePath: paths.modelCatalogFile });
  const fetchFn = options.fetchFn || fetch;
  const serviceManager = options.serviceManager;
  const configuredProjectRoots = String(runtimeEnv.LLMPROXY_PROJECT_ROOTS || process.cwd())
    .split(path.delimiter)
    .map((root) => path.resolve(root.trim()))
    .filter(Boolean);
  const resolveRequestProjectPath = (value) => {
    const requested = String(value || "").trim();
    const projectPath = path.resolve(requested || process.cwd());
    if (runtimeProfile !== "production") return projectPath;
    const allowed = configuredProjectRoots.some((root) => projectPath === root || projectPath.startsWith(`${root}${path.sep}`));
    return allowed ? projectPath : null;
  };

  const app = express();
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    next();
  });
  app.use(express.json({ limit: "50mb" }));

  // Inbound API-key gate: protects llmproxy when exposed beyond loopback.
  // Production fails closed when the key is missing; health/logout stay open.
  const inboundApiKey = String(runtimeEnv.LLMPROXY_API_KEY || "").trim();
  const requiresInboundApiKey = Boolean(inboundApiKey) || runtimeProfile === "production";
  if (requiresInboundApiKey) {
    const PUBLIC_PATHS = new Set(["/health", "/auth/logout", "/v1/llm/health", "/v1/models"]);
    app.use((req, res, next) => {
      // /v1/models (+ single-model lookup) stays public per OpenAI convention:
      // client apps fetch the model catalog without credentials.
      const isPublicPath = PUBLIC_PATHS.has(req.path) || req.path.startsWith("/v1/models/");
      if (isPublicPath) return next();
      if (!inboundApiKey) {
        return res.status(503).json({ error: "SERVICE_MISCONFIGURED", message: "LLMPROXY_API_KEY non configurata." });
      }
      const bearer = String(req.headers.authorization || req.headers.Authorization || "").trim();
      const headerKey = String(req.headers["x-api-key"] || req.headers["X-API-Key"] || "").trim();
      const provided = bearer.toLowerCase().startsWith("bearer ") ? bearer.slice(7).trim() : headerKey;
      if (provided && provided === inboundApiKey) return next();
      return res.status(401).json({ error: "UNAUTHORIZED", message: "API key mancante o non valida." });
    });
  }

  // Mutable sink references for hot-reload
  const sinkRefs = { meteringSink, eventBusSink, sendgridNotifier };
  app.locals.sinkRefs = sinkRefs;
  app.locals.paths = paths;
  app.locals.tokenStore = tokenStore;
  app.locals.providerReordering = null;
  const providerLoadBalancer = createProviderLoadBalancer.fromEnv(runtimeEnv, {
    persistence: paths.providerHealthFile ? createFileHealthStore(paths.providerHealthFile) : null,
    sessionPersistence: paths.providerHealthFile ? createFileSessionAffinityStore(`${paths.providerHealthFile}.sessions`) : null,
    onProviderExhausted: ({ providerId, error, cooldownMs }) => {
      const [provider, account] = String(providerId || "").split(":");
      return sinkRefs.sendgridNotifier.notifyProviderCreditExhausted({
        provider,
        account: account || "",
        reason: error,
        cooldownMs,
        providers: app.locals.providerLoadBalancer.snapshot(),
      });
    },
  });
  app.locals.providerLoadBalancer = providerLoadBalancer;
  // Image / video generation (OpenAI-standard endpoints + Anthropic Messages for media models).
  const mediaRoutes = registerMediaRoutes(app, { tokenStore, fetchFn, loadBalancer: providerLoadBalancer, env: runtimeEnv });
  const LOAD_BALANCER_KEYS = {
    LLMPROXY_PROVIDER_MAX_CONCURRENT: { field: "maxConcurrent", fallback: DEFAULT_MAX_CONCURRENT },
    LLMPROXY_PROVIDER_FREE_MAX_CONCURRENT: { field: "freeMaxConcurrent", fallback: DEFAULT_FREE_MAX_CONCURRENT },
    LLMPROXY_PROVIDER_QUEUE_MS: { field: "queueMs", fallback: DEFAULT_QUEUE_MS },
  };

  app.locals.reconfigureSinks = function (envOverrides = {}) {
    if ("DBLAYER_URL" in envOverrides) {
      const newUrl = String(envOverrides.DBLAYER_URL || "").trim();
      sinkRefs.meteringSink.close().catch(() => {});
      if (mode === "platform" && newUrl) {
        const localFallback = createJsonlMeteringSink({ filePath: paths.meteringFile });
        const { createDbLayerSink } = require("./metering-dblayer");
        sinkRefs.meteringSink = createDbLayerSink({
          url: newUrl,
          fallbackSink: localFallback,
          fetchFn,
          notifier: sinkRefs.sendgridNotifier,
        });
      } else {
        sinkRefs.meteringSink = createJsonlMeteringSink({ filePath: paths.meteringFile });
      }
    }
    if ("EVENTBUS_URL" in envOverrides) {
      const newUrl = String(envOverrides.EVENTBUS_URL || "").trim();
      sinkRefs.eventBusSink.close().catch(() => {});
      sinkRefs.eventBusSink = createEventBusSink({
        url: mode === "platform" ? newUrl : "",
        fetchFn,
        notifier: sinkRefs.sendgridNotifier,
      });
    }
    if ("LLMPROXY_SENDGRID_API_KEY" in envOverrides || "LLMPROXY_SENDGRID_FROM_EMAIL" in envOverrides || "LLMPROXY_SENDGRID_TO_EMAIL" in envOverrides || "LLMPROXY_SENDGRID_TO_MESSAGE_TYPE" in envOverrides) {
      sinkRefs.sendgridNotifier.reconfigure({
        apiKey: envOverrides.LLMPROXY_SENDGRID_API_KEY,
        fromEmail: envOverrides.LLMPROXY_SENDGRID_FROM_EMAIL,
        toEmail: envOverrides.LLMPROXY_SENDGRID_TO_EMAIL,
        messageTypes: envOverrides.LLMPROXY_SENDGRID_TO_MESSAGE_TYPE,
      });
    }
  };

  function hasConfiguredProviders() {
    if (typeof tokenStore.getAccessToken === "function" && tokenStore.getAccessToken()) {
      return true;
    }
    if (providerRegistry && typeof providerRegistry.list === "function") {
      return providerRegistry.list({}).length > 0;
    }
    return false;
  }

  function listConfiguredProviderIds() {
    const localProviders = typeof tokenStore.listProviders === "function" ? tokenStore.listProviders() : [];
    if (localProviders.length > 0) {
      return localProviders.map((provider) => provider.id);
    }
    if (providerRegistry && typeof providerRegistry.list === "function") {
      return providerRegistry.list({}).map((entry) => entry.id);
    }
    return [];
  }

  // Inject a Warning header on every response when the db-layer sink is
  // configured but currently unreachable. Clients can detect this condition
  // and surface the information to operators.
  app.use((_req, res, next) => {
    if (sinkRefs.meteringSink && typeof sinkRefs.meteringSink.isAvailable === "function") {
      const origWriteHead = res.writeHead.bind(res);
      res.writeHead = function (statusCode, statusMessageOrHeaders, headers) {
        if (!sinkRefs.meteringSink.isAvailable()) {
          res.setHeader(
            "Warning",
            '199 llmproxy "db-layer not responding, metering stored locally"',
          );
        }
        return origWriteHead(statusCode, statusMessageOrHeaders, headers);
      };
    }
    next();
  });

  async function executeCliCommand(command, options = {}) {
    const { runCli } = require("./cli");
    const stdout = createWritableBuffer();
    const stderr = createWritableBuffer();
    const argv = ["node", "llmproxy", ...command];
    const exitCode = await runCli(argv, {
      stdout,
      stderr,
      fetchFn,
      dataRoot: paths.dataRoot,
      packageRoot: paths.packageRoot,
      tokenStore,
      serviceManager,
      modelCatalogStore,
      cwd: options.cwd,
      preferLocalExecution: true,
    });

    return {
      exitCode,
      stdout: stdout.toString().trim(),
      stderr: stderr.toString().trim(),
    };
  }

  // Health endpoint — available in all modes
  app.get("/health", (_req, res) => {
    res.json({ ok: true, authenticated: hasConfiguredProviders() });
  });

  // Provider account situation (exhausted / cooling / ok). Unlike /api/*, this is also served in
  // platform mode, so it can be queried on the Docker service (see `llmp providers:health`).
  // Exhausted accounts are listed last, in the order they will be retried.
  app.get("/v1/providers/health", (_req, res) => {
    const rank = (p) => (p.exhausted ? 2 : p.cooling ? 1 : 0);
    const providers = providerLoadBalancer.snapshot().sort((a, b) => rank(a) - rank(b));
    res.json({ config: providerLoadBalancer.getConfig(), providers });
  });

  app.get("/auth/status", (_req, res) => {
    res.json({ authenticated: hasConfiguredProviders() });
  });

  // =============================================================================
  // Standalone-only route surface (not registered in platform mode)
  // Local auth, CLI/REST control plane, and backward-compat gateway routes.
  // These are not part of the canonical V11 Module 45 gateway boundary.
  // =============================================================================

  if (mode !== "platform") {

  app.post("/auth/logout", (_req, res) => {
    tokenStore.clear();
    res.json({ ok: true });
  });

  app.get("/api/version", async (_req, res) => {
    const result = await executeCliCommand(["version"]);
    const response = jsonFromCliResult(result, "version");
    response.payload.data.version = result.stdout;
    res.status(response.status).json(response.payload);
  });

  app.get("/api/help", async (req, res) => {
    const command = String(req.query.command || "").trim();
    const args = command ? ["help", command] : ["help"];
    const result = await executeCliCommand(args);
    const response = jsonFromCliResult(result, command ? `help ${command}` : "help");
    res.status(response.status).json(response.payload);
  });

  app.get("/api/setup", async (_req, res) => {
    const result = await executeCliCommand(["setup"]);
    const response = jsonFromCliResult(result, "setup");
    res.status(response.status).json(response.payload);
  });

  app.post("/api/auth/login", async (_req, res) => {
    const result = await executeCliCommand(["provider:add", "copilot"]);
    const response = jsonFromCliResult(result, "provider:add copilot");
    res.status(response.status).json(response.payload);
  });

  app.post("/api/auth/logout", async (_req, res) => {
    const result = await executeCliCommand(["logout"]);
    const response = jsonFromCliResult(result, "logout");
    res.status(response.status).json(response.payload);
  });

  app.get("/api/service/status", async (_req, res) => {
    const result = await executeCliCommand(["status"]);
    const response = jsonFromCliResult(result, "status");
    res.status(response.status).json(response.payload);
  });

  app.post("/api/service/start", async (_req, res) => {
    const result = await executeCliCommand(["service:start"]);
    const response = jsonFromCliResult(result, "service:start");
    res.status(response.status).json(response.payload);
  });

  app.post("/api/service/stop", async (_req, res) => {
    const result = await executeCliCommand(["service:stop"]);
    const response = jsonFromCliResult(result, "service:stop");
    res.status(response.status).json(response.payload);
  });

  app.post("/api/service/restart", async (_req, res) => {
    const result = await executeCliCommand(["service:restart"]);
    const response = jsonFromCliResult(result, "service:restart");
    res.status(response.status).json(response.payload);
  });

  app.post("/api/service/runtime", async (req, res) => {
    const runtime = String(req.body?.runtime || "").trim();
    const result = await executeCliCommand(["service:runtime", runtime]);
    const response = jsonFromCliResult(result, `service:runtime ${runtime}`);
    res.status(response.status).json(response.payload);
  });

  app.get("/api/logs", async (req, res) => {
    if (String(req.query.follow || "") === "true") {
      return res.status(400).json({
        success: false,
        exitCode: 1,
        command: "logs --follow",
        data: {
          output: "",
          error: "`logs --follow` non e' supportato in polling JSON. Usa l'endpoint SSE dedicato quando disponibile.",
        },
        timestamp: new Date().toISOString(),
      });
    }

    const result = await executeCliCommand(["logs"]);
    const response = jsonFromCliResult(result, "logs");
    return res.status(response.status).json(response.payload);
  });

  app.get("/api/logs/stream", async (req, res) => {
    const rawInterval = Number(req.query.intervalMs || 1000);
    const intervalMs = Number.isFinite(rawInterval) ? Math.max(200, rawInterval) : 1000;

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    let lastPayloadKey = "";
    let closed = false;

    const writeSseEvent = (eventName, payload) => {
      if (closed) return;
      res.write(`event: ${eventName}\n`);
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    const streamLogs = async () => {
      try {
        const result = await executeCliCommand(["logs"]);
        const payloadKey = `${result.stdout}\n---\n${result.stderr}`;
        if (payloadKey !== lastPayloadKey) {
          lastPayloadKey = payloadKey;
          writeSseEvent("log", {
            output: result.stdout,
            error: result.stderr,
            exitCode: result.exitCode,
            timestamp: new Date().toISOString(),
          });
        }
      } catch (error) {
        writeSseEvent("error", {
          message: error.message,
          timestamp: new Date().toISOString(),
        });
      }
    };

    writeSseEvent("ready", { intervalMs, timestamp: new Date().toISOString() });
    await streamLogs();

    const timer = setInterval(() => {
      streamLogs();
    }, intervalMs);

    req.on("close", () => {
      closed = true;
      clearInterval(timer);
    });
  });

  app.get("/api/models", async (_req, res) => {
    const result = await executeCliCommand(["models:list"]);
    const response = jsonFromCliResult(result, "models:list");
    res.status(response.status).json(response.payload);
  });

  app.get("/api/release-notes", async (req, res) => {
    const args = ["release-notes"];
    if (req.query.version) args.push("--version", String(req.query.version).trim());
    if (req.query.locale) args.push("--locale", String(req.query.locale).trim());
    const result = await executeCliCommand(args);
    const response = jsonFromCliResult(result, "release-notes");
    res.status(response.status).json(response.payload);
  });

  app.post("/api/test", async (_req, res) => {
    const result = await executeCliCommand(["test"]);
    const response = jsonFromCliResult(result, "test");
    res.status(response.status).json(response.payload);
  });

  app.post("/api/claude/setup", async (req, res) => {
    const model = String(req.body?.model || "").trim();
    const projectPath = String(req.body?.projectPath || req.headers["x-project-path"] || "").trim();
    const args = ["claude:setup"];
    if (model) {
      args.push("--model", model);
    }

    const result = await executeCliCommand(args, {
      cwd: projectPath || process.cwd(),
    });

    const response = jsonFromCliResult(result, "claude:setup");
    res.status(response.status).json(response.payload);
  });

  app.post("/api/pi/setup", async (req, res) => {
    const projectPath = String(req.body?.projectPath || req.headers["x-project-path"] || "").trim();
    const result = await executeCliCommand(["pi:setup"], {
      cwd: projectPath || process.cwd(),
    });
    const response = jsonFromCliResult(result, "pi:setup");
    res.status(response.status).json(response.payload);
  });

  app.post("/api/vscode/chat/setup", async (req, res) => {
    const projectPath = String(req.body?.projectPath || req.headers["x-project-path"] || "").trim();
    const result = await executeCliCommand(["vscode-chat:setup"], {
      cwd: projectPath || process.cwd(),
    });
    const response = jsonFromCliResult(result, "vscode-chat:setup");
    res.status(response.status).json(response.payload);
  });

  app.post("/api/vscode/claude/setup", async (req, res) => {
    const model = String(req.body?.model || "").trim();
    const projectPath = String(req.body?.projectPath || req.headers["x-project-path"] || "").trim();
    const args = ["vscode-claude:setup"];
    if (model) args.push("--model", model);
    const result = await executeCliCommand(args, {
      cwd: projectPath || process.cwd(),
    });
    const response = jsonFromCliResult(result, "vscode-claude:setup");
    res.status(response.status).json(response.payload);
  });

  app.post("/api/model/set", async (req, res) => {
    const model = String(req.body?.model || "").trim();
    const projectPath = String(req.body?.projectPath || req.headers["x-project-path"] || "").trim();
    const result = await executeCliCommand(["model:set", model], {
      cwd: projectPath || process.cwd(),
    });
    const response = jsonFromCliResult(result, "model:set");
    res.status(response.status).json(response.payload);
  });

  app.post("/api/providers/:id/login", async (req, res) => {
    const providerId = String(req.params.id || "").trim();
    const providerName = String(req.body?.name || providerId).trim();
    const model = String(req.body?.model || req.body?.default_model || req.body?.defaultModel || "").trim();
    const plan = String(req.body?.plan || "").trim();
    const freeModel = req.body?.freeModel ?? req.body?.free_model;
    const args = ["provider:add", providerId];
    if (providerName) args.push("--name", providerName);
    if (model) args.push("--model", model);
    if (plan) args.push("--plan", plan);
    if (freeModel !== undefined) args.push("--free-model", String(freeModel));
    const result = await executeCliCommand(args);
    const response = jsonFromCliResult(result, `provider:add ${providerId}`);
    res.status(response.status).json(response.payload);
  });

  app.post("/api/providers/:id/api-key", async (req, res) => {
    const providerId = String(req.params.id || "").trim();
    const isCustomProvider = providerId === "custom-openai" || providerId === "custom-anthropic";
    const providerName = String(req.body?.name || (isCustomProvider ? "" : providerId)).trim();
    const apiKey = String(req.body?.apiKey || req.body?.api_key || "").trim();
    const model = String(req.body?.model || req.body?.default_model || req.body?.defaultModel || "").trim();
    const plan = String(req.body?.plan || "").trim();
    const endpoint = String(req.body?.endpoint || "").trim();
    const protocol = String(req.body?.protocol || "").trim();
    const vision = req.body?.vision !== undefined ? String(req.body.vision) : "true";
    const freeModel = req.body?.freeModel ?? req.body?.free_model;
    const args = isCustomProvider ? ["provider:add"] : ["provider:add", providerId];
    if (providerName) args.push("--name", providerName);
    if (apiKey) args.push("--api-key", apiKey);
    if (model) args.push("--model", model);
    if (plan) args.push("--plan", plan);
    if (endpoint) args.push("--endpoint", endpoint);
    if (protocol) args.push("--protocol", protocol);
    args.push("--vision", vision);
    if (freeModel !== undefined) args.push("--free-model", String(freeModel));
    const result = await executeCliCommand(args);
    const response = jsonFromCliResult(result, `provider:add ${providerId} --api-key`);
    res.status(response.status).json(response.payload);
  });

  app.get("/api/providers", async (_req, res) => {
    const projectPath = String(_req.query.projectPath || _req.headers["x-project-path"] || "").trim();
    const result = await executeCliCommand(["provider:list"], {
      cwd: projectPath || process.cwd(),
    });
    const response = jsonFromCliResult(result, "provider:list");
    res.status(response.status).json(response.payload);
  });

  app.get("/api/providers/available", async (_req, res) => {
    const result = await executeCliCommand(["provider:available"]);
    const response = jsonFromCliResult(result, "provider:available");
    res.status(response.status).json(response.payload);
  });

  app.get("/api/providers/status", async (_req, res) => {
    const result = await executeCliCommand(["provider:status"]);
    const response = jsonFromCliResult(result, "provider:status");
    res.status(response.status).json(response.payload);
  });

  app.get("/api/providers/groups", (_req, res) => {
    const providers = typeof tokenStore.listProviders === "function" ? tokenStore.listProviders() : [];
    const order = typeof tokenStore.getProviderOrder === "function" ? tokenStore.getProviderOrder() : [];
    const groups = listProviderGroups(providers, { order });
    res.json({
      success: true,
      exitCode: 0,
      command: "provider:groups",
      data: { output: formatProviderGroupsText(groups), error: "" },
      groups: groups.map((group) => ({
        name: group.name,
        label: `${GROUP_PREFIX}${group.name}`,
        explicit: group.explicit,
        models: group.models,
        members: group.members.map((member) => ({
          id: member.id,
          name: member.name || member.id,
          provider: member.provider,
          model: member.default_model || "",
        })),
      })),
      timestamp: new Date().toISOString(),
    });
  });

  // Lifts the cooldown of one account (body {id}) or of all of them: use it after topping up credit.
  app.post("/api/providers/load/reset", (req, res) => {
    const id = String(req.body?.id || "").trim();
    const cleared = providerLoadBalancer.clearCooldown(id || undefined);
    res.json({ success: true, cleared, scope: id || "all" });
  });

  app.get("/api/providers/load", (_req, res) => {
    res.json({ config: providerLoadBalancer.getConfig(), providers: providerLoadBalancer.snapshot() });
  });

  app.get("/api/providers/usage", async (_req, res) => {
    const result = await executeCliCommand(["provider:usage"]);
    const response = jsonFromCliResult(result, "provider:usage");
    res.status(response.status).json(response.payload);
  });

  app.get("/api/providers/usage/report", async (_req, res) => {
    try {
      const report = await getProviderUsageReport({
        providers: tokenStore.listProviders(),
        records: readJsonlFile(paths.meteringFile),
        fetchFn,
      });
      res.json({ success: true, report });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: { code: "PROVIDER_USAGE_REPORT_FAILED", message: String(error?.message || error) },
      });
    }
  });

  app.post("/api/providers/order", async (req, res) => {
    const providerId = String(req.body?.id || "").trim();
    const position = String(req.body?.position || "").trim();
    const result = await executeCliCommand(["provider:order", providerId, position]);
    const response = jsonFromCliResult(result, "provider:order");
    res.status(response.status).json(response.payload);
  });

  app.post("/api/providers/reorder", async (_req, res) => {
    const result = await executeCliCommand(["provider:reorder"]);
    const response = jsonFromCliResult(result, "provider:reorder");
    res.status(response.status).json(response.payload);
  });

  app.post("/api/providers/:id/rename", async (req, res) => {
    const providerId = String(req.params.id || "").trim();
    const nextName = String(req.body?.name || "").trim();
    const result = await executeCliCommand(["provider:rename", providerId, nextName]);
    const response = jsonFromCliResult(result, `provider:rename ${providerId}`);
    res.status(response.status).json(response.payload);
  });

  app.patch("/api/providers/:id", async (req, res) => {
    const providerId = String(req.params.id || "").trim();
    const patch = (req.body?.patch && typeof req.body.patch === "object") ? req.body.patch : {};
    const args = ["provider:update", providerId];
    if (patch.vision !== undefined) args.push("--vision", String(patch.vision));
    if (patch.free_model !== undefined) args.push("--free-model", String(patch.free_model));
    if (patch.image !== undefined) args.push("--img", String(patch.image));
    if (patch.video !== undefined) args.push("--vid", String(patch.video));
    if (patch.image_model !== undefined) args.push("--img-model", String(patch.image_model));
    if (patch.video_model !== undefined) args.push("--vid-model", String(patch.video_model));
    if (patch.name) args.push("--name", String(patch.name));
    if (patch.group !== undefined) args.push("--group", patch.group === null || patch.group === "" ? "none" : String(patch.group));
    const result = await executeCliCommand(args);
    const response = jsonFromCliResult(result, `provider:update ${providerId}`);
    res.status(response.status).json(response.payload);
  });

  app.delete("/api/providers/:id", async (req, res) => {
    const providerId = String(req.params.id || "").trim();
    const result = await executeCliCommand(["provider:remove", providerId]);
    if (result.exitCode !== 0 && /Provider non trovato/i.test(result.stderr)) {
      return res.status(404).json({
        success: false,
        exitCode: result.exitCode,
        command: `provider:remove ${providerId}`,
        data: {
          output: result.stdout,
          error: result.stderr,
        },
        timestamp: new Date().toISOString(),
      });
    }
    const response = jsonFromCliResult(result, `provider:remove ${providerId}`);
    res.status(response.status).json(response.payload);
  });

  app.get("/api/stats", async (_req, res) => {
    const result = await executeCliCommand(["stats"]);
    const response = jsonFromCliResult(result, "stats");
    res.status(response.status).json(response.payload);
  });

  app.get("/api/config", async (req, res) => {
    const scope = String(req.query.scope || "").trim();
    const projectPath = resolveRequestProjectPath(req.query.projectPath || req.headers["x-project-path"]);
    if (!projectPath) return res.status(403).json({ error: "PROJECT_PATH_NOT_ALLOWED" });
    const args = ["config:list"];
    if (scope === "project") args.push("--project");
    if (scope === "global") args.push("--scope", "global");
    if (scope === "service") args.push("--service");
    const result = await executeCliCommand(args, {
      cwd: projectPath || process.cwd(),
    });
    const response = jsonFromCliResult(result, "config:list");
    res.status(response.status).json(response.payload);
  });

  app.get("/api/config/:key", async (req, res) => {
    const scope = String(req.query.scope || "").trim();
    const projectPath = resolveRequestProjectPath(req.query.projectPath || req.headers["x-project-path"]);
    if (!projectPath) return res.status(403).json({ error: "PROJECT_PATH_NOT_ALLOWED" });
    const args = ["config:get", String(req.params.key || "").trim()];
    if (scope === "project") args.push("--project");
    if (scope === "global") args.push("--scope", "global");
    if (scope === "service") args.push("--service");
    const result = await executeCliCommand(args, {
      cwd: projectPath || process.cwd(),
    });
    const response = jsonFromCliResult(result, `config:get ${req.params.key}`);
    res.status(response.status).json(response.payload);
  });

  app.post("/api/config/:key", async (req, res) => {
    const key = String(req.params.key || "").trim();
    const value = String(req.body?.value ?? "");
    const scope = String(req.body?.scope || "").trim();
    const projectPath = resolveRequestProjectPath(req.body?.projectPath || req.headers["x-project-path"]);
    if (!projectPath) return res.status(403).json({ error: "PROJECT_PATH_NOT_ALLOWED" });

    const { getConfigSpec, setScopeValue } = require("./configuration");
    const spec = getConfigSpec(key);

    if (!spec) {
      return res.status(400).json({
        success: false,
        exitCode: 1,
        command: `config:set ${key}`,
        data: { output: "", error: `Variabile non supportata: ${key}` },
        timestamp: new Date().toISOString(),
      });
    }

    // Write to disk using the configuration module
    const effectiveScope = scope || spec.scope;
    if (key === "LLMPROXY_REORDERING" && effectiveScope === "service") {
      try {
        parseReorderingCriteria(value);
      } catch (err) {
        return res.status(400).json({
          success: false,
          exitCode: 1,
          command: `config:set ${key}`,
          data: { output: "", error: err.message },
          timestamp: new Date().toISOString(),
        });
      }
    }
    if (LOAD_BALANCER_KEYS[key] && !/^\d+$/.test(String(value ?? "").trim())) {
      return res.status(400).json({
        success: false,
        exitCode: 1,
        command: `config:set ${key}`,
        data: { output: "", error: `${key} richiede un intero >= 0 (0 = nessun limite/nessuna attesa).` },
        timestamp: new Date().toISOString(),
      });
    }
    let writeResult;
    try {
      writeResult = setScopeValue({
        key,
        value: value || "",
        scope: effectiveScope,
        cwd: projectPath || process.cwd(),
        serviceConfigFile: paths.serviceConfigFile,
      });
    } catch (err) {
      return res.status(400).json({
        success: false,
        exitCode: 1,
        command: `config:set ${key}`,
        data: { output: "", error: err.message },
        timestamp: new Date().toISOString(),
      });
    }

    // Hot-reload sinks for eligible variables
    if (spec.hotReloadable && !spec.restartRequired) {
      if (key === "LLMPROXY_REORDERING" && effectiveScope === "service") {
        app.locals.providerReordering?.configure({ ...runtimeEnv, [key]: value });
      } else if (LOAD_BALANCER_KEYS[key]) {
        providerLoadBalancer.configure({ [LOAD_BALANCER_KEYS[key].field]: Number(String(value).trim()) });
      } else if (["DBLAYER_URL", "EVENTBUS_URL", "LLMPROXY_SENDGRID_API_KEY", "LLMPROXY_SENDGRID_FROM_EMAIL", "LLMPROXY_SENDGRID_TO_EMAIL", "LLMPROXY_SENDGRID_TO_MESSAGE_TYPE"].includes(key)) {
        app.locals.reconfigureSinks({ [key]: value });
      }
      return res.json({
        success: true,
        exitCode: 0,
        command: `config:set ${key}`,
        data: { output: `Configurazione aggiornata: ${writeResult.scope}.${key}=${writeResult.value}`, error: "" },
        restarting: false,
        timestamp: new Date().toISOString(),
      });
    }

    // Variables requiring restart
    if (spec.restartRequired) {
      // Send response BEFORE restart kills the process
      res.json({
        success: true,
        exitCode: 0,
        command: `config:set ${key}`,
        data: { output: `Configurazione aggiornata: ${writeResult.scope}.${key}=${writeResult.value}`, error: "" },
        restarting: true,
        message: `La variabile ${key} richiede il riavvio del servizio. Riavvio in corso...`,
        timestamp: new Date().toISOString(),
      });

      setTimeout(() => {
        executeCliCommand(["service:restart"]).catch(() => {});
      }, 200);
      return;
    }

    return res.json({
      success: true,
      exitCode: 0,
      command: `config:set ${key}`,
      data: { output: `Configurazione aggiornata: ${writeResult.scope}.${key}=${writeResult.value}`, error: "" },
      restarting: false,
      timestamp: new Date().toISOString(),
    });
  });

  app.delete("/api/config/:key", async (req, res) => {
    const key = String(req.params.key || "").trim();
    const requestedScope = String(req.body?.scope || req.query.scope || "").trim();
    const configSpec = require("./configuration").getConfigSpec(key);
    const scope = requestedScope || configSpec?.scope || "";
    const projectPath = resolveRequestProjectPath(req.body?.projectPath || req.query.projectPath || req.headers["x-project-path"]);
    if (!projectPath) return res.status(403).json({ error: "PROJECT_PATH_NOT_ALLOWED" });
    const args = ["config:unset", key];
    if (scope === "project") args.push("--project");
    if (scope === "global") args.push("--scope", "global");
    if (scope === "service") args.push("--service");
    const result = await executeCliCommand(args, {
      cwd: projectPath || process.cwd(),
    });
    const response = jsonFromCliResult(result, `config:unset ${req.params.key}`);
    if (response.status < 400 && key === "LLMPROXY_REORDERING" && scope === "service") {
      app.locals.providerReordering?.configure({ ...runtimeEnv, [key]: "" });
    }
    if (response.status < 400 && LOAD_BALANCER_KEYS[key]) {
      providerLoadBalancer.configure({ [LOAD_BALANCER_KEYS[key].field]: LOAD_BALANCER_KEYS[key].fallback });
    }
    res.status(response.status).json(response.payload);
  });

  app.post("/api/update", async (_req, res) => {
    const result = await executeCliCommand(["update"]);
    const response = jsonFromCliResult(result, "update");
    res.status(response.status).json(response.payload);
  });

  app.post("/api/uninstall", async (_req, res) => {
    const result = await executeCliCommand(["uninstall"]);
    const response = jsonFromCliResult(result, "uninstall");
    res.status(response.status).json(response.payload);
  });

  } // end standalone-only route surface

  // =============================================================================
  // Backward-compatible gateway routes (available in all modes)
  // =============================================================================

  registerStandaloneGatewayRoutes(app, {
    handleMessages,
    handleOpenAIChat,
    handleResponses,
  });

  // =============================================================================
  // Canonical V11 gateway routes — Module 45 boundary
  // =============================================================================

  registerCanonicalGatewayRoutes(app, {
    handleMessages,
    handleOpenAIChat,
    handleResponses,
  });

  app.get("/v1/llm/providers", (req, res) => {
    const filter = {
      scope_type: req.query.scope_type ? String(req.query.scope_type) : undefined,
      scope_id: req.query.scope_id ? String(req.query.scope_id) : undefined,
      provider: req.query.provider ? String(req.query.provider) : undefined,
    };
    res.json({ entries: providerRegistry.list(filter) });
  });

  app.post("/v1/llm/providers", (req, res) => {
    const traceId = resolveTraceId(req);
    const hctx = parseHierarchyContext(req);
    if (mode === "platform" && !hctx) {
      return res.status(400).json(buildHierarchyContextRequiredError(traceId));
    }
    if (mode === "platform") {
      if (!isAdmin(hctx)) {
        return res.status(403).json({
          error: { code: "AUTH_REQUIRED", message: "admin or owner role required to register providers", trace_id: traceId },
        });
      }
    }
    try {
      const entry = providerRegistry.upsert(req.body || {});
      return res.status(201).json(entry);
    } catch (err) {
      const code = String(err.message || "INVALID_PROVIDER_ENTRY").split(":")[0];
      return res.status(400).json({ error: { code, message: err.message, trace_id: traceId } });
    }
  });

  app.delete("/v1/llm/providers/:id", (req, res) => {
    const traceId = resolveTraceId(req);
    const hctx = parseHierarchyContext(req);
    if (mode === "platform" && !hctx) {
      return res.status(400).json(buildHierarchyContextRequiredError(traceId));
    }
    const removed = providerRegistry.remove(String(req.params.id));
    if (!removed) return res.status(404).json({ error: { code: "NOT_FOUND", message: "provider entry not found", trace_id: traceId } });
    return res.status(204).end();
  });

  app.get("/v1/llm/health", (_req, res) => {
    res.json({
      ok: true,
      mode,
      authenticated: hasConfiguredProviders(),
      providers: listConfiguredProviderIds(),
      manifest_version: "v11",
    });
  });

  // =============================================================================
  // OpenAI-compatible model listing (for client model selectors)
  // =============================================================================

  // Codex CLI (models-manager) decodes `/v1/models` entries with the strict
  // `ModelInfo` schema from codex-rs/protocol/src/openai_models.rs. Every field
  // listed below is MANDATORY in Codex 0.152.x (no #[serde(default)] on the
  // struct): a single missing key aborts the refresh with "failed to decode
  // models response: missing field `X`". In particular, an empty `service_tiers`
  // silently hides the user's configured `service_tier = "priority"`, and a
  // `model_messages` without `instructions_template` makes Codex reject the
  // entire catalog. The `slug` field is the model id; `id`/`object`/`created`/
  // `owned_by` keep OpenAI compatibility.
  const codexModelDefaults = {
    default_reasoning_level: "medium",
    supported_reasoning_levels: [
      { effort: "low", description: "Fast responses with lighter reasoning" },
      { effort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
      { effort: "high", description: "Greater reasoning depth for complex problems" },
    ],
    shell_type: "unified_exec",
    visibility: "list",
    supported_in_api: true,
    priority: 1,
    additional_speed_tiers: [],
    // ServiceTier::Fast => "priority", ServiceTier::Flex => "flex". Advertising
    // at least "priority" keeps a user-level `service_tier = "priority"` valid;
    // `default_service_tier` stays absent (no forced default tier).
    service_tiers: [
      { id: "priority", name: "Fast", description: "Priority processing." },
      { id: "flex", name: "Flex", description: "Flexible on-demand processing." },
    ],
    context_window: 272000,
    max_context_window: 272000,
    effective_context_window_percent: 100,
    input_modalities: ["text"],
    supports_search_tool: true,
    use_responses_lite: false,
    support_verbosity: true,
    include_skills_usage_instructions: false,
    tool_mode: null,
    multi_agent_version: null,
    // --- ModelInfo fields below are required by Codex >= 0.152 decoding ---
    truncation_policy: { mode: "tokens", limit: 120000 },
    availability_nux: null,
    upgrade: null,
    // ModelMessages: `instructions_template` must be a non-empty string or
    // Codex refuses the whole catalog ("missing both base_instructions and
    // model_messages.instructions_template"); the remaining ModelMessages
    // fields are explicit nulls so the decoder never trips on absent keys.
    model_messages: {
      instructions_template:
        "You are llmProxy, a local routing proxy. Follow the user's instructions and current Codex system guidance. You route through llmProxy which selects provider/model dynamically.",
      persistent_instructions: null,
      tools: null,
      instructions_variables: null,
      approvals: null,
      collaboration_modes: null,
      auto_review: null,
      permissions: null,
      multi_agent: null,
      token_budget: null,
      confirmation_policies: null,
      guardian_v2: null,
    },
    default_verbosity: null,
    apply_patch_tool_type: null,
    auto_compact_token_limit: null,
    comp_hash: null,
    experimental_supported_tools: [],
    auto_review_model_override: null,
    model_specialty: null,
    multi_agent_reasoning_effort: null,
  };

  function buildCodexModelEntry(id, displayName, description, ownedBy, inputModalities) {
    return {
      slug: id,
      display_name: displayName,
      description,
      ...codexModelDefaults,
      input_modalities: inputModalities || codexModelDefaults.input_modalities,
    };
  }

  // Whether a configured provider entry can actually accept image input.
  // Mirrors the exact resolution order copilot-proxy.js uses at request time
  // (explicit `provider.vision` flag wins, else fall back to the per-model/
  // per-provider-kind heuristic) so `/v1/models` never advertises a
  // capability the router itself would reject.
  function resolveProviderVision(provider) {
    const explicitVision = provider.vision;
    if (explicitVision !== undefined && explicitVision !== null) return Boolean(explicitVision);
    const providerKind = String(provider.provider || provider.id || "unknown").trim().toLowerCase();
    return isVisionCapableModel(provider.default_model, providerKind);
  }

  function buildProxyAutoModel(providers) {
    // The auto-routing "llmproxy" model resolves its concrete provider/model
    // dynamically per request (including vision-aware fallback — see
    // copilot-proxy.js). It can accept images as long as at least one
    // configured provider is vision-capable; report that accurately instead
    // of a hardcoded text-only default, otherwise capability-aware clients
    // (Codex CLI, and others reading this same schema) will never even
    // attempt to send an image through it.
    const anyVisionCapable = Array.isArray(providers) && providers.some((provider) => resolveProviderVision(provider));
    return {
      id: "llmproxy",
      object: "model",
      created: Math.floor(Date.now() / 1000),
      owned_by: "llmproxy",
      ...buildCodexModelEntry(
        "llmproxy",
        "llmProxy Auto",
        "llmProxy virtual model: provider and concrete model are selected dynamically by the llmProxy router.",
        "llmproxy",
        anyVisionCapable ? ["text", "image"] : ["text"],
      ),
    };
  }

  function wrapModelEntry(id, displayName, description, ownedBy, inputModalities) {
    return {
      id,
      object: "model",
      created: Math.floor(Date.now() / 1000),
      owned_by: ownedBy,
      ...buildCodexModelEntry(id, displayName, description, ownedBy, inputModalities),
    };
  }

  // One selectable entry per account (provider instance): `<model>@<account id>`.
  // The router prefers this account and fails over if it becomes unavailable.
  function buildAccountModelEntry(provider) {
    const providerId = String(provider.provider || provider.id || "unknown").trim().toLowerCase();
    const modelName = String(provider.default_model || "").trim();
    const accountId = String(provider.id || providerId).trim();
    const inputModalities = resolveProviderVision(provider) ? ["text", "image"] : ["text"];
    return wrapModelEntry(
      instanceModelId(provider) || `${providerId}:${modelName}`,
      `${provider.name || accountId} - ${modelName}`,
      `llmProxy account preference: ${modelName} via ${providerId} account ${accountId}; falls back when unavailable.`,
      providerId,
      inputModalities,
    );
  }

  // One selectable entry per group of accounts serving the same LLM: `group:<name>`.
  // Traffic is spread (and failed over) across the members of the group only.
  function buildGroupModelEntry(group) {
    const accounts = group.members.map((member) => member.id).join(", ");
    const models = group.models.join(", ");
    const inputModalities = group.members.some((member) => resolveProviderVision(member)) ? ["text", "image"] : ["text"];
    return wrapModelEntry(
      `${GROUP_PREFIX}${group.name}`,
      `Gruppo ${group.name} (${group.members.length} account)`,
      `llmProxy group: ${group.members.length} accounts serving ${models || group.name} (${accounts}). Requests are spread across these accounts and fail over only inside the group.`,
      "llmproxy",
      inputModalities,
    );
  }

  function listCatalogProviders() {
    const providers = typeof tokenStore.listProviders === "function" ? tokenStore.listProviders() : [];
    return providers.filter((provider) => provider && !provider.disabled && !isMediaKind(provider));
  }

  function listCatalogGroups(providers) {
    const order = typeof tokenStore.getProviderOrder === "function" ? tokenStore.getProviderOrder() : [];
    return listProviderGroups(providers, { order });
  }

  // `/v1/models` offers, in this order: `llmproxy` (auto), one entry per group of
  // accounts sharing an LLM, then one entry per account.
  app.get("/v1/models", (_req, res) => {
    const providers = listCatalogProviders();
    const data = [buildProxyAutoModel(providers)];
    for (const group of listCatalogGroups(providers)) data.push(buildGroupModelEntry(group));
    const seen = new Set();
    for (const provider of providers) {
      if (!String(provider.default_model || "").trim()) continue;
      const entry = buildAccountModelEntry(provider);
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      data.push(entry);
    }
    // `models` mirrors `data` for clients (e.g. Codex CLI models-manager) that
    // decode `{"models":[...]}` and abort with "missing field `models`" when
    // the key is absent. OpenAI-compatible clients keep reading `data`.
    res.json({ object: "list", data, models: data });
  });

  app.get("/v1/models/:modelId", (req, res) => {
    const providers = listCatalogProviders();
    const modelId = String(req.params.modelId || "").trim();
    if (!modelId) return res.status(400).json({ error: { message: "modelId is required" } });
    if (isProxyModelLabel(modelId)) return res.json(buildProxyAutoModel(providers));
    const groupName = parseGroupLabel(modelId);
    if (groupName !== null) {
      const group = findProviderGroup(providers, groupName, { order: typeof tokenStore.getProviderOrder === "function" ? tokenStore.getProviderOrder() : [] });
      if (group) return res.json(buildGroupModelEntry(group));
      return res.status(404).json({ error: { message: `model group '${groupName}' not found` } });
    }
    const atLabel = parseProviderModelAtLabel(modelId);
    if (atLabel.provider) {
      const account = providers.find((provider) => String(provider.id || "").toLowerCase() === atLabel.provider.toLowerCase()
        && String(provider.default_model || "").trim() === atLabel.model);
      if (account) return res.json(buildAccountModelEntry(account));
    }
    // Legacy labels (`provider:model`, bare model name) keep resolving.
    const separator = modelId.indexOf(":");
    const requestedProvider = separator > 0 ? modelId.slice(0, separator).toLowerCase() : null;
    const requestedModel = separator > 0 ? modelId.slice(separator + 1) : modelId;
    for (const provider of providers) {
      const providerId = String(provider.provider || provider.id || "unknown").trim().toLowerCase();
      if (String(provider.default_model || "").trim() === requestedModel
        && (!requestedProvider || requestedProvider === providerId)) {
        const entry = buildAccountModelEntry(provider);
        return res.json({ ...entry, id: modelId, slug: modelId });
      }
    }
    res.status(404).json({ error: { message: `model '${modelId}' not found` } });
  });

  function isProxyModelLabel(value) {
    const normalized = String(value || "").trim().toLowerCase();
    // Accept exact matches: "llmproxy", "llm-proxy", "proxy-local"
    // Also accept "llmproxy auto", "llm-proxy auto", etc. (client IDE formats)
    const baseName = normalized.split(/\s+/)[0]; // Take first word if space-separated
    return baseName === "llmproxy"
      || baseName === "llm-proxy"
      || baseName === "proxy-local";
  }

  async function handleMessages(req, res, opts) {
    const requestId = `req_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const traceId = resolveTraceId(req);
    const hierarchyContext = parseHierarchyContext(req);
    const meteringContext = parseMeteringContext(req);

    if (opts.enforceHierarchy && !hierarchyContext) {
      return res.status(400).json(buildHierarchyContextRequiredError(traceId));
    }
    if (opts.enforceHierarchy) {
      const validation = validateHierarchyContextForBilling(hierarchyContext);
      if (!validation.valid) {
        return res.status(400).json(buildHierarchyContextInvalidError(traceId, validation));
      }
    }

    if (opts.format === "anthropic" && await mediaRoutes.handleAnthropicMedia(req, res)) return;

    const incomingBody = req.body || {};
    const requestedProviderInput = incomingBody.provider ? String(incomingBody.provider) : "auto";
    const modelAtLabel = parseProviderModelAtLabel(incomingBody.model);
    const explicitProviderFromModel = modelAtLabel.provider;
    const requestedProvider = explicitProviderFromModel || requestedProviderInput;
    const requestedModelHint = explicitProviderFromModel && modelAtLabel.model ? modelAtLabel.model : null;
    let providerSelection = resolveProviderSelection({
      requestedProvider,
      requestedModel: requestedModelHint,
      hierarchyContext,
      traceId,
      tokenStore,
      providerRegistry,
    });
    if (providerSelection.error) {
      return res.status(providerSelection.error.status).json({ error: providerSelection.error.body });
    }

    const projectContext = detectProjectContext(req);
    const projectMetadata = resolveProjectMetadata(projectContext.projectPath);
    const projectSettings = resolveClaudeProjectSettings(projectContext.projectPath, { env: runtimeEnv });
    if (projectContext.projectPath) {
      sinkRefs.sendgridNotifier.reconfigure({
        apiKey: projectSettings.sendgridApiKey,
        fromEmail: projectSettings.sendgridFromEmail,
        toEmail: projectSettings.sendgridToEmail,
        messageTypes: projectSettings.sendgridToMessageType,
      });
    }
    // Model groups: `group:<name>` (from the client or from ANTHROPIC_DEFAULT_MODEL in the
    // project settings) routes to the accounts of that group only. The project setting wins,
    // like it does for every other model label.
    const configuredGroupName = parseGroupLabel(projectSettings.configuredModel);
    const requestedGroupName = projectSettings.configuredModel ? null : parseGroupLabel(incomingBody.model);
    // A bare model name served by several accounts is a group too: same balancing and failover.
    let implicitGroupName = null;
    const bareModel = String(incomingBody.model || "").trim();
    if (configuredGroupName === null && requestedGroupName === null && !projectSettings.configuredModel
      && !explicitProviderFromModel && !isProxyModelLabel(bareModel) && bareModel && !/[#@]/.test(bareModel)
      && !(requestedProviderInput && requestedProviderInput !== "auto")) {
      const catalog = typeof tokenStore.listProviders === "function" ? tokenStore.listProviders() : [];
      const order = typeof tokenStore.getProviderOrder === "function" ? tokenStore.getProviderOrder() : [];
      implicitGroupName = resolveImplicitGroupName(catalog, bareModel, { order });
    }
    const groupName = configuredGroupName ?? requestedGroupName ?? implicitGroupName;
    if (groupName !== null) {
      const catalogProviders = typeof tokenStore.listProviders === "function" ? tokenStore.listProviders() : [];
      const groupOrder = typeof tokenStore.getProviderOrder === "function" ? tokenStore.getProviderOrder() : [];
      const group = findProviderGroup(catalogProviders, groupName, { order: groupOrder });
      if (!group) {
        const available = listProviderGroups(catalogProviders, { order: groupOrder }).map((entry) => entry.name);
        return res.status(404).json({
          error: {
            code: "UNKNOWN_MODEL_GROUP",
            message: available.length > 0
              ? `Gruppo di modelli non trovato: ${groupName}. Gruppi disponibili: ${available.join(", ")}.`
              : `Gruppo di modelli non trovato: ${groupName}. Nessun gruppo configurato (servono almeno due account con lo stesso modello, oppure provider:update <id> --group <nome>).`,
            trace_id: traceId,
            available_groups: available,
          },
        });
      }
      providerSelection = {
        provider: "auto",
        defaultModel: null,
        source: "group",
        providerCandidates: group.members.map((member) => toProviderCandidate(member)),
      };
    }
    // An account-qualified model chooses the first account, not a hard failover
    // boundary. Keep other configured accounts available for exhaustion/failure
    // fallback; session affinity pins later turns to the account that succeeds.
    const accountSelector = explicitProviderFromModel
      || (requestedProviderInput !== "auto" ? requestedProviderInput : null);
    const strictProvider = String(req.headers["x-llmproxy-strict-provider"] || "").trim().toLowerCase() === "true";
    const listedAccounts = tokenStore.listProviders?.() || [];
    const selectedAccount = accountSelector
      ? listedAccounts.find((entry) => String(entry?.id || "").toLowerCase() === String(accountSelector).toLowerCase())
      : null;
    if (strictProvider && !accountSelector) {
      return res.status(400).json({
        error: {
          code: "STRICT_PROVIDER_REQUIRED",
          message: "x-llmproxy-strict-provider requires a specific provider account id.",
          trace_id: traceId,
        },
      });
    }
    if (strictProvider && (!selectedAccount?.access_token || selectedAccount.disabled)) {
      return res.status(404).json({
        error: {
          code: "PROVIDER_ACCOUNT_UNAVAILABLE",
          message: `Provider account not found, disabled, or unauthenticated: ${accountSelector}.`,
          trace_id: traceId,
        },
      });
    }
    if (strictProvider) {
      providerSelection = {
        ...providerSelection,
        provider: selectedAccount.provider,
        source: "strict-account",
        providerCandidates: [toProviderCandidate(selectedAccount)],
      };
    } else if (groupName === null && selectedAccount?.access_token && !selectedAccount.disabled) {
      const allAccounts = listedAccounts
        .filter((entry) => entry?.access_token && !entry.disabled)
        .filter((entry) => entry.provider === "copilot" || IMPLEMENTED_API_KEY_PROVIDERS.has(String(entry.provider || "").toLowerCase()));
      const prioritized = [selectedAccount, ...allAccounts.filter((entry) => String(entry.id) !== String(selectedAccount.id))];
      providerSelection = {
        ...providerSelection,
        provider: "auto",
        source: "account-preferred",
        providerCandidates: prioritized.map((entry) => toProviderCandidate(entry)),
      };
    }
    const configuredModelValue = configuredGroupName !== null ? null : projectSettings.configuredModel;
    // `model@account` selects the account; only the model part goes on to the provider.
    const incomingModel = explicitProviderFromModel && modelAtLabel.model
      ? modelAtLabel.model
      : String(incomingBody.model || "").trim();
    const proxyControlsModel = projectSettings.proxyControlsModel === true;
    const requestedModelInput = isProxyModelLabel(incomingModel) || groupName !== null ? "" : incomingModel;
    const effectiveRequestedModelInput = configuredModelValue || proxyControlsModel
      ? ""
      : requestedModelInput;
    const modelOverride = configuredModelValue || effectiveRequestedModelInput || providerSelection.defaultModel;
    const canonicalBody = { ...incomingBody };
    if (modelOverride) {
      canonicalBody.model = modelOverride;
    } else if (!effectiveRequestedModelInput && incomingModel) {
      delete canonicalBody.model;
    }
    delete canonicalBody.provider;
    delete canonicalBody.shortAnswer;

    const translatedRequest = translateRequest(canonicalBody);
    const requestedModel = canonicalBody.model || translatedRequest.model || null;
    const modelPreference = configuredModelValue || translatedRequest.model;
    const effectiveModel = resolveSupportedModel(modelPreference, undefined, modelCatalogStore.list());

    logger.logIncomingRequest({
      requestId,
      traceId,
      mode,
      route: opts.route,
      hierarchyContext,
      meteringContext,
      provider: providerSelection.provider,
      providerSource: providerSelection.source,
      projectPath: projectContext.projectPath,
      projectPathSource: projectContext.source,
      projectName: projectMetadata.projectName,
      projectNameSource: projectMetadata.projectNameSource,
      configuredModel: configuredModelValue,
      inlineInferenceInfo: projectSettings.inlineInferenceInfo,
      requestedModel,
      effectiveModel,
      stream: canonicalBody.stream,
      requestShape: describeRequestShape(incomingBody),
    });

    try {
      await executeGatewayRequest({
        anthropicBody: canonicalBody,
        req,
        res,
        requestId,
        traceId,
        hierarchyContext,
        meteringContext,
        meteringSink: sinkRefs.meteringSink,
        eventBusSink: sinkRefs.eventBusSink,
        provider: requestedProvider === "auto" ? "auto" : providerSelection.provider,
        projectName: projectMetadata.projectName,
        configuredModel: configuredModelValue,
        inlineInferenceInfo: projectSettings.inlineInferenceInfo,
        providerCandidates: providerSelection.providerCandidates || null,
        preferRequestedModel: providerSelection.source === "account-preferred" || providerSelection.source === "strict-account",
        tokenStore,
        logger,
        fetchFn,
        endpointPreferences,
        availableModels: modelCatalogStore.list(),
        proxyRegistryFile: paths.proxyRegistryFile,
        loadBalancer: providerLoadBalancer,
      });
    } catch (error) {
      await Promise.resolve(sinkRefs.sendgridNotifier.notifyProviderError({
        provider: providerSelection.provider,
        model: modelOverride || requestedModel || providerSelection.defaultModel,
        reason: error?.message || String(error || ""),
        requestId,
        projectPath: projectContext.projectPath,
        providers: providerLoadBalancer.snapshot(),
      })).catch(() => {});
      throw error;
    }
  }

  async function handleOpenAIChat(req, res, opts) {
    const traceId = resolveTraceId(req);
    const hierarchyContext = parseHierarchyContext(req);
    if (opts.enforceHierarchy && !hierarchyContext) {
      return res.status(400).json(buildHierarchyContextRequiredError(traceId));
    }
    if (opts.enforceHierarchy) {
      const validation = validateHierarchyContextForBilling(hierarchyContext);
      if (!validation.valid) {
        return res.status(400).json(buildHierarchyContextInvalidError(traceId, validation));
      }
    }
    const openAiBody = req.body || {};
    const anthropicBody = openAIRequestToAnthropic(openAiBody);
    if (openAiBody.provider) anthropicBody.provider = openAiBody.provider;
    const captureRes = createOpenAICaptureResponse(res, traceId, {
      model: String(openAiBody.model || ""),
      includeUsage: openAiBody.stream_options?.include_usage === true,
      stream: openAiBody.stream === true,
    });
    req.body = anthropicBody;
    await handleMessages(req, captureRes, { route: opts.route, enforceHierarchy: false, format: "openai" });
  }

  async function handleResponses(req, res, opts) {
    const traceId = resolveTraceId(req);
    const hierarchyContext = parseHierarchyContext(req);
    if (opts.enforceHierarchy && !hierarchyContext) {
      return res.status(400).json(buildHierarchyContextRequiredError(traceId));
    }
    if (opts.enforceHierarchy) {
      const validation = validateHierarchyContextForBilling(hierarchyContext);
      if (!validation.valid) {
        return res.status(400).json(buildHierarchyContextInvalidError(traceId, validation));
      }
    }
    const responsesBody = req.body || {};
    const openAiBody = responsesRequestToOpenAIChat(responsesBody);
    const anthropicBody = openAIRequestToAnthropic(openAiBody);
    if (responsesBody.provider) anthropicBody.provider = responsesBody.provider;
    const captureRes = createResponsesCaptureResponse(res, traceId, {
      model: String(responsesBody.model || ""),
      stream: responsesBody.stream === true,
    });
    // Il client puo' fissare la sessione di prompt cache: la usiamo come sorgente, senza
    // inoltrarla al provider in un body che non la prevede.
    req.promptCacheKey = responsesBody.prompt_cache_key;
    req.body = anthropicBody;
    await handleMessages(req, captureRes, { route: opts.route, enforceHierarchy: false, format: "responses" });
  }

  function createResponsesCaptureResponse(realRes, traceId, streamOptions = {}) {
    return {
      _status: 200,
      _headers: {},
      status(code) { this._status = code; return this; },
      setHeader(k, v) { this._headers[k] = v; realRes.setHeader(k, v); },
      getHeader(k) { return this._headers[k]; },
      json(payload) {
        if (this._status >= 400) {
          realRes.status(this._status).json(anthropicErrorToOpenAI(payload));
          return realRes;
        }
        const responses = anthropicResponseToResponses(payload, String(streamOptions.model || ""));
        realRes.status(this._status).json(responses);
        return realRes;
      },
      end() {
        if (this._responsesTranslator) {
          // Flush any buffered partial SSE event, then close the Responses stream.
          const tail = anthropicSseWriteToResponsesEvents(this._responsesTranslator, "\n\n");
          for (const chunk of tail) realRes.write(chunk);
        }
        realRes.end();
      },
      write(rawChunk) {
        // Streaming bridge: translate the Anthropic SSE events emitted by the
        // gateway into Responses API SSE events on the fly.
        if (!this._responsesTranslator) {
          this._responsesTranslator = createResponsesStreamTranslator({
            model: String(streamOptions.model || ""),
          });
        }
        const chunks = anthropicSseWriteToResponsesEvents(this._responsesTranslator, String(rawChunk ?? ""));
        for (const chunk of chunks) realRes.write(chunk);
        return realRes;
      },
    };
  }

  function createOpenAICaptureResponse(realRes, traceId, streamOptions = {}) {
    return {
      _status: 200,
      _headers: {},
      status(code) { this._status = code; return this; },
      setHeader(k, v) { this._headers[k] = v; realRes.setHeader(k, v); },
      getHeader(k) { return this._headers[k]; },
      json(payload) {
        if (this._status >= 400) {
          realRes.status(this._status).json(anthropicErrorToOpenAI(payload));
          return realRes;
        }
        const openai = anthropicResponseToOpenAI(payload);
        realRes.status(this._status).json(openai);
        return realRes;
      },
      end() {
        if (this._openAiTranslator) {
          // Flush any buffered partial SSE event, then close the OpenAI stream.
          const tail = anthropicSseWriteToOpenAiChunks(this._openAiTranslator, "\n\n");
          for (const chunk of tail) realRes.write(chunk);
        }
        realRes.end();
      },
      write(rawChunk) {
        // Streaming bridge: translate the Anthropic SSE events emitted by the
        // gateway into OpenAI chat.completion.chunk payloads on the fly.
        if (!this._openAiTranslator) {
          this._openAiTranslator = createOpenAiStreamTranslator({
            model: String(streamOptions.model || ""),
            includeUsage: streamOptions.includeUsage === true,
          });
        }
        const chunks = anthropicSseWriteToOpenAiChunks(this._openAiTranslator, String(rawChunk ?? ""));
        for (const chunk of chunks) realRes.write(chunk);
        return realRes;
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Metering query endpoints (platform mode only)
  // ---------------------------------------------------------------------------

  /**
   * Parse and validate the shared query parameters used by both metering endpoints.
   * Returns { filters, limit, offset, order } on success, or null and writes a 400 response.
   */
  function parseMeteringQueryParams(req, res) {
    const q = req.query;

    // Numeric pagination
    const rawLimit = q.limit !== undefined ? Number(q.limit) : 100;
    const rawOffset = q.offset !== undefined ? Number(q.offset) : 0;
    if (!Number.isFinite(rawLimit) || rawLimit < 1 || rawLimit > 1000) {
      res.status(400).json({ error: { code: "INVALID_PARAM", message: "limit must be an integer between 1 and 1000" } });
      return null;
    }
    if (!Number.isFinite(rawOffset) || rawOffset < 0) {
      res.status(400).json({ error: { code: "INVALID_PARAM", message: "offset must be a non-negative integer" } });
      return null;
    }

    const order = q.order === "asc" ? "asc" : "desc";

    // ISO date range
    const from = q.from ? String(q.from) : undefined;
    const to = q.to ? String(q.to) : undefined;
    if (from && isNaN(Date.parse(from))) {
      res.status(400).json({ error: { code: "INVALID_PARAM", message: "from must be a valid ISO 8601 date string" } });
      return null;
    }
    if (to && isNaN(Date.parse(to))) {
      res.status(400).json({ error: { code: "INVALID_PARAM", message: "to must be a valid ISO 8601 date string" } });
      return null;
    }

    // Boolean success filter
    let success;
    if (q.success !== undefined) {
      if (q.success === "true") success = true;
      else if (q.success === "false") success = false;
      else {
        res.status(400).json({ error: { code: "INVALID_PARAM", message: "success must be 'true' or 'false'" } });
        return null;
      }
    }

    const filters = {};
    if (from) filters.from = from;
    if (to) filters.to = to;
    if (success !== undefined) filters.success = success;

    const STRING_QUERY_KEYS = [
      "project_id", "tenant_id", "client_id", "master_company",
      "scope_type", "scope_id",
      "user_id", "master_user_id", "tenant_user_id", "client_user_id", "project_user_id",
      "provider", "request_id",
    ];
    for (const key of STRING_QUERY_KEYS) {
      if (q[key] !== undefined) filters[key] = String(q[key]);
    }

    return { filters, limit: rawLimit, offset: rawOffset, order };
  }

  /**
   * GET /v1/llm/metering
   *
   * Returns a paginated list of raw metering records.
   * Available only in platform mode (meteringSink !== noop / has a query method).
   *
   * Query parameters:
   *   limit        integer 1–1000  (default 100)
   *   offset       integer ≥ 0     (default 0)
   *   order        "desc" | "asc"  (default "desc" — newest first)
   *   from         ISO 8601 date   filter records with timestamp ≥ from
   *   to           ISO 8601 date   filter records with timestamp ≤ to
   *   success      "true"|"false"  filter by success flag
   *   project_id   string          exact-match filter
   *   tenant_id    string          exact-match filter
   *   client_id    string          exact-match filter
   *   master_company string        exact-match filter
   *   scope_type   string          exact-match filter
   *   scope_id     string          exact-match filter
   *   provider     string          exact-match filter
   *   user_id / master_user_id / tenant_user_id / client_user_id / project_user_id
   *                string          exact-match filters
   *   request_id   string          exact-match filter
   *
   * Response 200:
   *   { records: MeteringRecord[], total: number, limit: number, offset: number, order: string }
   */
  app.get("/v1/llm/metering", async (req, res) => {
    if (mode !== "platform" || typeof sinkRefs.meteringSink.query !== "function") {
      return res.status(404).json({
        error: {
          code: "NOT_AVAILABLE",
          message: "metering query is only available in platform mode",
        },
      });
    }

    const params = parseMeteringQueryParams(req, res);
    if (!params) return; // 400 already sent

    try {
      const result = await Promise.resolve(sinkRefs.meteringSink.query({ filters: params.filters, limit: params.limit, offset: params.offset, order: params.order }));
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ error: { code: "METERING_READ_ERROR", message: err.message } });
    }
  });

  /**
   * GET /v1/llm/metering/stats
   *
   * Returns aggregate statistics computed over the filtered record set.
   * Accepts the same filter query parameters as GET /v1/llm/metering
   * (limit/offset/order are ignored — stats are computed over the full filtered set).
   *
   * Response 200:
   *   {
   *     total_requests, success_count, error_count,
   *     total_tokens_input, total_tokens_output, total_tokens,
   *     avg_tokens_input, avg_tokens_output,
   *     avg_duration_ms, p50_duration_ms, p95_duration_ms,
   *     earliest_timestamp, latest_timestamp,
   *     by_provider:   { [provider]: { requests, tokens_input, tokens_output } },
   *     by_scope_type: { [scope_type]: { requests, tokens_input, tokens_output } },
   *     by_project_id: { [project_id]: { requests, tokens_input, tokens_output } }
   *   }
   */
  app.get("/v1/llm/metering/stats", async (req, res) => {
    if (mode !== "platform" || typeof sinkRefs.meteringSink.query !== "function") {
      return res.status(404).json({
        error: {
          code: "NOT_AVAILABLE",
          message: "metering query is only available in platform mode",
        },
      });
    }

    const params = parseMeteringQueryParams(req, res);
    if (!params) return; // 400 already sent

    try {
      let statsResult;
      if (typeof sinkRefs.meteringSink.computeStats === "function") {
        // Use the sink's own aggregation when it has one (db-layer sink)
        statsResult = await Promise.resolve(sinkRefs.meteringSink.computeStats(params.filters));
      } else {
        // Fallback: load all matching records into memory and compute in JS (JSONL sink)
        const result = await Promise.resolve(sinkRefs.meteringSink.query({ filters: params.filters, limit: 1_000_000, offset: 0, order: "asc" }));
        statsResult = { ...computeMeteringStats(result.records), filtered_total: result.total };
      }
      return res.json(statsResult);
    } catch (err) {
      return res.status(500).json({ error: { code: "METERING_READ_ERROR", message: err.message } });
    }
  });

  return app;
}

function registerStandaloneGatewayRoutes(app, handlers) {
  app.post("/v1/messages", async (req, res) => {
    return handlers.handleMessages(req, res, { route: "/v1/messages", enforceHierarchy: false, format: "anthropic" });
  });

  app.post("/v1/chat/completions", async (req, res) => {
    return handlers.handleOpenAIChat(req, res, { route: "/v1/chat/completions", enforceHierarchy: false });
  });

  app.post("/v1/responses", async (req, res) => {
    return handlers.handleResponses(req, res, { route: "/v1/responses", enforceHierarchy: false });
  });
}

function registerCanonicalGatewayRoutes(app, handlers) {
  app.post("/v1/llm/messages", async (req, res) => {
    return handlers.handleMessages(req, res, { route: "/v1/llm/messages", enforceHierarchy: true, format: "anthropic" });
  });

  app.post("/v1/llm/chat/completions", async (req, res) => {
    return handlers.handleOpenAIChat(req, res, { route: "/v1/llm/chat/completions", enforceHierarchy: true });
  });

  app.post("/v1/llm/responses", async (req, res) => {
    return handlers.handleResponses(req, res, { route: "/v1/llm/responses", enforceHierarchy: true });
  });
}

function startServer(options = {}) {
  const runtimeEnv = options.env || process.env;
  const binding = resolveProxyHostPort({
    env: runtimeEnv,
    dataRoot: options.dataRoot,
    host: options.host,
    port: options.port,
  });
  const port = Number(binding.port);
  const host = binding.host;
  assertGlobalServicePortAccess({ port, env: runtimeEnv });
  if (String(runtimeEnv.LLMPROXY_GLOBAL_SERVICE || "").trim() === "1") {
    const cleanupResult = reapConflictingPortListeners({
      port,
      allowedPids: [process.pid],
    });
    if (!cleanupResult.ok) {
      return Promise.reject(new Error(cleanupResult.error));
    }
  }
  const app = createApp({ ...options, env: runtimeEnv });
  const tokenStore = app.locals.tokenStore;
  let reordering = null;
  try {
    const proxyStore = options.proxyStore || createProxyStore({
      filePath: app.locals.paths.proxyRegistryFile,
      secret: runtimeEnv.LLMPROXY_SECRET || null,
    });
    reordering = createProviderReordering({
      filePath: path.join(app.locals.paths.dataRoot, DEFAULT_REORDERING_FILE),
      tokenStore,
      fetchFn: options.fetchFn || fetch,
      probeFn: options.probeFn || buildDefaultProbeFn({ proxyStore }),
      onError: (error) => console.error(`[llmproxy] automatic provider reordering failed: ${error.message}`),
      onWarning: (error) => console.warn(`[llmproxy] provider speed probe failed: ${error.message}`),
    });
    app.locals.providerReordering = reordering;
    tokenStore.__llmproxyProviderReordering = reordering;
    reordering.start(null, runtimeEnv);
  } catch (error) {
    console.error(`[llmproxy] automatic provider reordering could not start: ${error.message}`);
  }
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => resolve({ app, server, port, host }));
    server.on("error", reject);
    server.on("close", () => reordering?.stop());

    const cleanupSinks = async () => {
      const refs = app.locals.sinkRefs;
      if (refs) {
        await Promise.all([
          refs.meteringSink?.close?.() ?? Promise.resolve(),
          refs.eventBusSink?.close?.() ?? Promise.resolve(),
        ]).catch(() => {});
      }
    };

    const gracefulShutdown = async () => {
      await cleanupSinks();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 3000);
    };

    process.once("SIGTERM", gracefulShutdown);
    process.once("SIGINT", gracefulShutdown);
  });
}

module.exports = {
  createApp,
  startServer,
};
