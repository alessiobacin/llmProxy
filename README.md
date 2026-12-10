# llmProxy

`llmProxy` is a standalone package that exposes a GitHub Copilot and multi-provider proxy with an Anthropic-compatible `/v1/messages` endpoint plus a global CLI for setup, provider management, status, logs, persistent service management, and fallback across multiple providers. It is currently optimized for Claude Code workflows.

> **v11 platform mode**: `LLMPROXY_MODE=standalone` is the default and is the recommended path for local checkout, `llmproxy run`, and the persistent user install. `LLMPROXY_MODE=platform` remains available as an explicit compatibility mode for the V11 gateway boundary on `/v1/llm/*`. Background and refactor notes: [docs/V11-REFACTOR-IMPLEMENTATION-PLAN.md](docs/V11-REFACTOR-IMPLEMENTATION-PLAN.md).

## Quick Start

### 0. One-liner install (no clone needed)

The fastest way to install `llmProxy` globally with a persistent native service:

```bash
curl -fsSL https://raw.githubusercontent.com/alessiobacin/llmProxy/main/scripts/install.sh | sh
```

Or with `wget`:

```bash
wget -qO- https://raw.githubusercontent.com/alessiobacin/llmProxy/main/scripts/install.sh | sh
```

The script automatically:

- detects the OS (macOS, Linux, Windows via Git Bash/WSL)
- verifies Node.js 22+, npm, Docker, and Docker Compose
- attempts to auto-install missing dependencies before installing `llmProxy`
- if multiple Node versions are installed, it prefers a detected `node >= 22` binary even when an older `nvm` version is first in `PATH`
- on Linux distributions that expose `nodejs` instead of `node`, it creates a temporary shim so the installer can keep using a consistent `node` command
- if the global npm prefix is system-owned, it automatically retries the package install with `sudo`
- if a writable global install is still not possible, it falls back to a user-local install under `~/.local`
- installs the latest `llmProxy` package directly from the GitHub repository tarball
- registers the native persistent service (launchd / systemd / Windows Service)
- forces a final `llmproxy service:restart` so the Docker-backed runtime is created/recreated and health-checked before the installer exits
- auto-selects English or Italian output based on your locale

> **Next step after install**: configure at least one provider with `llmproxy provider:add <provider>`. Use `copilot` only if you explicitly want GitHub Copilot OAuth.

### 1. Clone the repository (alternative)

If you are starting from scratch, clone the repository locally and enter the project directory:

```bash
git clone https://github.com/alessiobacin/llmProxy.git
cd llmProxy
```

Then install the local checkout dependencies:

```bash
pnpm install
```

If you do not have `pnpm`, install it first:

```bash
npm install -g pnpm
```

### Recommended persistent bootstrap

If you want to install the CLI persistently with a single command, you can explicitly choose between the Italian and English variants.

### Install `llmProxy` in Italian or English

#### Italian variant

Use these commands if you want the installation flow to keep showing messages and explanations in Italian:

```bash
pnpm run install:persistent-it
```

If the CLI is already available in your `PATH` because you installed it globally before, you can also use:

```bash
llmproxy install:persistent-it
```

#### English variant

Use these commands if you want the installation flow to show messages, help, and errors in English:

If you prefer using an English CLI command directly from the local checkout, you can get the same result with:

```bash
node bin/llmproxy.js install
```

If `llmproxy` is already available in your `PATH`, you can use directly:

```bash
llmproxy install
```

`llmproxy install` is an alias for `llmproxy install:persistent-en`.
If you also want the command help in English, use:

```bash
llmproxy help install
```

In short:

- Italian: `pnpm run install:persistent-it` or `llmproxy install:persistent-it`
- English: `pnpm run install:persistent-en`, `node bin/llmproxy.js install:persistent-en`, `node bin/llmproxy.js install`, or `llmproxy install`

Compatibility:

- `pnpm run install:persistent` still points to the Italian path

The bootstrap flow:

- automatically detects the supported OS (`macOS`, `Linux`, or `Windows`)
- verifies the required prerequisites before the global install starts
- prints OS-specific remediation commands when `npm`, `systemd`, Docker, or Docker Compose are missing
- installs the current CLI globally from the repository package
- removes any duplicate global wrappers
- launches `llmproxy service:start` through the newly installed global binary
- forces the persistent service defaults to `LLMPROXY_MODE=standalone` and `LLMPROXY_SERVICE_RUNTIME=native` during bootstrap

This way the persistent service always points to the final global installation starting from the local repository checkout.
For Docker-backed profiles, the installer accepts both `docker compose` and the legacy `docker-compose` binary.

### Windows support

On Windows, the persistent installation works the same way but uses **Windows Service Control Manager (`sc.exe`)** instead of systemd or launchd:

- **Prerequisites**: Node.js 22+ LTS (via [nodejs.org](https://nodejs.org)), npm, PowerShell 5.1+
- The CLI is installed globally via `npm install -g <github-tarball>` (no `sudo` needed)
- The service is registered as a native **Windows Service** with automatic start and auto-restart on crash
- Logs are written to `%APPDATA%\llmProxy\logs\`
- The service runs under the `SYSTEM` account (via the wrapper batch file) and persists across reboots

> **Note**: Run PowerShell as **Administrator** if you encounter permission issues during `npm install -g <github-tarball>`. On modern Windows (10+), standard user installs often work without elevation.

### 2. Verify runtime setup

```bash
llmproxy setup
```

Shows:

- the package data root
- the native service manager selected for the OS

### 3. Add a provider

If you want GitHub Copilot via device flow:

```bash
llmproxy provider:add copilot
```

The CLI:

1. requests a device code from GitHub
2. prints the authorization URL and code
3. waits for login completion
4. stores the provider locally

If you want an API-key provider instead, no `/login` is required:

```bash
llmproxy provider:add openrouter --api-key "$OPENROUTER_API_KEY" --model openai/gpt-4o --vision true
llmproxy provider:add meta --api-key "$MODEL_API_KEY" --model muse-spark-1.2 --vision true
llmproxy provider:add --endpoint https://api.orcarouter.ai/v1 --protocol openai --name OrcaRouter --api-key "$ORCAROUTER_API_KEY" --model deepseek/deepseek-v4.1-flash-free --vision false --free-model true
llmproxy provider:add --endpoint https://api.example.ai --protocol anthropic --name "Custom Anthropic API" --api-key "$CUSTOM_ANTHROPIC_API_KEY" --model claude-sonnet-4-5 --vision true
```

The `meta` provider talks to the Meta AI Responses API
(`https://api.meta.ai/v1/responses`). Set your key via
`export MODEL_API_KEY="<your-key>"`.

> **Note (OpenAI `max_tokens`)**: current OpenAI models (e.g. `gpt-5.6-luna`)
> reject `max_tokens`. llmProxy automatically sends `max_completion_tokens`
> for every `openai` provider request and probe.

### 4. Start in foreground

```bash
llmproxy run
```

By default the server starts on:

```text
http://127.0.0.1:7045
```

To stop only the local/dev foreground instance on `5045` from another shell:

```bash
llmproxy stop
```

### 5. Add additional providers and fallback order

```bash
llmproxy provider:available
llmproxy provider:add copilot --name "Copilot Primary"
llmproxy provider:add kimi --api-key "$KIMI_API_KEY" --model kimi-k2.5 --vision false
llmproxy provider:list
llmproxy provider:status
llmproxy provider:order kimi 2
llmproxy provider:rename kimi "Kimi Fallback"
```

### 6. Proxy Registry (Rotazione Proxy)

Puoi registrare proxy URL per usarli in rotazione quando `--proxy` viene passato senza valore:

```bash
# Aggiungi un proxy (l'id del proxy è il dominio/hostname dell'URL)
llmproxy proxy:add http://user:pass@proxy.esempio.com:10001

# --name è solo un'etichetta leggibile, non l'id: per rimuovere/riordinare usa il dominio
llmproxy proxy:add http://user:pass@proxy.esempio.com:10001 --name "Proxy primario"

# Riaggiungere lo stesso dominio sovrascrive l'URL esistente (upsert voluto)
llmproxy proxy:add http://user:pass@proxy.esempio.com:9999 --name "Proxy primario"

# Elenca proxy registrati
llmproxy proxy:list

# Testa tutti i proxy
llmproxy proxy:test

# Riordina proxy (primo = prioritario in failover)
llmproxy proxy:reorder proxy.esempio.com proxy-b.com

# Rimuovi un proxy (per ID = dominio)
llmproxy proxy:remove proxy.esempio.com
```

**Usare la rotazione in un provider:**

```bash
# --proxy senza valore = rotazione automatica su tutti i proxy registrati
llmproxy provider:add opencode --name "bacin2" --api-key "<key>" --model deepseek-v4-flash-free --vision false --proxy --free-model
```

Il provider ruoterà in failover sequenziale: prova il primo proxy, se fallisce passa al successivo.

**Compatibilità:** `--proxy <url>` con valore esplicito continua a funzionare come prima (proxy specifico sul provider).

```bash
# --proxy con URL = proxy specifico (comportamento esistente)
llmproxy provider:add opencode --name "bacin2" --api-key "<key>" --model deepseek-v4-flash-free --proxy "http://user:pass@host:7064" --vision false --free-model
```

Per testare tutti i provider attraverso tutti i proxy registrati:

```bash
llmproxy provider:test --all-proxies
```

### 7. Install as a persistent service

```bash
llmproxy service:start
```

Or, if you want global installation plus service activation in one step:

```bash
pnpm run install:persistent-it
```

For the same flow in English:

```bash
pnpm run install:persistent-en
```

On macOS this creates and loads a user `LaunchAgent`.
On Linux this creates and enables a `systemd --user` service.

### 8. Configure Claude Code with the desired model

```bash
llmproxy models:list
llmproxy claude:setup --model 2
```

### 9. Service status and logs

```bash
llmproxy status
llmproxy test
llmproxy test -i
llmproxy test --all-providers
llmproxy test -i --all-providers
llmproxy stats
llmproxy logs
llmproxy logs --follow
llmproxy help
llmproxy version
```

## Configure Claude Code

If you want to use `llmProxy` as the backend for Claude Code, you need to point Claude to the local proxy instead of the direct Anthropic endpoint.

In the project where you want to use Claude Code, you can automatically configure `.claude/settings.json` by running:

```bash
llmproxy models:list
llmproxy claude:setup --model 2
```

The command creates or updates `.claude/settings.json` in the current folder by merging the `env` section with values compatible with `llmProxy`.
`ANTHROPIC_AUTH_TOKEN` is handled automatically and is written only to the global Claude settings in `~/.claude/settings.json`, so you do not need to add it manually to the project file.
The `--model` option accepts the numeric index from `llmproxy models:list`.
When you are authenticated, `llmproxy models:list` reads the live catalog from GitHub Copilot and stores it in the local cache, so the index reflects the models actually available for your account.

If you prefer manual configuration, set both the top-level `model` field and the `env` section consistently:

```json
{
  "model": "llmProxy",
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:5045",
    "API_TIMEOUT_MS": "3000000",
    "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS": "1"
  }
}
```

### `LLMPROXY_REORDERING`

Service-scoped variable (read from the running proxy's own environment, not per-project `.claude/settings.json`).

> **⚠️ FORMATO:** Separatore obbligatorio: `-` (trattino). NO virgole, NO spazi.
> **✅ Valori ammessi:** `price` (costo), `power` (potenza/coding_index), `speed` (velocità/latenza)
> **✅ Esempi validi:** `LLMPROXY_REORDERING=price-speed-power`, `LLMPROXY_REORDERING=speed`, `LLMPROXY_REORDERING=power-price`
> **❌ Errato:** `price,power,speed` (usa trattini!), `powe` (non esiste), `price-price` (niente duplicati)

Supported values: an ordered, `-`-separated list of criteria, most important first. Valid tokens: `price`, `power`, `speed`. Any subset is allowed (e.g. just `price`).

Related variable:

- `LLMPROXY_REORDERING_MINUTES=<n>` — how often the reordering cycle runs (default `5` when `LLMPROXY_REORDERING` is set)

What it does:

- every `LLMPROXY_REORDERING_MINUTES` minutes, ranks all registered providers using live data and persists the result as the new provider fallback order
- `price`: real cost from the CloudPrice pricing API (`free_model=true` providers count as cost `0`)
- `power`: real `coding_index` benchmark score from the CloudPrice benchmarks API
- `speed`: median latency from up to three minimal, model-native inference probes per provider (`max_tokens: 1`, or the provider's equivalent)
- scheduled cycle failures are written to the service error log; individual failed speed probes are excluded from the median
- providers missing data for a given criterion rank last on that criterion only — ranking still proceeds using the remaining criteria
- the persisted order is the single source of truth: it's what `llmproxy provider:list` shows, what `/v1/messages` fallback uses, and what a manual `llmproxy provider:order` sets until the next automatic cycle

Important:

- if `LLMPROXY_REORDERING` is unset or empty, no automatic reordering happens — the order stays whatever was last set manually
- run `llmproxy provider:reorder` to force an immediate cycle without waiting for the timer

### Example service `.env`

```
LLMPROXY_REORDERING=price-speed-power
LLMPROXY_REORDERING_MINUTES=5
```

In this configuration, every 5 minutes the proxy re-ranks providers: cheapest (free) first; among equal-cost providers, fastest measured latency next; among equal-cost-and-speed providers, highest coding benchmark score last.

### Parallel requests and provider load balancing

When many inferences run at the same time, llmProxy no longer sends all of them to the first provider. It keeps live, in-process state per provider and orders the candidates for every request:

1. providers with spare capacity, in the configured (or auto-reordered) order — with no load the order is exactly the configured one;
2. providers at their concurrency limit, least loaded first (they are still used if nothing else is available, never rejected by the proxy);
3. providers in cooldown, soonest recovery first.

A provider enters cooldown after `429` (honouring `Retry-After`, otherwise exponential backoff 5s→60s), `402` (5 min), `401`/`403` (60 s), `500/502/503/504/529` and network errors (3s→30s backoff). A successful answer clears the cooldown. Client errors such as `400`/`404` never trigger a cooldown. If every provider is cooling down and one recovers within the queue budget, the request waits for it instead of failing.

- `LLMPROXY_PROVIDER_MAX_CONCURRENT=<n>` — preferred in-flight requests per provider before traffic spills to the next one (default `4`, `0` = no cap). A provider record may carry its own `max_concurrent`.
- `LLMPROXY_PROVIDER_QUEUE_MS=<ms>` — maximum time a request waits when all providers are cooling down and one is about to recover (default `5000`, `0` = never wait).

Both are hot-reloadable (`llmproxy config:set ... --scope service`). Live state: `GET /api/providers/load`.

**Accounts out of quota or credit sink to the bottom, with no timer.** When an upstream answers `402`, or `429` with a usage-limit/insufficient-balance message (or a `429` without `Retry-After`), the account is marked exhausted: since credits do not come back in a few minutes, it is not retried on a schedule. It stays at the end of the call order until **every** account is exhausted; then they are retried oldest failure first. The only expiry is a reset time announced by the provider itself (e.g. "resets in 2d 8h"). Healthy accounts stay on top, so after the first request that discovers the exhausted ones the following requests try a single account. A successful answer clears the state at once, and it is saved in `provider-health.json` (service data folder) so it survives restarts. A `429` with a short `Retry-After`, and any other failure (`5xx`, network, timeout), remain a brief cooldown (3s growing to 60s). When an account becomes exhausted llmProxy sends a SendGrid email (`provider_credit_exhausted`) that includes a table with the situation of **all** providers. See the live state with `llmp providers:health` (`GET /v1/providers/health`, also available on the Docker service, where `/api/*` is not registered); `POST /api/providers/load/reset` (body `{"id":"<account>"}`, or empty for all) lifts the state manually, e.g. after a top-up.

### Choosing the LLM: auto, group or account preference

The model selector of a client (`GET /v1/models`) offers three kinds of choices:

| Choice | Id in the selector | What llmProxy does |
|---|---|---|
| Auto | `llmproxy` | picks by itself among all providers (order, load, fallback) |
| Group of accounts | `group:<name>` | spreads the traffic over **all the accounts that serve that LLM**, balancing the load; failover stays inside the group |
| Account preference | `<model>@<account id>` | starts with that account; falls back if it is unavailable |

Example: 3 OpenCode accounts on one model and 4 on another give `1` (auto) `+ 2` (groups) `+ 7` (accounts) `= 10` options. A client can use one group for a task and the other group for the next one.

**How groups are formed**

- *Automatic*: accounts whose default model is identical form a group named after the model (at least two accounts; a lone account is only listed as an account).
- *Manual*: `llmproxy provider:update <id> --group <name>` puts an account in a named group (`--group none` removes it). A manual group wins over the automatic one and is listed even with a single account. Names are normalized (lowercase, spaces become `-`).
- `llmproxy provider:groups` (or `GET /api/providers/groups`) lists every group with its accounts and the label to pick in the client; `provider:list` shows `group=` for each account that belongs to one.
- Disabled accounts and accounts without credentials never join a group. The model id is what counts: the same model served through different vendors with the same id is one group; use `--group` to keep them apart or to merge differently named ids.

**Selecting from a project**: set `ANTHROPIC_DEFAULT_MODEL=group:<name>` (or `model@account`) in `.claude/settings.json`.

**Rules to know**

- A group request is served **only** by the accounts of that group, with the model of each account; if every account of the group fails the request fails, it never silently falls onto another model.
- An unknown group answers `404` with code `UNKNOWN_MODEL_GROUP` and lists the groups that exist.
- Within the accounts serving the same model the **least loaded one goes first** (ties keep the configured order), so a burst of new sessions lands on different accounts; accounts marked `free_model` accept fewer parallel requests (`LLMPROXY_PROVIDER_FREE_MAX_CONCURRENT`, default 2). A session stays on the exact account that last served it while that account is available, even across provider kinds. If it is cooling, exhausted, saturated, or fails, routing falls back; the first successful fallback becomes the session's preferred account. Session affinity is retained for up to 7 days and survives service restarts.
- A bare model name works as the group too: asking for `ernie-5.5-flash` (or just `ernie`, if it names exactly one group) balances over the accounts serving that model and fails over between them, never onto another model. Provider kinds/ids (`deepseek`, `opencode`) and ambiguous prefixes keep their usual meaning.
- Inside a group the load balancer above applies (`LLMPROXY_PROVIDER_MAX_CONCURRENT`, cooldowns, queue), so a burst on `group:<name>` is spread over its accounts.
- The older `provider:model` labels keep routing as before; they are simply no longer listed in the catalog.

### Image and video generation (kie.ai)

llmProxy can generate images and videos through [kie.ai](https://kie.ai), with the standard OpenAI endpoints and, for Anthropic clients, through `/v1/messages`. Add the account and say what it makes:

```bash
llmproxy provider:add kie --api-key <key> --img --vid              # images and video
llmproxy provider:add kie --api-key <key> --img nano-banana-pro    # images only, with a default model
llmproxy provider:update kie --vid true --vid-model veo3           # change it later
```

`--img` enables image generation and `--vid` video generation; a model after the flag (or `--img-model` / `--vid-model`) sets the account's default (otherwise `nano-banana-2` for images and `veo3_fast` for video). The key is checked against the kie.ai credit balance before it is saved, and `provider:list` shows `img=` / `vid=`. A media account **never takes part in chat requests** and is not listed in `/v1/models`.

| Endpoint | Standard | Notes |
| --- | --- | --- |
| `POST /v1/images/generations` | OpenAI Images | `prompt`, `model`, `n` (max 4), `size` (mapped to the closest aspect ratio), `response_format` (`url` or `b64_json`). Generic OpenAI names (`dall-e-3`, `gpt-image-1`) use the account's default model; any kie.ai model id passes through (`flux-2/pro-text-to-image`, `seedream/...`). Extensions: `provider` pins one account, `extra_body` is merged into the model input, `image_urls` adds reference images. |
| `POST /v1/videos` | OpenAI Videos | Returns `{id, object:"video", status:"queued"}` immediately. `model` (`veo3_fast`, `veo3`, `kling/...`, `sora-2` = default), `prompt`, `size`, `seconds`. |
| `GET /v1/videos/{id}` | OpenAI Videos | `queued` / `in_progress` / `completed` / `failed`. |
| `GET /v1/videos/{id}/content` | OpenAI Videos | `302` to the finished file (`409` while it is not ready). |
| `POST /v1/messages` | Anthropic Messages | Anthropic has no image/video generation API: when `model` is an image or video model (`nano-banana-2`, `veo3_fast`, `kling/...`, an account's default model, or `image:<model>` / `video:<model>`), llmProxy generates it and answers with a normal Messages response (or SSE events with `stream: true`) whose text holds the file URL, as a markdown image for pictures. |

Media requests use the same balancing as chat: simultaneous requests spread over the media accounts, an account that is out of credit (`402`) is put at the bottom until all are exhausted (and the SendGrid alert fires), and the next account is tried automatically. Files are kept by kie.ai for 14 days. `LLMPROXY_MEDIA_WAIT_MS` (default 180 s) bounds how long image requests wait; see [`llmproxy_settings.md`](llmproxy_settings.md).

### Provider-targeted model preferences and fallback chain

You can route different models to different providers directly from `ANTHROPIC_DEFAULT_MODEL` using a comma-separated list. Two syntaxes are supported:

**Provider:model** (colon separator) — specify model per provider:
```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:5045",
    "ANTHROPIC_DEFAULT_MODEL": "copilot:gpt-5.4,kimi:kimi-k2.5",
    "API_TIMEOUT_MS": "3000000",
    "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS": "1"
  },
  "model": "llmProxy"
}
```

**provider#model** (hash separator) — force a specific provider as first in the list:
```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:7045",
    "ANTHROPIC_DEFAULT_MODEL": "openrouter#deepseek-v4-flash"
  }
}
```

The `#` separator avoids ambiguity with model names containing `/` (e.g. `tencent/hy3:free`). When you use `provider#model`:

- The **specified provider** is moved to the **top of the effective provider list** — it becomes the first fallback candidate.
- `llmproxy provider:list` shows `(override: provider#model)` and the provider appears first in the displayed chain.
- The remaining providers follow in their configured order (or reordering order if `LLMPROXY_REORDERING` is active).
- This is ideal when you want a specific provider (e.g. `openrouter`) to always be tried first for a project, without changing the global provider order.

How it works:

- `copilot:gpt-5.4,kimi:kimi-k2.5` means: use `gpt-5.4` when the active provider is Copilot, and use `kimi-k2.5` when the request falls back to Kimi.
- Precedence is explicit: project override from `.claude/settings.json` `ANTHROPIC_DEFAULT_MODEL` > provider/model chain explicitly sent in the request > provider `default_model` and user fallback order.
- If the chain is partial, llmProxy appends the remaining configured providers in the user's current order and uses each provider's `default_model`.
- Inside a project with `ANTHROPIC_DEFAULT_MODEL`, `llmproxy provider:list` shows the effective execution chain in the real order used by fallback.
- On retryable failures (for example `401`, `408`, `429`, many `5xx`, network errors, or invalid model errors), `llmProxy` moves to the next provider.
- `model` can be a UI label such as `llmProxy`; routing logic is driven by `ANTHROPIC_DEFAULT_MODEL` and provider defaults.

Example setup flow:

```bash
llmproxy provider:add default --name "Default GitHub Copilot" --model "gpt-5.4"
llmproxy provider:add kimi --provider kimi --api-key "$KIMI_API_KEY" --model "kimi-k2.5"
llmproxy provider:order default 1
llmproxy provider:order kimi 2
llmproxy provider:order qwen 3
llmproxy provider:list
```

### Meaning of the variables

- `model`
  This is mainly the label Claude Code shows in the UI/session. You can keep it as `llmProxy`.

- `ANTHROPIC_BASE_URL`
  It must point to the `llmProxy` service. The default for this package is `http://127.0.0.1:5045`.
- `ANTHROPIC_DEFAULT_MODEL`
  Optional. Use it only when you want project-local routing overrides such as a single model or a provider chain like `copilot:gpt-5.4,kimi:kimi-k2.5`.
- `API_TIMEOUT_MS`
  You can keep a high timeout if you want to avoid premature timeouts on long tasks.
- `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS`
  Useful if you want more predictable behavior in Claude Code.
  Optional. Default: disabled when unset. Set it to `1`, `true`, `yes`, or `on` to ask llmProxy to inject a concise-answer instruction on every proxied inference for that project.

### Differences from other local configurations

If you were already using another local proxy or a previous Claude Code configuration, here are the important differences:

- `ANTHROPIC_BASE_URL` must point to the `llmProxy` service
- `model` can be a stable UI label (`llmProxy`) and does not need to match the routing chain
- `ANTHROPIC_DEFAULT_MODEL` is optional and should be set only if you want project-local routing overrides
- PM2 is not needed: the persistent service is managed by the native service manager (`launchd` or `systemd --user`)

If `ANTHROPIC_DEFAULT_MODEL` is empty or omitted:

- `llmProxy` does not derive a provider chain from `model: llmProxy`.
- Routing falls back to request model and/or provider `default_model` values (if configured with `provider:add ... --model ...`).
- If neither is available, Copilot path falls back to the internal default mapped model.

Minimal example:

```json
{
  "model": "llmProxy",
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:5045"
  }
}
```

Project-local override example:

```json
{
  "model": "llmProxy",
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:5045",
    "ANTHROPIC_DEFAULT_MODEL": "claude-sonnet-4.5"
  }
}
```

### Recommended sequence

1. install or start `llmProxy`
2. run `llmproxy provider:add copilot`
3. run `llmproxy service:start` or `llmproxy run`
4. run `llmproxy models:list`
5. run `llmproxy claude:setup --model <index>` in the project where you want to use Claude Code
6. reopen Claude Code or restart the tool session

## HTTP Endpoints

In addition to the core endpoints (`/health`, `/auth/status`, `/auth/logout`, `/v1/messages`), `llmProxy` also exposes REST endpoints for runtime CLI commands.

### Billing attribution context for `/v1/llm/*`

For platform-facing endpoints (`/v1/llm/messages`, `/v1/llm/chat/completions`, `/v1/llm/responses`) the caller must provide a hierarchy context for chargeback attribution.

Always required in `X-Hierarchy-Context`:

- `master_company`
- `project_id`
- `scope_type`
- `scope_id`

Optional, depending on the billing hierarchy:

- `tenant_id` — present when the masterCompany provides the SaaS platform to a tenant
- `client_id` — present when the project belongs to a client (of the masterCompany or of a tenant)

Optional user identity fields (per org level):

- `user_id` — generic identifier for the end-user within the current scope (backward-compatible alias)
- `master_user_id` — user ID within the masterCompany identity system
- `tenant_user_id` — user ID within the tenant identity system
- `client_user_id` — user ID within the client identity system
- `project_user_id` — user ID within the project identity system

All `*_user_id` fields are optional and independent of each other. They are emitted as-is in metering records for chargeback attribution at the user level.

Valid combinations:

| Scenario | Required fields |
|---|---|
| MC direct project | `master_company` + `project_id` |
| Tenant project | `master_company` + `tenant_id` + `project_id` |
| MC → direct client | `master_company` + `client_id` + `project_id` |
| Full chain | `master_company` + `tenant_id` + `client_id` + `project_id` |

Example (full chain with per-level user IDs):

```http
X-Hierarchy-Context: {"scope_type":"project","scope_id":"p-1","master_company":"mc-1","tenant_id":"t-1","client_id":"c-1","project_id":"p-1","master_user_id":"u-mc","tenant_user_id":"u-tenant","client_user_id":"u-client","project_user_id":"u-project"}
```

Example (MC direct client, no tenant, with user identity):

```http
X-Hierarchy-Context: {"scope_type":"project","scope_id":"p-1","master_company":"mc-1","client_id":"c-1","project_id":"p-1","master_user_id":"u-mc","project_user_id":"u-project"}
```

Optional metering dimensions can be sent via `X-Metering-Context` under `custom_dimensions` and are emitted in metering records:

```http
X-Metering-Context: {"caller_module":"orchestrator-v10","operation_id":"op-777","cost_accounting_required":true,"custom_dimensions":{"workflow":"content-generation"}}
```

Standard response format for runtime REST endpoints:

```json
{
  "success": true,
  "exitCode": 0,
  "command": "status",
  "data": {
    "output": "...",
    "error": "..."
  },
  "timestamp": "2026-04-24T12:00:00.000Z"
}
```

`success=true` means `exitCode=0`. For application-level command failures, the API returns `400` with `success=false`.

### Metering query API (platform mode)

When the proxy runs in platform mode (`LLMPROXY_MODE=platform`), every proxied request is appended as a JSON line to the metering sink file. Two HTTP endpoints let you query that data without having to parse the file directly.

#### `GET /v1/llm/metering` — paginated record list

Returns raw metering records. Each record is an audit-ready snapshot of a single inference request:

| Field | Description |
|---|---|
| `timestamp` | UTC ISO 8601, when the response was sent |
| `request_id` | Proxy-generated unique ID (`req_<16 hex chars>`) |
| `trace_id` | Caller-supplied `X-Trace-Id`, for correlation |
| `provider` / `model_used` | What actually served the request |
| `duration_ms` | Wall-clock latency from receipt to response |
| `success` / `error_code` | Outcome |
| `tokens_input` / `tokens_output` | Token counts; input includes cache-read and cache-write tokens |
| `cache_read_tokens` / `cache_write_tokens` | Provider-reported prompt-cache token counts (zero when the provider reports no cache usage) |
| `fallback_count` | How many providers were tried before success |
| `master_company` / `tenant_id` / `client_id` / `project_id` | Billing hierarchy |
| `scope_type` / `scope_id` | Current billing scope |
| `master_user_id` / `tenant_user_id` / `client_user_id` / `project_user_id` | Per-level end-user IDs |
| `caller_module` / `operation_id` / `custom_dimensions` | Metering context dimensions |
| `agent` / `mansione` / `task_id` | Agent-level dimensions (from `custom_dimensions`) |

**Contratto di emissione sulle richieste fallite:**

- Un fallimento a **livello provider** (HTTP 4xx/5xx dal provider, o errore di rete nel trasporto) produce **sempre** un record metering con `success: false` e `error_code` corrispondente (`AUTH_REQUIRED`, `HTTP_<status>`, `NETWORK_ERROR`); quando nessun altro provider/modello/proxy può salvare la richiesta, il record terminale porta l'`error_code` dell'**ultimo tentativo** effettuato. `logs` e `GET /v1/llm/metering?success=false` riflettono questi record.
- Se il loop dei provider termina **senza alcun tentativo** (es. richiesta con immagini e nessun provider vision-capable: tutti i provider vengono saltati), viene emesso un record `success: false` con `error_code: PROVIDER_FALLBACK_EXHAUSTED` — l'unico caso in cui quel codice compare.

**Query parameters** (all optional):

| Parameter | Type | Description |
|---|---|---|
| `limit` | integer 1–1000 | Records per page (default `100`) |
| `offset` | integer ≥ 0 | Skip N records (default `0`) |
| `order` | `desc` \| `asc` | Newest first (default) or oldest first |
| `from` | ISO 8601 | Filter: `timestamp >= from` |
| `to` | ISO 8601 | Filter: `timestamp <= to` |
| `success` | `true` \| `false` | Filter by outcome |
| `project_id` | string | Exact-match filter |
| `tenant_id` | string | Exact-match filter |
| `client_id` | string | Exact-match filter |
| `master_company` | string | Exact-match filter |
| `scope_type` | string | Exact-match filter |
| `scope_id` | string | Exact-match filter |
| `provider` | string | Exact-match filter |
| `master_user_id` / `tenant_user_id` / `client_user_id` / `project_user_id` / `user_id` | string | Exact-match per-level user filter |
| `request_id` | string | Look up a single specific request |

**Example — last 20 requests for a project:**

```http
GET /v1/llm/metering?project_id=p-1&limit=20&order=desc
```

**Example — failed requests in a time window:**

```http
GET /v1/llm/metering?success=false&from=2026-05-01T00:00:00Z&to=2026-05-01T23:59:59Z
```

**Response shape:**

```json
{
  "records": [ /* array of MeteringRecord */ ],
  "total": 142,
  "limit": 20,
  "offset": 0,
  "order": "desc"
}
```

`total` is the count of all records matching the filters (not just the current page). Use `offset` for pagination:

```
page 1: offset=0,  limit=20  → records 0–19
page 2: offset=20, limit=20  → records 20–39
```

#### `GET /v1/llm/metering/stats` — aggregate statistics

Accepts the same filter parameters as the list endpoint (pagination params are ignored). Returns aggregate statistics over the entire filtered record set:

**Example — cost summary for a project, current month:**

```http
GET /v1/llm/metering/stats?project_id=p-1&from=2026-05-01T00:00:00Z
```

**Response shape:**

```json
{
  "filtered_total": 1284,
  "total_requests": 1284,
  "success_count": 1279,
  "error_count": 5,
  "total_tokens_input": 4820000,
  "total_tokens_output": 612000,
  "total_tokens": 5432000,
  "avg_tokens_input": 3754,
  "avg_tokens_output": 477,
  "avg_duration_ms": 1823,
  "p50_duration_ms": 1640,
  "p95_duration_ms": 4210,
  "earliest_timestamp": "2026-05-01T08:12:43.000Z",
  "latest_timestamp": "2026-05-04T17:58:02.000Z",
  "by_provider": {
    "copilot": { "requests": 1001, "tokens_input": 3800000, "tokens_output": 490000 },
    "openai":  { "requests":  283, "tokens_input": 1020000, "tokens_output": 122000 }
  },
  "by_scope_type": {
    "project": { "requests": 1284, "tokens_input": 4820000, "tokens_output": 612000 }
  },
  "by_project_id": {
    "p-1": { "requests": 1284, "tokens_input": 4820000, "tokens_output": 612000 }
  }
}
```

**Notes:**
- Both endpoints return `404` if the proxy is not in platform mode.
- The JSONL file is read on every HTTP request — no in-memory cache is maintained.
- Records are appended in chronological order; `order=desc` reverses the slice after filtering.
- Fields are redacted of sensitive content (message bodies, API keys) before being written to disk, so the stored records do not contain prompt text.

### Health

```http
GET /health
```

Example response:

```json
{
  "ok": true,
  "authenticated": true
}
```

### Local auth status

```http
GET /auth/status
```

### Local logout

```http
POST /auth/logout
```

### Provider registry (`/v1/llm/providers`)

Platform-facing provider registry, separate from the local `copilot-token.json` credential store. It is persisted in `provider-registry.json` inside the data root and is used by platform-mode routing; entries are not automatically mirrored to the CLI provider list.

```http
GET    /v1/llm/providers
POST   /v1/llm/providers
DELETE /v1/llm/providers/{id}
```

- `GET /v1/llm/providers` returns `{ entries: [...] }`, optionally filtered by `scope_type`, `scope_id` or `provider` query parameters.
- `POST /v1/llm/providers` upserts an entry; in platform mode the HierarchyContext is required (`400 HIERARCHY_CONTEXT_REQUIRED` if missing) and tenant ownership is enforced (`403 AUTH_REQUIRED` if not admin/owner).
- `DELETE /v1/llm/providers/{id}` removes an entry and returns `404 NOT_FOUND` when it does not exist.

### Runtime API (CLI via REST)

The CLI progressively uses this REST control plane as its primary path when the local service is reachable. Bootstrap commands that may run before the service exists (`run`, `service:start`, install flows) keep a local fallback.

```http
GET  /api/version
GET  /api/help
GET  /api/help?command=status
GET  /api/setup
GET  /api/release-notes

POST /api/auth/login
POST /api/auth/logout

GET  /api/service/status
POST /api/service/start
POST /api/service/stop
POST /api/service/restart
POST /api/service/runtime

GET  /api/logs
GET  /api/logs/stream
GET  /api/models
POST /api/model/set
POST /api/test
POST /api/claude/setup
POST /api/pi/setup
POST /api/vscode/chat/setup
POST /api/vscode/claude/setup

GET    /api/providers
GET    /api/providers/available
GET    /api/providers/status
GET    /api/providers/load
GET    /api/providers/groups
GET    /api/providers/usage
GET    /api/providers/usage/report
POST   /api/providers/{id}/login
POST   /api/providers/{id}/api-key
POST   /api/providers/order
POST   /api/providers/reorder
POST   /api/providers/{id}/rename
PATCH  /api/providers/{id}
DELETE /api/providers/{id}

GET    /api/stats

GET    /api/config
GET    /api/config/{key}
POST   /api/config/{key}
DELETE /api/config/{key}

POST   /api/update
POST   /api/uninstall
```

Operational notes:

- `GET /api/logs` is a snapshot (static tail).
- `GET /api/logs?follow=true` is **not supported**: it returns `400` with an explicit message. Use `GET /api/logs/stream` (SSE) for live tailing.
- `GET /api/logs/stream` is live streaming via Server-Sent Events (SSE).
- optional `intervalMs` query on `/api/logs/stream` (minimum 200ms).
- `GET /api/config` and `GET /api/config/{key}` require a resolvable project path: pass `projectPath` (query/body) or the `x-project-path` header, otherwise the API returns `403 PROJECT_PATH_NOT_ALLOWED`.
- Config keys are **scope-bound**: reading or writing a service-scope key (e.g. `LLMPROXY_ENV`) without `scope=service` fails with `400`. The same applies to `config:get <key>` on the CLI for service-scope keys: pass `--scope service`.
- `POST /api/config/{key}` with a `restartRequired` key returns `"restarting": true` and schedules a service restart (200 ms); `DBLAYER_URL`, `EVENTBUS_URL`, `LLMPROXY_SENDGRID_*` and `LLMPROXY_REORDERING` are hot-reloadable and reconfigure sinks without restart.
- `POST /api/claude/setup` accepts JSON body:

```json
{
  "projectPath": "/absolute/project/path",
  "model": "2"
}
```

- `POST /api/providers/order` accepts:

```json
{
  "id": "backup",
  "position": 1
}
```

- `POST /api/providers/{id}/rename` accepts:

```json
{
  "name": "Backup EU"
}
```

- `PATCH /api/providers/{id}` updates provider metadata and accepts an explicit `patch` envelope — flat fields are rejected with `400`:

```json
{
  "patch": {
    "vision": false,
    "free_model": true,
    "name": "My renamed provider"
  }
}
```

- `DELETE /api/providers/{id}` returns `200` on success and `404` (CLI-style payload, `success: false`, `Provider non trovato`) when the provider does not exist.

- `POST /api/providers/{id}/api-key` sets an API-key credential for a known provider (non-Copilot):

```json
{
  "api_key": "sk-...",
  "name": "My OpenRouter key"
}
```

- Inbound API-key gate: when `LLMPROXY_API_KEY` is configured (or in production), all endpoints except `/health`, `/auth/logout`, `/v1/llm/health`, `/v1/models` require `Authorization: Bearer <key>` or `x-api-key: <key>`.

### Anthropic + OpenAI compatibility: how it works

llmProxy speaks three client dialects on one port and can reach providers that speak either of two upstream dialects. Internally every request is normalised to the Anthropic Messages shape, routed through the same provider selection, load balancing and fallback chain, and converted back to the dialect the client used.

| Client dialect | Route (standalone) | Route (platform, hierarchy headers required) |
|---|---|---|
| Anthropic Messages | `POST /v1/messages` | `POST /v1/llm/messages` |
| OpenAI Chat Completions | `POST /v1/chat/completions` | `POST /v1/llm/chat/completions` |
| OpenAI Responses | `POST /v1/responses` | `POST /v1/llm/responses` |
| Model catalog | `GET /v1/models`, `GET /v1/models/:id` | — |

```text
Anthropic client ─┐                                   ┌─ openai-chat providers (translated)
OpenAI Chat client ├─> canonical Anthropic request ─> provider selection ─> load balancer ─> fallback chain
OpenAI Responses ──┘                                   └─ anthropic-messages providers (native pass-through)
        ^                                                          │
        └──────── response / SSE stream converted back to the client's own dialect <┘
```

- **Streaming** works in every combination: Anthropic SSE events, OpenAI `chat.completion.chunk` ending with `data: [DONE]`, and Responses events (`response.created`, `response.output_text.delta`, `response.completed`).
- **Tools** round-trip in both directions: OpenAI `tool_calls` / `role: "tool"` messages and Anthropic `tool_use` / `tool_result` blocks are translated to whichever dialect the upstream provider speaks.
- **Upstream headers** follow the provider: `Authorization: Bearer` for OpenAI-style providers, `x-api-key` plus `anthropic-version` for Anthropic-style providers (`anthropic`, and the OpenCode Go models that use the Messages endpoint).
- **Inbound auth** (when the gate is active): `Authorization: Bearer <LLMPROXY_API_KEY>` or `x-api-key: <LLMPROXY_API_KEY>`, on every dialect.
- **Choosing a model**: use `llmproxy` (or `llmproxy auto`) for dynamic routing, or force one with `provider:model`, `provider#model`, `model@provider`, or the `provider` field in the body. Failures fall through the ordered provider chain, and the failover rules described in [Parallel requests and provider load balancing](#parallel-requests-and-provider-load-balancing) apply to all three dialects.
- **Not implemented**: Assistants, embeddings, files, batches, fine-tuning.

The whole matrix (3 client dialects × 2 upstream dialects, streaming and non-streaming, tool calls and tool results) is covered end to end with real HTTP sockets in `tests/e2e-dual-compat.test.js`.

### Anthropic-compatible proxy

```http
POST /v1/messages
```

Minimal example body:

```json
{
  "model": "claude-sonnet-4-5",
  "stream": false,
  "max_tokens": 128,
  "messages": [
    {
      "role": "user",
      "content": [
        {
          "type": "text",
          "text": "Hello"
        }
      ]
    }
  ]
}
```

To improve logging for the calling project, add this header when possible:

```http
x-project-path: /absolute/path/to/project
```

### OpenAI-compatible provider (for generic clients)

`llmProxy` exposes an OpenAI-compatible surface. Any client that accepts a custom OpenAI **Chat Completions** base URL can use it as a provider: VS Code Copilot Chat, OpenCode, OpenAI-compatible SDKs, LangChain and generic scripts. Nothing is Anthropic-specific on this surface: request/response bodies, streaming chunks and errors follow the OpenAI shapes.

This means “OpenAI-compatible” at the Chat Completions and Responses layers, not a promise to implement every OpenAI product API (such as Assistants, embeddings, files, batches, or fine-tuning).

#### Base URL and auth

- Base URL: `http://127.0.0.1:5045/v1` (`6045` staging, `7045` production).
- Auth: when the inbound gate is active (`LLMPROXY_API_KEY` configured, or production), send `Authorization: Bearer <LLMPROXY_API_KEY>` (an `x-api-key: <key>` header works too). `GET /v1/models` stays public even with the gate active, so clients can always fetch the catalog first.

#### `GET /v1/models` — live model catalog

Returns an OpenAI list with the virtual dynamic-routing model `llmproxy`, one `group:<name>` entry for each group of accounts serving the same LLM, and one `<model>@<account id>` entry for each configured account (see [Choosing the LLM](#choosing-the-llm-auto-group-or-single-account)):

```http
GET /v1/models
```

```json
{
  "object": "list",
  "data": [
    { "id": "llmproxy", "object": "model", "created": 1796112000, "owned_by": "llmproxy" },
    { "id": "group:deepseek-v4-flash", "object": "model", "created": 1796112000, "owned_by": "llmproxy" },
    { "id": "deepseek-v4-flash@opencode-bacin", "object": "model", "created": 1796112000, "owned_by": "opencode" }
  ]
}
```

Choose the id according to the desired behavior:

- `llmproxy`: dynamic routing. LLMProxy picks from the current provider order, applies its routing rules, and falls back when needed. This is the recommended default model for a client.
- `group:<name>`: spreads the request over every account of that group (same LLM, different accounts), balancing the load.
- `<model>@<account id>`: prefers that account for the session, for example `deepseek-v4-flash@opencode-bacin`; if it fails or is unavailable, llmProxy falls back and keeps the successful account for later turns.

The endpoint is live: adding or removing a provider immediately changes the API catalog. Clients that cache models need to refresh their cache or model list.

For **Codex CLI ≥ 0.152**, `GET /v1/models` also returns a catalog decoded with the strict `ModelInfo` schema (`codex-rs/protocol/src/openai_models.rs`): every entry carries the mandatory fields (`truncation_policy`, `model_messages.instructions_template`, `service_tiers` with `priority`/`flex`, `shell_type`, reasoning levels, …) so Codex refreshes the model list without `missing field` decode errors or client-side metadata fallback.

#### `POST /v1/chat/completions` — streaming and non-streaming

Standard OpenAI Chat Completions request with `stream: true` or `stream: false`:

```bash
curl http://127.0.0.1:5045/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $LLMPROXY_API_KEY" \
  -d '{
    "model": "llmproxy",
    "stream": true,
    "stream_options": { "include_usage": true },
    "messages": [{ "role": "user", "content": "Ciao dal proxy" }]
  }'
```

- **Streaming** (`stream: true`): responds `Content-Type: text/event-stream` and emits OpenAI `chat.completion.chunk` SSE events — first chunk carries `delta: {"role":"assistant"}`, text deltas carry `delta: {"content": ...}`, the final chunk carries `finish_reason` (`stop`, `length` or `tool_calls`) and, when `stream_options.include_usage` is `true`, an extra `choices: []` chunk with `usage` right before `data: [DONE]`.
- **Reasoning models**: thinking deltas are forwarded as `delta: {"reasoning_content": ...}` (extension used by DeepSeek-R1/Kimi-style clients; plain OpenAI clients simply reach `content` afterwards).
- **Tool calls**: OpenAI `tools`/`tool_choice` are translated to the upstream protocol; streamed tool calls arrive as `delta: {"tool_calls":[{"index":0,"type":"function","id":...,"function":{"name":...,"arguments":...}}]}` with `finish_reason: "tool_calls"`.
- **Errors**: failures return the OpenAI error envelope — `{"error": {"message": ..., "type": ..., "code": ...}}` (e.g. `401` → `type: "authentication_error"`, `code: "invalid_api_key"`) — never the Anthropic-style `{"type":"error",...}` envelope.

Non-streaming responses are plain OpenAI `chat.completion` objects (the `model` field echoes the upstream model actually used).

#### `POST /v1/responses` — OpenAI Responses API (Codex CLI ≥ 0.152)

OpenAI Responses-shaped endpoint for clients that speak the Responses protocol (Codex CLI ≥ 0.152, OpenAI Agents SDK). The request uses Responses items (`input` array with `input_text` / `function_call` / `function_call_output` items, `instructions`, `max_output_tokens`, `tools`, `tool_choice`, `stream`):

```bash
curl http://127.0.0.1:5045/v1/responses \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $LLMPROXY_API_KEY" \
  -d '{
    "model": "llmproxy",
    "instructions": "Rispondi in modo conciso.",
    "max_output_tokens": 64,
    "input": [{ "role": "user", "content": [{ "type": "input_text", "text": "Ciao dal proxy" }] }]
  }'
```

- **Non-streaming**: returns a Responses object — `object: "response"`, `status: "completed"`, `output[]` with `message` items (`content[].type: "output_text"`) or `function_call` items, `usage` with `input_tokens` / `output_tokens` / `total_tokens`.
- **Streaming** (`stream: true`): responds `Content-Type: text/event-stream` and emits Responses SSE events — `response.created`, `response.output_item.added`, `response.output_text.delta`, `response.function_call_arguments.delta`, `response.completed` — terminated by `data: [DONE]`.
- **Mapping**: `instructions` → system prompt, `max_output_tokens` → upstream `max_tokens`, `function_call_output` input items → `tool` messages, `tools`/`tool_choice` → upstream tool protocol.
- **Errors**: same OpenAI error envelope as `/v1/chat/completions` — `{"error": {"message": ..., "type": ..., "code": ...}}`.

To use it from Codex CLI, configure a custom provider pointing at the proxy. In this repository the dedicated profile is already set up — just run `codex -p llmproxy` (no `LLMPROXY_API_KEY` export needed, auth is a static `Authorization: Bearer proxy-local` header in `.codex/llmproxy.config.toml`):

```toml
model_provider = "llmproxy"
model = "llmproxy"   # or any id from GET /v1/models

[model_providers.llmproxy]
name = "LLMProxy (local)"
base_url = "http://127.0.0.1:7045/v1"
wire_api = "responses"   # required by Codex >= 0.152
# Static auth matches the proxy's default inbound gate key (proxy-local);
# it avoids the "Missing environment variable: LLMPROXY_API_KEY" failure
# when the variable is not exported. For a different gate key, comment the
# header and set env_key = "LLMPROXY_API_KEY" + export the variable instead.
http_headers = { Authorization = "Bearer proxy-local" }
# env_key = "LLMPROXY_API_KEY"
```

`wire_api = "responses"` is mandatory for Codex ≥ 0.152 (the client speaks the Responses protocol).

#### Example — register llmProxy as a custom OpenAI provider

In any client that supports custom OpenAI endpoints (opencode-style provider schema), configure:

```json
{
  "provider": {
    "llmproxy": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "LLMProxy (local)",
      "options": {
        "baseURL": "http://127.0.0.1:5045/v1",
        "apiKey": "<LLMPROXY_API_KEY>"
      },
      "models": { "gpt-4o-mini": { "name": "openai:gpt-4o-mini" } }
    }
  }
}
```

The `models` ids come from `GET /v1/models`. Use `llmproxy` for dynamic routing, `group:<name>` for a group of accounts, or `<model>@<account id>` to pin one account. Equivalent setup in LangChain: `ChatOpenAI(base_url="http://127.0.0.1:5045/v1", api_key="<LLMPROXY_API_KEY>", model="llmproxy")`.

#### VS Code Copilot Chat

Run this once to add the custom provider named `llmProxy` to the default VS Code Chat picker:

```bash
llmproxy vscode-chat:setup
```

It writes explicit model entries because Copilot Chat does not reliably discover a custom endpoint's live catalog. The picker shows `llmProxy · Auto` (the `llmproxy` dynamic-routing model) and the individually selectable provider models.

The generated `chatLanguageModels.json` does not contain the proxy key. It uses VS Code's secure input reference `${input:chat.lm.secret.llmproxy}`. Open **Chat: Manage Language Models**, configure `llmProxy`, and enter the same value configured as the proxy's inbound `LLMPROXY_API_KEY`; VS Code stores it in its secret storage and sends it as `Authorization: Bearer <key>`. No `.claude/settings.json` is required for VS Code Chat.

For a persistent/production service, keep the authoritative inbound key in llmProxy's service configuration, not in a project file: `llmproxy config:set LLMPROXY_API_KEY '<key>' --scope service`, then restart the service. Enter that same key once in VS Code's `llmProxy` configuration. The service key and the VS Code secret are intentionally two separate stores; VS Code cannot expose its secret storage to the proxy.

#### Other static model pickers

The same catalog can be generated for three widely used clients with documented, file-based OpenAI-compatible providers:

```bash
llmproxy opencode:setup  # ~/.config/opencode/opencode.json or .jsonc
llmproxy continue:setup  # ~/.continue/config.yaml
llmproxy zed:setup       # ~/.config/zed/settings.json
```

Each command preserves unrelated settings and writes `llmProxy · Auto` plus the configured `provider:model` entries. OpenCode and Continue include the local `proxy-local` key in their provider config. Zed intentionally keeps API keys out of `settings.json`; enter `proxy-local` in Zed’s provider UI/keychain or start Zed with `LLMPROXY_API_KEY=proxy-local`.

Once any of these clients (or VS Code Chat) is configured, `llmproxy provider:remove <id>` (or `llmp p:rm <id>`) automatically rewrites its static catalog, so the removed provider disappears from its picker. If a client has its model menu already open, reload its window to refresh the displayed list.

#### Limits

- `POST /v1/llm/chat/completions` (hierarchy-attributed variant) requires platform mode with db-layer/event-bus reachable; in standalone mode it is not available.
- `POST /v1/llm/responses` (hierarchy-attributed variant) requires platform mode with db-layer/event-bus reachable; in standalone mode it is not available.
- Tool calls are supported at a base level (definition mapping + streamed deltas); provider-side features beyond the base protocol depend on the upstream provider.

### CLI -> REST mapping (runtime)

| CLI | REST |
| --- | --- |
| `llmproxy version` | `GET /api/version` |
| `llmproxy help [cmd]` | `GET /api/help[?command=cmd]` |
| `llmproxy setup` | `GET /api/setup` |
| `llmproxy release-notes [--version <v>]` | `GET /api/release-notes` |
| `llmproxy logout` | `POST /api/auth/logout` |
| _(REST only)_ | `POST /api/auth/login` — starts the Copilot device flow, same as `llmproxy provider:add copilot` |
| `llmproxy status` | `GET /api/service/status` |
| `llmproxy service:start` | `POST /api/service/start` |
| `llmproxy service:stop` | `POST /api/service/stop` |
| `llmproxy service:restart` | `POST /api/service/restart` |
| `llmproxy service:runtime <runtime>` | `POST /api/service/runtime` |
| `llmproxy logs` | `GET /api/logs` |
| `llmproxy logs --follow` | `GET /api/logs/stream` |
| `llmproxy models:list` | `GET /api/models` |
| `llmproxy model:set <model>` | `POST /api/model/set` |
| `llmproxy test` | `POST /api/test` |
| `llmproxy claude:setup --model <n>` | `POST /api/claude/setup` |
| `llmproxy pi:setup` | `POST /api/pi/setup` |
| `llmproxy vscode-chat:setup` | `POST /api/vscode/chat/setup` |
| `llmproxy vscode-claude:setup` | `POST /api/vscode/claude/setup` |
| `llmproxy provider:list` | `GET /api/providers` |
| `llmproxy provider:available` | `GET /api/providers/available` |
| `llmproxy provider:status` | `GET /api/providers/status` |
| _(REST only)_ | `GET /api/providers/load` — live load-balancer state (in-flight, cooldowns, counters) |
| `llmproxy provider:groups` | `GET /api/providers/groups` |
| `llmproxy provider:usage` | `GET /api/providers/usage` |
| _(REST only)_ | `GET /api/providers/usage/report` — JSON detail by provider account/model and UTC period |
| `llmproxy provider:add <id> [--name <n>] [--vision <t|f>]` | `POST /api/providers/{id}/login` |
| `llmproxy provider:add <id> --api-key <key> --vision <t|f>` | `POST /api/providers/{id}/api-key` |
| `llmproxy provider:key <id> --api-key <key> [--vision <t|f>]` | `POST /api/providers/{id}/api-key` |
| `llmproxy provider:order <id> <position>` | `POST /api/providers/order` |
| `llmproxy provider:reorder` | `POST /api/providers/reorder` |
| `llmproxy provider:rename <id> <name>` | `POST /api/providers/{id}/rename` |
| `llmproxy provider:update <id> [--vision <t|f>] [--free-model <t|f>] [--name <n>] [--group <name|none>]` | `PATCH /api/providers/{id}` |
| `llmproxy provider:remove <id>` | `DELETE /api/providers/{id}` |
| `llmproxy stats` | `GET /api/stats` |
| `llmproxy config:list [--scope <project\|global\|service>]` | `GET /api/config` |
| `llmproxy config:get <key> [--scope <project\|global\|service>]` | `GET /api/config/{key}` |
| `llmproxy config:set <key> <value> [--scope <project\|global\|service>]` | `POST /api/config/{key}` |
| `llmproxy config:unset <key> [--scope <project\|global\|service>]` | `DELETE /api/config/{key}` |
| `llmproxy update` | `POST /api/update` |
| `llmproxy uninstall` | `POST /api/uninstall` |

## CLI Commands

### `llmproxy setup`

Prepares runtime directories and shows the selected service manager.

### `llmproxy run`

Starts the local/dev proxy in the foreground on `127.0.0.1:5045`.
It loads runtime variables from the local package `.env` in development and falls back to the built-in defaults when a variable is missing.

### `llmproxy stop`

Stops only the local/dev foreground instance on `127.0.0.1:5045`. It does not stop the persistent service runtime.

### `llmproxy status`

Shows:

- detected service manager
- service status
- whether a Copilot token is present
- active provider
- configured fallback order

### `llmproxy models:list`

Shows the numbered list of models you can use with `llmproxy claude:setup --model <index>`.

If you are authenticated, the command queries the live catalog `https://api.githubcopilot.com/models` and stores the result in the local cache.
If the live catalog is unavailable, it uses the local cache or the static fallback included in the project.

### `llmproxy test`

Supports two different modes.

Default mode: provider probe

- `llmproxy test` probes only the active provider and prints one compact line: `ok` or `fail`
- `llmproxy test --all-providers` probes every configured account with its configured model and prints one line per account; a fallback account cannot make another account's probe pass
- this mode is meant for operator checks and never prints the assistant body

Inference mode: real fallback execution

- `llmproxy test -i` runs one real inference through the normal fallback chain and prints the provider/model that actually answered
- `llmproxy test -i --all-providers` still runs one real inference, then validates every remaining configured fallback after the winner

The inference test sends this fixed prompt:

```text
Rispondi solo: llmproxy-test-inference
```

Examples:

```text
inference: ok (kimi | kimi-k2.7-code)
response: llmproxy-test-inference
```

```text
inference: ok (kimi | kimi-k2.7-code)
1st fallback: openrouter | minimax-m3
2nd fallback: qwen | qwen3.7-plus
3rd fallback: opencode | deepseek-v4-flash-free
response: llmproxy-test-inference
```

Notes:

- failed providers before the real winner are not shown as fallback entries in `-i --all-providers`
- remaining configured providers after the winner are re-tested one by one; only working providers are numbered as `1st fallback`, `2nd fallback`, ...
- broken remaining providers are printed as `invalid fallback: ...` and make the command exit with failure
- llmProxy inline metadata lines are stripped from the printed `response:`
- if the provider returns only llmProxy metadata and the request succeeded, the test still reports `inference: ok` and omits the `response:` line
- use this command to verify the real runtime fallback order seen by an actual inference, not just individual provider reachability

### `llmproxy stats`

Shows aggregate token usage grouped by provider and model.

Depending on the runtime mode, the command reads statistics from:

- the configured db-layer sink, when available
- the local JSONL metering fallback, when db-layer is unavailable
- the standalone local metering file, when running outside platform mode

Use it when you want a quick operator view of:

- total requests, successes, and failures
- input/output/total tokens
- provider-reported prompt-cache read/write tokens and cache-read share of input
- per-provider usage
- per-model usage

### `llmproxy provider:usage`

Shows observed llmProxy token usage by configured provider account and model for the UTC day, ISO week, and calendar month, including cache tokens and local period reset times. Where an upstream quota API is integrated, it also reports that account data: OpenCode Go exposes exact used percentages and reset timestamps for its rolling 5-hour, weekly, and monthly allowance; OpenRouter reports key-level monetary usage and limits; DeepSeek reports account balance. Other providers are marked as having no connected upstream quota API.

OpenCode Go limits are shared allowance across models, not token caps. Its official endpoint returns allowance percentages and reset timestamps, while the Go model catalogue lists each model’s monthly allowance by plan. llmProxy therefore keeps those exact upstream values separate from per-model token counts observed locally. Local usage covers requests routed through llmProxy only. `GET /api/providers/usage/report` returns this report as JSON.

For a local JSONL sink, the command streams and aggregates the complete file instead of applying the 1,000-record page limit used by record queries. It also reports how many requests require cost accounting; it does not calculate monetary cost because metering records do not store provider prices or billed amounts.

### `llmproxy stats:reset`

Resets all usage statistics (truncates the metering records).

```bash
llmproxy stats:reset
```

- The command accepts **no flags**: any flag (including the legacy `--hard`) is rejected with exit code `1` and the message `Flag non supportato per stats:reset: --<flag>`, and the metering file is left untouched.
- Without flags, it truncates the metering records and prints `Statistiche azzerate: metering.` (exit `0`); if no statistics file exists it reports `Nessun file di statistiche trovato` (exit `0`).

### `llmproxy provider:add <id> [--name <name>] [--api-key <key>] [--model <model>] [--vision <true|false>] [--plan <plan>]` or custom endpoint

Adds a provider identified by `<id>`. Behaviour depends on the provider type:

- **Copilot OAuth providers** (unknown ids or `copilot`): starts the GitHub Copilot device flow.
- **API-key providers** (e.g. `openrouter`, `groq`, `anthropic`, `openai`, `deepseek`, `mistral`, `xai`, `perplexity`, `together`, `fireworks`, `kimi`, `meta`, `zai`, `opencode`, `opencode-go`): stores the supplied `--api-key` directly without any browser flow. Requires `--vision <true|false>` to indicate whether the model supports image input.

For image/video providers (`kie`) use `--img` and/or `--vid` instead of `--model` / `--vision`: see [Image and video generation](#image-and-video-generation-kieai).

For any OpenAI Chat Completions or Anthropic Messages compatible service, use `--endpoint` and `--protocol` instead of a provider id. The endpoint is the API base URL; llmProxy appends `/chat/completions` for OpenAI-compatible services and `/v1/messages` (or `/messages` when the endpoint already ends in `/v1`) for Anthropic-compatible services. You can also pass a complete operation URL. The command probes the model before saving the API key and endpoint.

```bash
llmproxy provider:add --endpoint https://api.orcarouter.ai/v1 --protocol openai --name OrcaRouter --api-key "$ORCAROUTER_API_KEY" --model deepseek/deepseek-v4.1-flash-free --vision false --free-model true
llmproxy provider:add --endpoint https://api.example.ai --protocol anthropic --name "Custom Anthropic API" --api-key "$CUSTOM_ANTHROPIC_API_KEY" --model claude-sonnet-4-5 --vision true
```

`--protocol` accepts `openai` / `openai-compatible` or `anthropic` / `anthropic-compatible`. `--name` identifies the provider instance in the fallback list. Custom endpoints support standard API-key authentication; provider-specific OAuth, billing, and model discovery are not included.

The `--vision` flag is **mandatory** for API-key providers. When a request contains images, providers with `vision: false` are automatically skipped during fallback.

Known API-key providers:

| id | Service |
|---|---|
| `openrouter` | OpenRouter |
| `qwen` | Qwen |
| `openai` | OpenAI |
| `anthropic` | Anthropic |
| `groq` | Groq |
| `deepseek` | DeepSeek |
| `mistral` | Mistral AI |
| `xai` | xAI / Grok |
| `perplexity` | Perplexity AI |
| `together` | Together AI |
| `fireworks` | Fireworks AI |
| `kimi` | Kimi (Moonshot) |
| `zai` / `z.ai` | Z.ai |
| `meta` | Meta AI (Responses API `api.meta.ai/v1/responses`, default model `muse-spark-1.2`) |
| `opencode` | OpenCode Zen (pay-as-you-go) |
| `opencode-go` | OpenCode Go |
| `custom-openai` | Any endpoint compatible with OpenAI Chat Completions (configured with `--endpoint`) |
| `custom-anthropic` | Any endpoint compatible with Anthropic Messages (configured with `--endpoint`) |

`qwen` note: `llmproxy` automatically uses the Token Plan OpenAI-compatible endpoint for `sk-sp-...` keys and keeps using `dashscope-intl` for standard pay-as-you-go keys. If you want to force the choice during setup, use `--plan subscription` or `--plan payg`.

Example:

```bash
llmproxy provider:add openrouter --api-key sk-or-... --model claude-sonnet-4 --vision true
llmproxy provider:add groq --api-key gsk_... --model llama-3.3-70b-versatile --vision false
llmproxy provider:add qwen --api-key sk-sp-... --model qwen3.7-plus --vision true --plan subscription
llmproxy provider:add meta --api-key "$MODEL_API_KEY" --model muse-spark-1.2 --vision true
llmproxy provider:add qwen --api-key sk-qwen-... --model qwen3.7-max --vision false --plan payg
llmproxy provider:add deepseek --api-key sk-... --model deepseek-v4-pro --vision false
llmproxy provider:add kimi --api-key sk-... --model kimi-k2.6 --vision true
```

### `llmproxy provider:available`

Shows the providers supported by the CLI before you configure them.

Use it to confirm:

- the canonical provider id to pass to `provider:add`
- the display name shown by llmProxy
- which providers use OAuth vs API-key authentication

### `llmproxy provider:key <id> --api-key <key> [--model <model>] [--vision <true|false>] [--plan <plan>]`

Sets or replaces the API-key credential for an existing API-key provider without going through the OAuth flow. Equivalent to `provider:add <id> --api-key <key>` when the provider is already registered. The `--vision` flag is optional; if omitted, the existing vision setting is preserved.

```bash
llmproxy provider:key openrouter --api-key sk-or-new-key --vision true
llmproxy provider:key qwen --api-key sk-sp-... --vision true --plan subscription
```

### `llmproxy provider:list`

Shows the current fallback order of configured providers. For each provider:

- the selected model is shown as `model=...`
- the coding benchmark score is shown as `coding=...`
- the vision capability is shown on a new line as `vision=true` or `vision=false`
- for `qwen`, the saved plan is shown as `plan=subscription` or `plan=payg`
- the residual credit is shown as `credit=...` when the provider exposes a balance endpoint
- if the provider does not expose a readable balance endpoint, or the current key cannot read it, the suffix is `credit=n/a` or `credit=unavailable`
- the current provider price is shown as `price=...`
- the cheapest alternative discovered through the CloudPrice pricing API is shown as `best=... (...)`
- the live speed probe (latency) is shown as `bench=...ms` or `bench=errore <code>` if the probe fails (e.g., `bench=errore 429`)

Pricing notes:

- the price comparison uses the public CloudPrice model pricing API: `GET /models/{id}/pricing/calculate`
- the comparison is normalized on `tier=standard`, `input_tokens=1000000`, `output_tokens=1000000`
- this makes the numbers directly comparable across providers for the same model
- the rendered label shows both token dimensions explicitly: `in=...` and `out=...`
- if CloudPrice cannot resolve the current provider/model pair, the command prints `price=n/a` or `price=unavailable`

### `llmproxy provider:reorder`

Forces an immediate automatic reordering cycle (price/power/speed, per `LLMPROXY_REORDERING`) without waiting for the timer. Prints the criteria used, the resulting order, and the raw score for each provider. Does nothing (and says so) if `LLMPROXY_REORDERING` is unset.

### `llmproxy provider:rename <id> <name>`

Updates a provider display name without changing its identifier.

### `llmproxy provider:remove <id>`

Removes the specified provider from the local registry.

- Removing a provider that does not exist fails with exit code `1` and `Provider non trovato: <id>`.
- The REST alias `DELETE /api/providers/{id}` returns `404` (CLI-style payload with `success: false`) for an unknown provider — aligned with `DELETE /v1/llm/providers/{id}` — and `200` on success.
- If `llmProxy` has already been configured in VS Code Chat, OpenCode, Continue, or Zed, the command also refreshes its explicit picker catalog; the removed provider/model is no longer listed.

### `llmproxy logs`

Shows the static tail of service stdout/stderr logs and of the latest JSONL audit log, if available.

### `llmproxy logs --follow`

Follows logs in real time using the native service files.

### `llmproxy service:start`

Installs and starts the native persistent service.
When the installed profile is Docker-backed, it also validates the runtime container and supports both `docker compose` and legacy `docker-compose`.

On macOS the service restarts after reboot when the user session is loaded.
It is not a global system daemon: it runs in the user context.

### `llmproxy service:stop`

Stops the native persistent service.

### `llmproxy help`

Shows a descriptive guide to the available commands, including:

- what each command does
- when to use it
- the recommended flow for first setup, persistent service, fallback providers, and updates
- a troubleshooting section for common issues

It also supports `llmproxy help <command>` to show a more detailed card for a single command.
The single-command card includes syntax, description, when to use it, and a practical example.

### `llmproxy service:restart`

Restarts the persistent service and also validates the Docker runtime when the installed profile is Docker-backed. If the managed `llmproxy` container is missing or stopped, the command also recreates it with `docker compose up -d` or legacy `docker-compose up -d` (and `--build` when required by the wrapper) before the final health check.

### `llmproxy service:runtime`

Explicit runtime switch command:

- `llmproxy service:runtime docker`
  Removes the native persistent service artifacts, stops/removes the managed Docker runtime if present, recreates the `llmproxy` container, persists `LLMPROXY_SERVICE_RUNTIME=docker`, and verifies `/health`.
- `llmproxy service:runtime launchd`
  macOS-only alias for the native runtime. Stops/removes the managed Docker runtime, installs the user `LaunchAgent`, persists `LLMPROXY_SERVICE_RUNTIME=native`, and verifies `/health`.
- `llmproxy service:runtime native`
  Cross-platform native selector (`launchd` on macOS, `systemd --user` on Linux, Windows Service on Windows).
- `llmproxy service:runtime systemd`
  Linux-only alias for the native runtime.

Practical examples:

```bash
llmproxy service:runtime docker
llmproxy service:runtime launchd
```

### `llmproxy claude:setup`

Creates or updates `.claude/settings.json` in the current folder with the `env` variables required to use `llmProxy` as the local backend for Claude Code.

As part of the setup, llmProxy also synchronizes a small global Claude support entry in `~/.claude/settings.json` for the local auth placeholder used by Claude itself. This is not the project configuration and does not replace the `.claude/settings.json` created in the current folder.

Supports `--model <index>` to show the selected default model in CLI output while keeping `.claude/settings.json` minimal (`model: llmProxy` plus proxy base URL).

### `llmproxy pi:setup` (alias `llmp pi:s`)

Creates `.pi/models.json` and `.pi/settings.json` in the current folder to configure PI Agent to use llmProxy as its provider.

```bash
llmproxy pi:setup
```

Generates two files:

**`.pi/models.json`** — defines the `llmproxy` provider with `anthropic-messages` type, local baseUrl and `proxy-local` apiKey.

**`.pi/settings.json`** — sets `defaultProvider: "llmproxy"` and `defaultModel: "llmproxy"`.

The command writes project-level files only, never touching `~/.pi/` global configurations.

### `llmproxy config:list|get|set|unset`

These commands expose the full supported configuration surface both from CLI and REST.

- `--scope global` writes project-scope defaults into `~/.claude/settings.json`, so they become user-level fallbacks for every Claude project on the same machine.
- `--scope service` writes service variables into the persistent llmProxy runtime config, such as `PORT`, `LLMPROXY_MODE`, and `LLMPROXY_SECRET`.
- Effective precedence is `project` > `global` > `service`.
- Scope mismatches are rejected both by CLI and REST. For example, `PORT` cannot be written with `--scope project`, and `LLMPROXY_MODE` cannot be written with `--scope global`.

### Automatic provider ordering

Use `LLMPROXY_REORDERING` (service scope, hot-reloadable):

- `LLMPROXY_REORDERING=price` — free/lowest-cost providers first before the first attempt
- `LLMPROXY_REORDERING=price-power` (or `price-speed`) — adds the tie-breaking preference for equal-cost candidates

See [LLMPROXY_REORDERING](#llmproxy_reordering) for the full configuration.

### `llmproxy model:set <model>`

Quickly updates `model` and `env.ANTHROPIC_DEFAULT_MODEL` in the current project without re-running `claude:setup`.

Use it when you want to switch to a raw provider-aware value such as `deepseek:deepseek-v4-flash` or set an explicit chain such as `copilot:gpt-5.4,deepseek:deepseek-v4-flash`.

### `llmproxy update`

Updates the global `llmproxy` installation by cloning the latest version from the GitHub repository `alessiobacin/llmProxy` and reinstalling it globally.
After the update, it relaunches the updated binary with `llmproxy version` to verify that the new installation is active.
Before confirming success, it now runs a smoke test on the freshly installed CLI (`version`, `config:list`, `status`).
If that verification fails, `llmproxy update` automatically restores the previously installed global package and restarts the managed service from the restored version.
During the update, only one active global installation is kept, and any duplicate `pnpm` wrappers are removed.
The reinstall is forced even when the package version string is unchanged, so same-version maintenance builds still replace the installed files.
As part of the update, llmProxy also normalises the managed configuration files (project, global and service) to the current schema and injects the current defaults for missing variables.
Before reinstalling, the updater now proactively kills anything listening on port `7045`, removes stale global wrappers, best-effort uninstalls previous npm/pnpm copies, and purges legacy install directories discovered in common global locations. This is meant to make upgrades from `0.2.77` and older resilient even on machines with multiple historical installs.

On Linux systems where the global npm prefix is under `/usr/local` (root-owned), the CLI now stops before changing anything if it cannot use `sudo` non-interactively. Run `sudo -v` first and then `llmproxy update`, or invoke `sudo llmproxy update` directly.

### `llmproxy install:persistent-it`

Explicit Italian path for persistent installation.

If you are working from the local checkout and do not yet have `llmproxy` in your `PATH`, run:

```bash
pnpm run install:persistent-it
```

If the CLI is already installed globally, you can use:

```bash
llmproxy install:persistent-it
```

The command installs the current CLI globally and enables the native persistent service for the OS.
Before changing anything, it validates prerequisites such as `npm`, the service manager, Docker, and Docker Compose, then prints OS-specific remediation commands if something is missing.
If the global npm prefix is root-owned, pre-authorize sudo with `sudo -v` before running this CLI command, or run the command itself with `sudo`.
When you use this command, the command output, dedicated help text, and error messages for this path are shown in Italian.

### `llmproxy install:persistent-en`

Explicit English path for persistent installation.

If you are working from the local checkout and do not yet have `llmproxy` in your `PATH`, run:

```bash
pnpm run install:persistent-en
```

Or:

```bash
node bin/llmproxy.js install:persistent-en
```

If the CLI is already installed globally, you can use:

```bash
llmproxy install:persistent-en
```

The command installs the current CLI globally and enables the native persistent service for the OS.
Before changing anything, it validates prerequisites such as `npm`, the service manager, Docker, and Docker Compose, then prints OS-specific remediation commands if something is missing.
If the global npm prefix is root-owned, pre-authorize sudo with `sudo -v` before running this CLI command, or run the command itself with `sudo`.
When you use this command, the command output, dedicated help text, and error messages for this path are shown in English.

### `llmproxy install`

Short English alias for `llmproxy install:persistent-en`.

Quick choice:

- if you want the Italian path, use `llmproxy install:persistent-it`
- if you want the explicit English path, use `llmproxy install:persistent-en`
- if you want the short English path, use `llmproxy install`

If you are working from the local checkout and do not yet have `llmproxy` in your `PATH`, run:

```bash
node bin/llmproxy.js install
```

If the CLI is already installed globally, you can use:

```bash
llmproxy install
```

The command installs the current CLI globally and enables the native persistent service for the OS.
When you use this alias, the command output, dedicated help text, and error messages for this path are shown in English.

### `llmproxy version`

Prints the current installed CLI version.

You can also use the aliases `llmproxy --version` and `llmproxy -v`.

### Useful aliases

- `llmproxy --help` and `llmproxy -h` are equivalent to `llmproxy help`
- `llmproxy install` is equivalent to `llmproxy install:persistent-en`
- `llmproxy --version` and `llmproxy -v` are equivalent to `llmproxy version`

### `llmproxy uninstall`

Removes `llmproxy` from supported global installations and cleans up residual wrappers.
Use it when you want to completely uninstall the CLI from the system.

## Runtime Paths

You can override the data root with `LLMPROXY_HOME`.

Default for macOS:

```text
~/Library/Application Support/llmProxy
```

Default for Linux:

```text
~/.local/share/llmProxy
```

Inside the data root, the following files are created:

- `copilot-token.json`
- `copilot-models.json`
- `copilot-endpoints.json`
- `provider-registry.json`
- `logs/service.out.log`
- `logs/service.err.log`
- `logs/requests-YYYY-MM-DD.jsonl`

`copilot-token.json` stores both the default provider and any additional Copilot providers together with their fallback order.
`copilot-models.json` stores the latest model catalog fetched from the GitHub Copilot live endpoint.
`provider-registry.json` stores the configured providers with their credentials and fallback order.

## Environment Variables

### Two Configuration Paths

| Method | What you configure | Effect | File |
|--------|--------------------|--------|------|
| **CLI** `llmproxy config:set` | **project-scope** variables | immediate, no restart | `.claude/settings.json` → `env` |
| **.env** | **service-scope** variables | after service restart | `.env` |

Any supported variable can still be overridden through the `env` block inside `.claude/settings.json` when Claude Code is the client. That is the recommended configuration path for Claude Code projects.

### Project Scope (CLI, Immediate Effect)

[.env.example](/Users/alessiobacin/Development/llmProxy/.env.example) is the canonical catalog of all supported variables. Start there if you need a complete list while setting up a fresh clone of the repo.

Important rule for booleans in `.claude/settings.json`:

- if a boolean variable is missing from `.claude/settings.json`, its effective project value is `0` / `false`
- it does not automatically inherit unrelated container or process environment values

These variables are managed with `llmproxy config:*`. They take effect immediately and are re-read from `.claude/settings.json` on every request.

```bash
llmproxy config:list                                      # lists effective project + global + service values
llmproxy config:list --scope global                       # lists only ~/.claude/settings.json managed defaults
llmproxy config:get ANTHROPIC_BASE_URL                    # reads a variable from its effective scope
llmproxy config:unset ANTHROPIC_DEFAULT_MODEL --scope project
```

| Variable | Default | Available Values | Description |
| --- | --- | --- | --- |
| `ANTHROPIC_BASE_URL` | auto | URL (e.g. `http://127.0.0.1:7045`) | Anthropic-compatible endpoint base URL (the proxy itself) |
| `ANTHROPIC_DEFAULT_MODEL` | unset | any model ID or fallback chain | default model for Anthropic requests; supports chains like `copilot:claude-sonnet-4-6,openai:gpt-5` |
| `ANTHROPIC_AUTH_TOKEN` | auto-managed | string | local placeholder used by Claude to call the proxy; injected automatically into `~/.claude/settings.json`, not required in project `.claude/settings.json` |
| `API_TIMEOUT_MS` | auto | milliseconds | API request timeout |
| `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` | unset | `0`, `1` | if `1`, disables Claude Code experimental betas |
| `LLMPROXY_SENDGRID_API_KEY` | unset | string | SendGrid API key for project-scoped email notifications |
| `LLMPROXY_SENDGRID_FROM_EMAIL` | unset | email | sender address for project-scoped email notifications |
| `LLMPROXY_SENDGRID_TO_EMAIL` | unset | email | recipient address for project-scoped email notifications |
| `LLMPROXY_SENDGRID_TO_MESSAGE_TYPE` | `service_unreachable,service_recovered,provider_error,provider_credit_exhausted,service_update` | comma-separated list, `all`, `*` | which notification categories are enabled for the project |

Example project notification block:

```json
{
  "model": "llmProxy",
  "env": {
    "LLMPROXY_SENDGRID_API_KEY": "SG.xxx",
    "LLMPROXY_SENDGRID_FROM_EMAIL": "llmproxy@example.com",
    "LLMPROXY_SENDGRID_TO_EMAIL": "ops@example.com",
    "LLMPROXY_SENDGRID_TO_MESSAGE_TYPE": "service_unreachable,service_recovered,provider_error"
  }
}
```

#### Esempi pratici — project scope

```bash
# Impostare un modello predefinito con catena di fallback
llmproxy config:set ANTHROPIC_DEFAULT_MODEL "copilot:gpt-5.4,kimi:kimi-k2.5" --scope project

# Configurare notifiche email SendGrid
llmproxy config:set LLMPROXY_SENDGRID_API_KEY SG.xxx --scope project
llmproxy config:set LLMPROXY_SENDGRID_FROM_EMAIL llmproxy@example.com --scope project
llmproxy config:set LLMPROXY_SENDGRID_TO_EMAIL ops@example.com --scope project

# Leggere il valore corrente

# Rimuovere un'impostazione
```

### Service-Scope (.env — richiede restart)

For a complete ready-to-copy variable list, see `[.env.example](/Users/alessiobacin/Development/llmProxy/.env.example)`.

Queste variabili sono lette solo all'avvio del server. Per applicare una modifica:

```bash
# 1. modifica .env o lancia
llmproxy service:restart
# 2. oppure kill + llmproxy run
```

Possono comunque essere sovrascritte anche nel campo `env` di `.claude/settings.json` (per i progetti Claude Code).

| Variable | Default | Available Values | Description |
| --- | --- | --- | --- |
| `HOST` | `127.0.0.1` | any valid IP/hostname | server bind address |
| `PORT` | auto (from profile) | any valid port | proxy port; auto-derived: `5045` dev, `6045` staging, `7045` production |
| `NODE_ENV` | auto (from profile) | `development`, `staging`, `production` | standard Node.js environment |
| `LLMPROXY_ENV` | auto (from profile) | `development`, `staging`, `production` | llmProxy environment |
| `LLMPROXY_RUNTIME_PROFILE` | auto | `development` (or `dev`), `staging`, `production` (or `prod`) | runtime profile; determines defaults for `NODE_ENV`, `LLMPROXY_ENV`, ports, db-layer URL, and event-bus URL |
| `LLMPROXY_MODE` | `standalone` | `standalone`, `platform` | `standalone` is the default. `platform` is allowed only when both db-layer and event-bus are reachable; default production checks are `http://localhost:7001/health` and `http://localhost:7048/health` |
| `LLMPROXY_INFERENCE_INFO_INLINE` | unset | `0`, `1` | if `1`, prepends inline provider/model info at the start of the inference; if absent in `.claude/settings.json`, the project value is `0` |
| `DBLAYER_URL` | auto | full URL | optional explicit db-layer override. If absent, llmProxy derives `5001` dev, `6001` staging, `7001` production. The port is automatically corrected by `resolveServiceUrlForProfile` to match the runtime profile port prefix (5/6/7), so a dev URL with port `6001` would be overwritten to `5001` when running in development profile |
| `EVENTBUS_URL` | auto | full URL | optional explicit event-bus override. If absent, llmProxy derives `5048` dev, `6048` staging, `7048` production. Same automatic port correction as `DBLAYER_URL`: port must match the active runtime profile prefix |
| `LLMPROXY_SECRET` | unset | arbitrary string | optional HMAC secret for internal token signing |
| `LLMPROXY_API_KEY` | unset | arbitrary string | inbound API-key gate: when set (or in production), requests must present `Authorization: Bearer <key>` or `x-api-key: <key>`, except public paths `/health`, `/auth/logout`, `/v1/llm/health`, `/v1/models`. In production a missing key returns `503 SERVICE_MISCONFIGURED` |
| `LLMPROXY_SERVICE_RUNTIME` | auto | `native`, `docker` | persistent service runtime: `native` (LaunchAgent/systemd) or `docker` (Docker Compose) |
| `LLMPROXY_DOCKER_COMPOSE_FILE` | auto | file path | Docker Compose file for docker runtime |
| `LLMPROXY_DOCKER_SERVICE` | auto | service name | Docker service name in compose file |
| `LLMPROXY_DOCKER_POLL_MS` | auto | milliseconds | poll interval for Docker container health check |
| `LLMPROXY_GLOBAL_SERVICE` | unset | `0`, `1` | if `1`, enables global service on reserved ports 6045/7045 |
| `LLMPROXY_HOME` | auto (OS-specific) | directory path | runtime data directory; default: `~/Library/Application Support/llmProxy` (macOS), `~/.local/share/llmProxy` (Linux), `%APPDATA%\llmProxy` (Windows) |
| `LLMPROXY_LOG_RETENTION_DAYS` | `7` (dev/staging), `30` (production) | integer | JSONL log retention in days |
| `LLMPROXY_LOG_MAX_BYTES` | `5242880` | integer | max JSONL file size before rotation |
| `LLMPROXY_LOG_MAX_FILES` | `5` | integer | max archived JSONL files per day |
| `LLMPROXY_REORDERING` | unset | `price`, `power`, `speed` separati da `-` | riordino automatico provider per costo, potenza e/o velocità. Formato: `price-speed-power`. Effetto immediato (hot-reload) |
| `LLMPROXY_REORDERING_MINUTES` | `5` (se LLMPROXY_REORDERING è impostata) | integer (minuti) | ogni quanti minuti rieseguire il ciclo di reordering. Richiede restart |
| `LLMPROXY_PROVIDER_MAX_CONCURRENT` | `4` | integer ≥ 0 | preferred in-flight requests per provider before traffic spills to the next provider (`0` = no cap). Hot-reloadable. See [Parallel requests and provider load balancing](#parallel-requests-and-provider-load-balancing) |
| `LLMPROXY_PROVIDER_QUEUE_MS` | `5000` | integer ≥ 0 (ms) | maximum time a request queues when every provider is busy or about to recover from a cooldown (`0` = never wait). Hot-reloadable |

#### Esempi pratici — service scope

```bash
# Attivare il riordino automatico (costo > velocità > potenza)
# Nel file .env (o via CLI con --scope service):
LLMPROXY_REORDERING=price-speed-power
LLMPROXY_REORDERING_MINUTES=10

# Oppure via CLI (richiede restart del servizio):
llmproxy config:set LLMPROXY_REORDERING price-speed-power --scope service

# Forzare un ciclo di reordering immediato (senza aspettare il timer)
llmproxy provider:reorder

# Cambiare la porta del proxy
llmproxy config:set PORT 5045 --scope service

# Passare da standalone a platform mode
llmproxy config:set LLMPROXY_MODE platform --scope service

# Impostare il secret per la firma dei token
llmproxy config:set LLMPROXY_SECRET my-secret-key --scope service
```

### Port Mapping by Environment

Service ports follow the V11 convention: `<prefix><module_number>`, where prefix is `5` (dev), `6` (staging), `7` (production).

| Service | Module | Dev | Staging | Production |
|----------|--------|-----|---------|------------|
| `llm-proxy` | 45 | `5045` | `6045` | `7045` |
| `db-layer` | 46 | `5046` | `6046` | `7046` |
| `event-bus` | 48 | `5048` | `6048` | `7048` |

## Persistence After Reboot

### macOS

The `llmproxy service:start` command installs a user `LaunchAgent`.
This means:

- the service becomes available again after reboot
- it restarts when the user session is loaded
- it does not require PM2
- it does not start before the user logs in

If you use `pnpm run install:persistent`, the command first installs the CLI globally and then registers the same `LaunchAgent`, so restart after reboot keeps working.

If you want to switch the same machine from the Docker runtime back to the native macOS service, use:

```bash
llmproxy service:runtime launchd
```

### Linux

The `llmproxy service:start` command installs a `systemd --user` service.

If you want to switch the same machine from the native runtime to Docker, use:

```bash
llmproxy service:runtime docker
```

Practical note:

- in many environments the user service starts when the user logs in
- if you need persistence even without a graphical or shell login, you may need to configure `linger`
- in production/shared setups, use one global `llmproxy` service backed by the Docker runtime, bound to `127.0.0.1:7045`

With the one-shot bootstrap:

```bash
pnpm run install:persistent
```

the CLI is first installed globally and then the `systemd --user` service is enabled. To guarantee restart even without user login, also enable:

```bash
sudo loginctl enable-linger $USER
```

## Logging

`llmProxy` keeps two log layers:

### 1. Service logs

These are the native service stdout/stderr files, used by `llmproxy logs`.

### 2. JSONL audit logs

Structured request logs are written to `logs/requests-YYYY-MM-DD.jsonl`.

These files are automatically rotated by size:

- default threshold `5 MB` per file
- up to `5` archives per day
- progressive naming `requests-YYYY-MM-DD.jsonl.1`, `.2`, ...
- day-based retention managed by `LLMPROXY_LOG_RETENTION_DAYS`

`llmproxy logs` shows both the service logs and the latest available JSONL audit log.

Each request generates structured entries with:

- timestamp
- `requestId`
- `projectPath`
- source of `projectPath`
- requested model
- selected Copilot endpoint
- result
- duration

## Troubleshooting

### `llmproxy` is not found after global installation

Check where pnpm exposes global binaries:

```bash
pnpm bin -g
command -v llmproxy
```

If you are working from a local checkout, the most reliable path is:

```bash
pnpm link --global
hash -r
command -v llmproxy
```

If the command resolves to a path inside `.pnpm-global/bin`, the CLI is ready.

### `llmproxy provider:add copilot` fails

- verify that you are connected to the Internet
- run the command again and complete the GitHub device flow
- if the token expired, use `llmproxy logout` and then `llmproxy provider:add copilot`

### The proxy responds with `authentication_error`

The local token is missing or no longer valid:

```bash
llmproxy provider:add copilot
```

### The service does not start

1. check `llmproxy status`
2. read `llmproxy logs`
3. start in foreground with `llmproxy run` to isolate errors

### Logs do not show the correct project

Send the explicit path in the header:

```http
x-project-path: /absolute/path/to/project
```

## Development Notes

This project is standalone and does not require runtime dependencies beyond those installed by the package itself.

Recommended workflow:

```bash
pnpm install
pnpm test
pnpm dev
```

Existing tests:

- project context detection
- device flow token polling
- JSONL logger
- launchd service rendering
- HTTP runtime `/health`, `/auth/status`, and `/v1/messages`

### Notable internal changes

**`lib/runtime-env.js`**: `loadRuntimeEnv` now passes `DBLAYER_URL` and `EVENTBUS_URL` through `resolveServiceUrlForProfile(url, expectedPort)`. This function validates that each URL's port matches the profile-appropriate port prefix (5/6/7 for dev/staging/production) and corrects it if a mismatch is detected. This prevents services like event-bus from being contacted on the wrong port when the runtime profile changes (e.g., running on 7045 but connecting to event-bus on 5048 — now correctly forced to 7048).

**`lib/copilot-proxy.js`**: Fixed a fallthrough bug in the inference flow control. Network errors and provider API errors were not properly isolated with `else` branches, causing execution to fall through after an error was already handled. Both paths now terminate with explicit `else` instead of falling through to subsequent logic. This avoids spurious second error reports for the same failed request.
