# llmProxy settings

This file documents only `LLMPROXY_*` variables. Non-llmProxy settings such as `CLAUDE_CODE_*`, `ANTHROPIC_*`, `HOST`, `PORT`, `NODE_ENV`, `DBLAYER_URL`, or `SENDGRID_*` are intentionally excluded here.

For each variable, this file states:

- whether the variable may be omitted
- what value is assumed when it is omitted
- an example value

## `LLMPROXY_REORDERING`

Controls automatic, periodic provider reordering based on live price, power (coding benchmark), and speed (real latency probe) data. Value is an ordered, `-`-separated list of criteria (subset of `price`, `power`, `speed`), most important first — e.g. `price-speed-power`.

May be omitted: yes.
Value when omitted: automatic reordering is off; the manually-configured provider order is used as-is.
Example: `LLMPROXY_REORDERING=price-speed-power`

## `LLMPROXY_REORDERING_MINUTES`

How often (in minutes) the reordering cycle runs when `LLMPROXY_REORDERING` is set.

May be omitted: yes.
Value when omitted: `5`, but only takes effect if `LLMPROXY_REORDERING` is also set.
Example: `LLMPROXY_REORDERING_MINUTES=10`

## `LLMPROXY_DOCKER_COMPOSE_FILE`

This points to the Docker Compose file used when the service runtime is `docker`. It matters only for Docker-managed persistent installs.

May be omitted: yes.  
Value when omitted: the built-in compose file path is used automatically.  
Example: `LLMPROXY_DOCKER_COMPOSE_FILE=docker-compose.production.yml`

## `LLMPROXY_DOCKER_POLL_MS`

This sets how often the Docker runtime checks container health and status.

May be omitted: yes.  
Value when omitted: the runtime default is used automatically.  
Example: `LLMPROXY_DOCKER_POLL_MS=30000`

## `LLMPROXY_DOCKER_SERVICE`

This is the service name inside the Compose file. It is only relevant when `LLMPROXY_SERVICE_RUNTIME=docker`.

May be omitted: yes.  
Value when omitted: `llmproxy`.  
Example: `LLMPROXY_DOCKER_SERVICE=llmproxy`

## `LLMPROXY_ENV`

This selects the llmProxy environment: development, staging, or production. It is used to derive defaults and runtime behavior.

May be omitted: yes.  
Value when omitted: automatic, based on the runtime/profile resolution logic.  
Example: `LLMPROXY_ENV=production`

## `LLMPROXY_GLOBAL_SERVICE`

This enables the reserved-port global service behavior.

May be omitted: yes.  
Value when omitted: off, effectively `0`.  
Example: `LLMPROXY_GLOBAL_SERVICE=1`

## `LLMPROXY_HOME`

This is the llmProxy runtime data directory. It affects where tokens, service data, and runtime state are stored.

May be omitted: yes.  
Value when omitted: an OS-specific default path is used automatically.  
Example: `LLMPROXY_HOME=/Users/alessio/Library/Application Support/llmProxy`

## `LLMPROXY_HOST_PROJECTS_ROOT`

This is mainly useful in Docker-based setups, where the host projects root needs to be mounted into the container.

May be omitted: yes.  
Value when omitted: an OS-specific default is inferred automatically.  
Example: `LLMPROXY_HOST_PROJECTS_ROOT=/Users`

## `LLMPROXY_INFERENCE_INFO_INLINE`

This prepends the selected provider/model information inline in the response. It is useful when you want to see exactly what the proxy used.

May be omitted: yes.  
Value when omitted: for project settings, effectively off, so `0`.  
Example: `LLMPROXY_INFERENCE_INFO_INLINE=1`

## `LLMPROXY_LOCALE`

This controls the language of install/update CLI messaging where locale support exists.

May be omitted: yes.  
Value when omitted: automatic locale selection.  
Example: `LLMPROXY_LOCALE=en`

## `LLMPROXY_LOG_MAX_BYTES`

This sets the maximum size of a JSONL log file before rotation happens.

May be omitted: yes.  
Value when omitted: `5242880`.  
Example: `LLMPROXY_LOG_MAX_BYTES=5242880`

## `LLMPROXY_LOG_MAX_FILES`

This limits how many rotated log files are retained.

May be omitted: yes.  
Value when omitted: `5`.  
Example: `LLMPROXY_LOG_MAX_FILES=5`

## `LLMPROXY_LOG_RETENTION_DAYS`

This controls log retention. Development/staging and production may use different runtime defaults.

May be omitted: yes.  
Value when omitted: typically `7` in development/staging and `30` in production.  
Example: `LLMPROXY_LOG_RETENTION_DAYS=30`

## `LLMPROXY_MODE`

This chooses the runtime mode of the proxy. In most local setups, `standalone` is the correct choice.

May be omitted: yes.  
Value when omitted: `standalone`.  
Example: `LLMPROXY_MODE=standalone`

## `LLMPROXY_PROVIDER_MAX_CONCURRENT`

This is the preferred number of simultaneous in-flight requests per provider. Once a provider reaches it, new requests go to the next provider with spare capacity (the least loaded saturated provider is still used if nothing else is available). A provider record can override it with its own `max_concurrent`. **Service-scoped, hot-reloadable.**

May be omitted: yes.  
Value when omitted: `4`. `0` disables the cap.  
Example: `LLMPROXY_PROVIDER_MAX_CONCURRENT=6`

## `LLMPROXY_MEDIA_WAIT_MS`

How long (in milliseconds, default `180000`) an image or video request waits for the media provider (kie.ai) to finish. Used by `POST /v1/images/generations` and by `POST /v1/messages` with an image/video model; `POST /v1/videos` never waits (it returns the task right away). On expiry the request answers `504`. **Service-scoped, requires a restart.**

Example: `LLMPROXY_MEDIA_WAIT_MS=300000`

## `LLMPROXY_MEDIA_POLL_INTERVAL_MS`

How often (in milliseconds, default `2000`) llmProxy asks the media provider whether a task is done. **Service-scoped, requires a restart.**

Example: `LLMPROXY_MEDIA_POLL_INTERVAL_MS=1000`

## `LLMPROXY_PROVIDER_FREE_MAX_CONCURRENT`

This is the concurrency cap for accounts marked `free_model=true` (default `2`), lower than `LLMPROXY_PROVIDER_MAX_CONCURRENT` because free tiers fail under overload. A `max_concurrent` set on the account itself still wins. Among accounts serving the same model, the one with fewer requests in flight is tried first, so a burst spreads instead of filling the first account. **Service-scoped, hot-reloadable.**

Example: `LLMPROXY_PROVIDER_FREE_MAX_CONCURRENT=1`

## `LLMPROXY_PROVIDER_QUEUE_MS`

This is how long (in milliseconds) a request waits when every provider is busy or about to recover from a cooldown, instead of failing or overloading a provider (exhausted accounts — no credit or quota — are never waited on). After the budget expires the request proceeds on the best-ordered provider. **Service-scoped, hot-reloadable.**

May be omitted: yes.  
Value when omitted: `5000`. `0` means never wait.  
Example: `LLMPROXY_PROVIDER_QUEUE_MS=2000`


## `LLMPROXY_RUNTIME_PROFILE`

This is the higher-level profile selector used to derive several runtime defaults together.

May be omitted: yes.  
Value when omitted: automatic profile resolution.  
Example: `LLMPROXY_RUNTIME_PROFILE=production`

## `LLMPROXY_SECRET`

This is the optional HMAC secret used for internal signing/security-sensitive flows.

May be omitted: yes.  
Value when omitted: unset, meaning no explicit secret is configured.  
Example: `LLMPROXY_SECRET=replace-with-a-real-secret`

## `LLMPROXY_SERVICE_RUNTIME`

This selects whether the persistent service runs natively or under Docker.

May be omitted: yes.  
Value when omitted: automatic/default runtime selection, usually `native`.  
Example: `LLMPROXY_SERVICE_RUNTIME=docker`

