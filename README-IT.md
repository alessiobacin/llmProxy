# llmProxy

`llmProxy` e` un package standalone che espone un proxy multi-provider Anthropic-compatible su `/v1/messages` e una CLI globale per setup, gestione provider, status, log, servizio persistente e fallback tra più provider. Al momento e` ottimizzato principalmente per workflow Claude Code.

> **Modalita` platform v11**: `LLMPROXY_MODE=standalone` e` il default ed e` il percorso consigliato per checkout locale, `llmproxy run` e installazione persistente utente. `LLMPROXY_MODE=platform` resta disponibile come modalità di compatibilita` esplicita per il boundary gateway V11 su `/v1/llm/*`. Note di contesto: [docs/V11-REFACTOR-IMPLEMENTATION-PLAN.md](docs/V11-REFACTOR-IMPLEMENTATION-PLAN.md).

## Quick Start

### 0. Clonare la repository

Se parti da zero, clona la repository in locale ed entra nella cartella del progetto:

```bash
git clone https://github.com/alessiobacin/llmProxy.git
cd llmProxy
```

Poi installa le dipendenze del checkout locale:

```bash
pnpm install
```

Se non hai `pnpm`, installalo prima:

```bash
npm install -g pnpm
```

### Bootstrap persistente consigliato

Se vuoi installare la CLI in modo persistente con un solo comando, puoi scegliere esplicitamente tra variante italiana e variante inglese.

### Installare `llmProxy` in italiano o in inglese

#### Variante italiana

Usa questi comandi se vuoi che il percorso di installazione continui a mostrare messaggi e spiegazioni in italiano:

```bash
pnpm run install:persistent-it
```

Se la CLI e` gia` disponibile nel `PATH` perche` l'hai gia` installata globalmente in precedenza, puoi usare anche:

```bash
llmproxy install:persistent-it
```

#### Variante inglese

Usa questi comandi se vuoi che il percorso di installazione mostri messaggi, help ed errori in inglese:

Se preferisci usare un comando CLI in inglese direttamente dal checkout locale, puoi ottenere lo stesso risultato con:

```bash
node bin/llmproxy.js install
```

Se `llmproxy` e` gia` disponibile nel `PATH`, puoi usare direttamente:

```bash
llmproxy install
```

`llmproxy install` e` un alias di `llmproxy install:persistent-en`.
Se vuoi anche la scheda comando in inglese, usa:

```bash
llmproxy help install
```

In breve:

- italiano: `pnpm run install:persistent-it` oppure `llmproxy install:persistent-it`
- inglese: `pnpm run install:persistent-en`, `node bin/llmproxy.js install:persistent-en`, `node bin/llmproxy.js install` oppure `llmproxy install`

Compatibilita`:

- `pnpm run install:persistent` continua a puntare al percorso italiano

Il bootstrap:

- rileva automaticamente l'OS supportato (`macOS` o `Linux`)
- verifica i prerequisiti necessari prima di iniziare l'installazione globale
- stampa i comandi consigliati per il tuo OS se mancano `npm`, `systemd`, Docker o Docker Compose
- installa globalmente la CLI corrente con `pnpm install -g`
- rimuove eventuali wrapper globali duplicati
- lancia `llmproxy service:start` tramite il binario globale appena installato
- forza i default del servizio persistente a `LLMPROXY_MODE=standalone` e `LLMPROXY_SERVICE_RUNTIME=native` durante il bootstrap

In questo modo il servizio persistente punta sempre all'installazione globale definitiva partendo dal checkout locale del repository.
Per i profili che usano Docker, l'installer accetta sia `docker compose` sia il binario legacy `docker-compose`.

### 1. Verifica setup runtime

```bash
llmproxy setup
```

Mostra:

- data root del package
- service manager nativo selezionato per l'OS

### 2. Aggiungere il provider Copilot

```bash
llmproxy provider:add copilot
```

La CLI:

1. richiede un device code a GitHub
2. stampa URL e codice di autorizzazione
3. aspetta il completamento del login
4. salva il provider localmente

### 3. Avvio in foreground

```bash
llmproxy run
```

Per default il server parte su:

```text
http://127.0.0.1:5045
```

### 4. Aggiungere provider e ordine di fallback

```bash
llmproxy provider:available
llmproxy provider:add copilot --name "Copilot Primary"
llmproxy provider:add kimi --api-key "$KIMI_API_KEY" --model kimi-k2.5 --vision false
llmproxy provider:list
llmproxy provider:status
llmproxy provider:order kimi 2
llmproxy provider:rename kimi "Kimi Fallback"
```

### 5. Installazione come servizio persistente

```bash
llmproxy service:start
```

Oppure, se vuoi fare installazione globale + attivazione del servizio in un solo passo:

```bash
pnpm run install:persistent-it
```

Per lo stesso flusso in inglese:

```bash
pnpm run install:persistent-en
```

Su macOS questo crea e carica un `LaunchAgent` utente.
Su Linux questo crea e abilita un servizio `systemd --user`.

### 6. Configurare Claude Code con il modello desiderato

```bash
llmproxy models:list
llmproxy claude:setup --model 2
```

### 7. Stato e log del servizio

```bash
llmproxy status
llmproxy test
llmproxy test --all-providers
llmproxy stats
llmproxy logs
llmproxy logs --follow
llmproxy help
llmproxy version
```

## Configurare Claude Code

Se vuoi usare `llmProxy` come backend di Claude Code, devi puntare Claude al proxy locale invece che all'endpoint Anthropic diretto.

Nel progetto da cui userai Claude Code, puoi configurare automaticamente `.claude/settings.json` eseguendo:

```bash
llmproxy models:list
llmproxy claude:setup --model 2
```

Il comando crea o aggiorna `.claude/settings.json` nella cartella corrente facendo merge della sezione `env` con valori compatibili con `llmProxy`.
L'opzione `--model` accetta l'indice numerico preso da `llmproxy models:list`.
Quando sei autenticato, `llmproxy models:list` legge il catalogo live da GitHub Copilot e lo salva in cache locale, quindi l'indice riflette i modelli realmente disponibili per il tuo account.

Se preferisci configurare a mano, imposta sia il campo top-level `model` sia la sezione `env` in modo coerente:

```json
{
  "model": "llmProxy",
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:5045",
    "API_TIMEOUT_MS": "3000000",
    "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS": "1",
    "LLMPROXY_SENDGRID_API_KEY": "",
    "LLMPROXY_SENDGRID_FROM_EMAIL": "",
    "LLMPROXY_SENDGRID_TO_EMAIL": "",
    "LLMPROXY_SENDGRID_TO_MESSAGE_TYPE": "service_unreachable,service_recovered,provider_error"
  }
}
```

### Richieste parallele e bilanciamento dei provider

Quando molte inferenze partono insieme, llmProxy non le manda più tutte al primo provider. Mantiene in memoria uno stato per provider e ordina i candidati a ogni richiesta:

1. provider con capacità libera, nell'ordine configurato (o riordinato automaticamente): senza carico l'ordine resta esattamente quello configurato;
2. provider al limite di concorrenza, il meno carico per primo (restano usabili se non c'è altro: il proxy non li rifiuta);
3. provider in cooldown, quello che si riprende prima per primo.

Un provider entra in cooldown dopo `429` (rispettando `Retry-After`, altrimenti backoff esponenziale 5s→60s), `402` (5 min), `401`/`403` (60 s), `500/502/503/504/529` ed errori di rete (backoff 3s→30s). Una risposta riuscita azzera il cooldown. Errori del client come `400`/`404` non attivano mai un cooldown. Se tutti i provider sono occupati o in cooldown e uno si libera entro il budget di coda, la richiesta aspetta invece di fallire; anche il passaggio al provider successivo dopo un errore rispetta i limiti di capacità.

- `LLMPROXY_PROVIDER_MAX_CONCURRENT=<n>` — richieste in corso preferite per provider prima di passare al successivo (default `4`, `0` = nessun limite). Un record provider può avere un proprio `max_concurrent`.
- `LLMPROXY_PROVIDER_QUEUE_MS=<ms>` — attesa massima in coda (default `5000`, `0` = non attendere).

Entrambe sono hot-reloadable (`llmproxy config:set ... --scope service`). Stato in tempo reale: `GET /api/providers/load`.

**Gli account senza quota o credito scendono in fondo, senza timer.** Quando l'upstream risponde `402`, oppure `429` con messaggio di limite d'uso o saldo insufficiente (o `429` senza `Retry-After`), l'account è marcato come esaurito: i crediti non tornano in pochi minuti, quindi non viene riprovato a tempo. Resta in fondo all'ordine di chiamata finché **tutti** gli account sono esauriti; a quel punto vengono riprovati dal fallimento più vecchio. L'unica scadenza è un momento di azzeramento comunicato dal provider (ad esempio "resets in 2d 8h"). Gli account sani restano in alto: dopo la prima richiesta che scopre quelli esauriti, le successive provano un solo account. Una risposta riuscita azzera subito lo stato, che è salvato in `provider-health.json` (cartella dati del servizio) e sopravvive ai riavvii. Un `429` con `Retry-After` breve e ogni altro errore (`5xx`, rete, timeout) restano una pausa breve (da 3s fino a 60s). Quando un account diventa esaurito llmProxy invia una mail SendGrid (`provider_credit_exhausted`) con la tabella della situazione di **tutti** i provider. Stato live: `llmp providers:health` (`GET /v1/providers/health`, disponibile anche sul servizio Docker, dove `/api/*` non è registrato); `POST /api/providers/load/reset` (body `{"id":"<account>"}`, oppure vuoto per tutti) lo toglie a mano, per esempio dopo una ricarica.

### Scegliere l'LLM: auto, gruppo o singolo account

Il selettore dei modelli del client (`GET /v1/models`) propone tre tipi di scelta:

| Scelta | Id nel selettore | Cosa fa llmProxy |
|---|---|---|
| Auto | `llmproxy` | sceglie da solo tra tutti i provider (ordine, carico, fallback) |
| Gruppo di account | `group:<nome>` | smista il traffico su **tutti gli account che usano quell'LLM**, bilanciando il carico; il fallback resta dentro il gruppo |
| Singolo account | `<modello>@<id account>` | usa esattamente quell'account, senza fallback |

Esempio: 3 account OpenCode su un modello e 4 su un altro danno `1` (auto) `+ 2` (gruppi) `+ 7` (account) `= 10` opzioni. Un client può usare un gruppo per un task e l'altro gruppo per il successivo.

**Come si formano i gruppi**

- *Automatici*: gli account con lo stesso modello predefinito formano un gruppo col nome del modello (servono almeno due account; un account isolato compare solo come account).
- *Manuali*: `llmproxy provider:update <id> --group <nome>` mette un account in un gruppo con nome (`--group none` lo toglie). Un gruppo manuale ha la precedenza su quello automatico e compare anche con un solo account. I nomi vengono normalizzati (minuscolo, spazi → `-`).
- `llmproxy provider:groups` (o `GET /api/providers/groups`) elenca ogni gruppo con i suoi account e l'etichetta da scegliere nel client; `provider:list` mostra `group=` per ogni account che ne fa parte.
- Account disabilitati o senza credenziali non entrano mai in un gruppo. Conta l'id del modello: lo stesso id servito da venditori diversi è un solo gruppo; usa `--group` per separarli o per unire id con nomi diversi.

**Scelta da un progetto**: imposta `ANTHROPIC_DEFAULT_MODEL=group:<nome>` (oppure `modello@account`) in `.claude/settings.json`.

**Regole da sapere**

- Una richiesta su un gruppo è servita **solo** dagli account di quel gruppo; se falliscono tutti, la richiesta fallisce: non finisce mai in silenzio su un altro modello.
- Un gruppo inesistente risponde `404` con codice `UNKNOWN_MODEL_GROUP` ed elenca i gruppi esistenti.
- Tra gli account che servono lo stesso modello passa **per primo il meno carico** (a parità vale l'ordine configurato), quindi una raffica di richieste simultanee finisce su account diversi; gli account con `free_model` accettano meno richieste parallele (`LLMPROXY_PROVIDER_FREE_MAX_CONCURRENT`, default 2). Una sessione resta sul suo account per la cache dei prompt, a meno che sia più carico di 2 o più richieste rispetto a un fratello.
- Anche il nome nudo del modello funziona come il gruppo: chiedendo `ernie-5.5-flash` (o solo `ernie`, se indica un solo gruppo) il traffico è bilanciato sugli account che servono quel modello, con failover tra di loro e mai su un altro modello. Tipi/id di provider (`deepseek`, `opencode`) e prefissi ambigui mantengono il significato di sempre.
- Dentro un gruppo vale il bilanciatore descritto sopra (`LLMPROXY_PROVIDER_MAX_CONCURRENT`, cooldown, coda).
- Le vecchie etichette `provider:model` continuano a instradare, ma non compaiono più nel catalogo.

### Generazione di immagini e video (kie.ai)

llmProxy genera immagini e video tramite [kie.ai](https://kie.ai), con gli endpoint standard OpenAI e, per i client Anthropic, con `/v1/messages`. Aggiungi l'account indicando cosa produce:

```bash
llmproxy provider:add kie --api-key <key> --img --vid              # immagini e video
llmproxy provider:add kie --api-key <key> --img nano-banana-pro    # solo immagini, con modello predefinito
llmproxy provider:update kie --vid true --vid-model veo3           # modifica successiva
```

`--img` abilita la generazione di immagini e `--vid` quella di video; un modello dopo il flag (oppure `--img-model` / `--vid-model`) imposta il predefinito dell'account (altrimenti `nano-banana-2` per le immagini e `veo3_fast` per i video). La chiave viene verificata sul credito kie.ai prima del salvataggio e `provider:list` mostra `img=` / `vid=`. Un account media **non partecipa mai alle richieste chat** e non compare in `/v1/models`.

| Endpoint | Standard | Note |
| --- | --- | --- |
| `POST /v1/images/generations` | OpenAI Images | `prompt`, `model`, `n` (max 4), `size` (convertito nel formato più vicino), `response_format` (`url` o `b64_json`). I nomi generici OpenAI (`dall-e-3`, `gpt-image-1`) usano il modello predefinito dell'account; qualsiasi id kie.ai passa così com'è (`flux-2/pro-text-to-image`, `seedream/...`). Estensioni: `provider` fissa un account, `extra_body` viene unito all'input del modello, `image_urls` aggiunge immagini di riferimento. |
| `POST /v1/videos` | OpenAI Videos | Restituisce subito `{id, object:"video", status:"queued"}`. `model` (`veo3_fast`, `veo3`, `kling/...`, `sora-2` = predefinito), `prompt`, `size`, `seconds`. |
| `GET /v1/videos/{id}` | OpenAI Videos | `queued` / `in_progress` / `completed` / `failed`. |
| `GET /v1/videos/{id}/content` | OpenAI Videos | `302` al file finito (`409` finché non è pronto). |
| `POST /v1/messages` | Anthropic Messages | Anthropic non ha un'API di generazione immagini/video: quando `model` è un modello immagine o video (`nano-banana-2`, `veo3_fast`, `kling/...`, il modello predefinito di un account, oppure `image:<modello>` / `video:<modello>`), llmProxy lo genera e risponde con una normale risposta Messages (o eventi SSE con `stream: true`) il cui testo contiene l'URL del file, come immagine markdown per le foto. |

Le richieste media usano lo stesso bilanciamento della chat: le richieste simultanee si distribuiscono sugli account media, un account senza credito (`402`) va in fondo finché non sono esauriti tutti (e parte l'avviso SendGrid) e si passa automaticamente al successivo. kie.ai conserva i file per 14 giorni. `LLMPROXY_MEDIA_WAIT_MS` (default 180 s) limita l'attesa delle richieste immagine; vedi [`llmproxy_settings.md`](llmproxy_settings.md).

### Preferenze modello per provider e catena di fallback

Puoi instradare modelli diversi su provider diversi direttamente da `ANTHROPIC_DEFAULT_MODEL` usando una lista separata da virgole:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:7045",
    "ANTHROPIC_DEFAULT_MODEL": "copilot:gpt-5.4,kimi:kimi-k2.5",
    "API_TIMEOUT_MS": "3000000",
    "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS": "1"
  },
  "model": "llmProxy",
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Glob|Grep",
        "hooks": [
          {
            "type": "command",
            "command": "[ -f graphify-out/graph.json ] && echo '{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"additionalContext\":\"graphify: Knowledge graph exists. Read graphify-out/GRAPH_REPORT.md for god nodes and community structure before searching raw files.\"}}' || true"
          }
        ]
      }
    ]
  }
}
```

Come funziona:

- `copilot:gpt-5.4,kimi:kimi-k2.5` significa: usa `gpt-5.4` quando il provider attivo e` Copilot, e usa `kimi-k2.5` quando la richiesta va in fallback su Kimi.
- La precedenza e` esplicita: override di progetto da `.claude/settings.json` `ANTHROPIC_DEFAULT_MODEL` > chain provider/modello esplicita nella richiesta > `default_model` del provider e ordine fallback utente.
- Se la chain e` parziale, llmProxy appende i provider restanti nell'ordine utente corrente usando il `default_model` di ciascuno.
- Dentro un progetto con `ANTHROPIC_DEFAULT_MODEL`, `llmproxy provider:list` mostra la chain effettiva del progetto nell'ordine reale di esecuzione.
- In caso di errori ritentabili (ad esempio `401`, `408`, `429`, molti `5xx`, errori di rete, oppure errori di modello non valido), `llmProxy` passa al provider successivo.
- `model` puo` essere un'etichetta UI come `llmProxy`; la logica di instradamento e` guidata da `ANTHROPIC_DEFAULT_MODEL` e dai default dei provider.

Esempio di setup:

```bash
llmproxy provider:add default --name "Default GitHub Copilot" --model "gpt-5.4"
llmproxy provider:add kimi --provider kimi --api-key "$KIMI_API_KEY" --model "kimi-k2.5"
llmproxy provider:order default 1
llmproxy provider:order kimi 2
llmproxy provider:list
```

### Significato delle variabili

- `model`
  E` principalmente l'etichetta mostrata da Claude Code in UI/sessione. Puoi mantenerlo come `llmProxy`.

- `ANTHROPIC_BASE_URL`
  Deve puntare al proxy `llmProxy`. Il default di questo package e` `http://127.0.0.1:7045`.
- `ANTHROPIC_DEFAULT_MODEL`
  E` opzionale. Usalo solo se vuoi override di routing locali al progetto, per esempio un modello singolo o una chain provider come `copilot:gpt-5.4,kimi:kimi-k2.5`.
- `API_TIMEOUT_MS`
  Puoi lasciare un timeout alto se vuoi evitare timeout prematuri su task lunghi.
- `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS`
  Utile per mantenere un comportamento piu` prevedibile lato Claude Code.

### Differenze rispetto ad altre configurazioni locali

Se stavi gia` usando un proxy locale o una configurazione precedente di Claude Code, qui ci sono le differenze importanti:

- `ANTHROPIC_BASE_URL` deve puntare al servizio `llmProxy`
- `model` puo` essere una label UI stabile (`llmProxy`) e non deve per forza coincidere con la catena di routing
- `ANTHROPIC_DEFAULT_MODEL` e` opzionale e va impostato solo se vuoi override di routing locali al progetto
- non serve PM2: il servizio persistente viene gestito dal service manager nativo (`launchd` o `systemd --user`)

Se `ANTHROPIC_DEFAULT_MODEL` e` vuoto o assente:

- `llmProxy` non ricava automaticamente una provider chain da `model: llmProxy`.
- Il routing va in fallback su modello della richiesta e/o sui `default_model` dei provider (se configurati con `provider:add ... --model ...`).
- Se nessuno dei due e` disponibile, sul percorso Copilot viene usato il fallback interno al modello mappato di default.

Esempio minimo:

```json
{
  "model": "llmProxy",
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:7045"
  }
}
```

Esempio con override locale al progetto:

```json
{
  "model": "llmProxy",
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:7045",
    "ANTHROPIC_DEFAULT_MODEL": "kimi:kimi-k2.5"
  }
}
```

### Sequenza consigliata

1. installa o avvia `llmProxy`
2. esegui `llmproxy provider:add copilot`
3. esegui `llmproxy service:start` oppure `llmproxy run`
4. esegui `llmproxy models:list`
5. esegui `llmproxy claude:setup --model <indice>` nel progetto che vuoi usare con Claude Code
6. riapri Claude Code o riavvia la sessione del tool

## Endpoint HTTP

Oltre agli endpoint core (`/health`, `/auth/status`, `/auth/logout`, `/v1/messages`), `llmProxy` espone anche endpoint REST per i comandi CLI runtime.

### Contesto di addebito per `/v1/llm/*`

Per gli endpoint platform (`/v1/llm/messages`, `/v1/llm/chat/completions`) il chiamante deve inviare una gerarchia completa per l'attribuzione chargeback.

Campi obbligatori in `X-Hierarchy-Context`:

- `master_company`
- `tenant_id`
- `client_id`
- `project_id`
- `scope_type`
- `scope_id`

Esempio:

```http
X-Hierarchy-Context: {"scope_type":"project","scope_id":"p-1","master_company":"mc-1","tenant_id":"t-1","client_id":"c-1","project_id":"p-1"}
```

Dimensioni metering opzionali possono essere inviate in `X-Metering-Context` con `custom_dimensions` e vengono emesse nei record di metering:

```http
X-Metering-Context: {"caller_module":"orchestrator-v10","operation_id":"op-777","cost_accounting_required":true,"custom_dimensions":{"workflow":"content-generation"}}
```

Formato risposta standard degli endpoint REST runtime:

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

`success=true` equivale a `exitCode=0`. In caso di errore applicativo, la risposta e` `400` con `success=false`.

### API di query metering (platform mode)

Quando il proxy gira in platform mode (`LLMPROXY_MODE=platform`), ogni richiesta proxata viene aggiunta come riga JSON al file del sink metering. Due endpoint HTTP permettono di interrogare questi dati senza dover parsare il file direttamente.

#### `GET /v1/llm/metering` — lista paginata di record

Restituisce i record metering grezzi. Ogni record e` uno snapshot audit-ready di una singola richiesta di inferenza:

| Campo | Descrizione |
|---|---|
| `timestamp` | UTC ISO 8601, quando e` stata inviata la risposta |
| `request_id` | ID univoco generato dal proxy (`req_<16 hex chars>`) |
| `trace_id` | `X-Trace-Id` fornito dal chiamante, per correlazione |
| `provider` / `model_used` | Chi ha effettivamente servito la richiesta |
| `duration_ms` | Latenza wall-clock dalla ricezione alla risposta |
| `success` / `error_code` | Esito |
| `tokens_input` / `tokens_output` | Conteggio token |
| `fallback_count` | Quanti provider sono stati tentati prima del successo |
| `master_company` / `tenant_id` / `client_id` / `project_id` | Gerarchia di billing |
| `scope_type` / `scope_id` | Scope di billing corrente |
| `master_user_id` / `tenant_user_id` / `client_user_id` / `project_user_id` | ID utente per livello |
| `caller_module` / `operation_id` / `custom_dimensions` | Dimensioni di contesto metering |
| `agent` / `mansione` / `task_id` | Dimensioni a livello agente (da `custom_dimensions`) |

**Contratto di emissione sulle richieste fallite:**

- Un fallimento a **livello provider** (HTTP 4xx/5xx dal provider, o errore di rete nel trasporto) produce **sempre** un record metering con `success: false` e `error_code` corrispondente (`AUTH_REQUIRED`, `HTTP_<status>`, `NETWORK_ERROR`); quando nessun altro provider/modello/proxy puo` salvare la richiesta, il record terminale porta l'`error_code` dell'**ultimo tentativo** effettuato. `logs` e `GET /v1/llm/metering?success=false` riflettono questi record.
- Se il loop dei provider termina **senza alcun tentativo** (es. richiesta con immagini e nessun provider vision-capable: tutti i provider vengono saltati), viene emesso un record `success: false` con `error_code: PROVIDER_FALLBACK_EXHAUSTED` — l'unico caso in cui quel codice compare.

**Parametri di query** (tutti opzionali):

| Parametro | Tipo | Descrizione |
|---|---|---|
| `limit` | integer 1–1000 | Record per pagina (default `100`) |
| `offset` | integer ≥ 0 | Salta N record (default `0`) |
| `order` | `desc` \| `asc` | Prima i piu` recenti (default) o i piu` vecchi |
| `from` | ISO 8601 | Filtro: `timestamp >= from` |
| `to` | ISO 8601 | Filtro: `timestamp <= to` |
| `success` | `true` \| `false` | Filtro per esito |
| `project_id` | string | Filtro match esatto |
| `tenant_id` | string | Filtro match esatto |
| `client_id` | string | Filtro match esatto |
| `master_company` | string | Filtro match esatto |
| `scope_type` | string | Filtro match esatto |
| `scope_id` | string | Filtro match esatto |
| `provider` | string | Filtro match esatto |
| `master_user_id` / `tenant_user_id` / `client_user_id` / `project_user_id` / `user_id` | string | Filtro esatto per livello utente |
| `request_id` | string | Cerca un singolo specifico request |

**Esempio — ultime 20 richieste per un progetto:**

```http
GET /v1/llm/metering?project_id=p-1&limit=20&order=desc
```

**Esempio — richieste fallite in una finestra temporale:**

```http
GET /v1/llm/metering?success=false&from=2026-05-01T00:00:00Z&to=2026-05-01T23:59:59Z
```

**Forma della risposta:**

```json
{
  "records": [ /* array di MeteringRecord */ ],
  "total": 142,
  "limit": 20,
  "offset": 0,
  "order": "desc"
}
```

`total` e` il conteggio di tutti i record che corrispondono ai filtri (non solo la pagina corrente). Usa `offset` per la paginazione:

```
page 1: offset=0,  limit=20  → records 0–19
page 2: offset=20, limit=20  → records 20–39
```

#### `GET /v1/llm/metering/stats` — statistiche aggregate

Accetta gli stessi parametri di filtro dell'endpoint lista (i parametri di paginazione vengono ignorati). Restituisce statistiche aggregate sull'intero set di record filtrato:

**Esempio — riepilogo costi per un progetto, mese corrente:**

```http
GET /v1/llm/metering/stats?project_id=p-1&from=2026-05-01T00:00:00Z
```

**Forma della risposta:**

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

**Note:**
- Entrambi gli endpoint rispondono `404` se il proxy non e` in platform mode.
- Il file JSONL viene letto a ogni richiesta HTTP — non viene mantenuta alcuna cache in memoria.
- I record vengono aggiunti in ordine cronologico; `order=desc` inverte la slice dopo il filtraggio.
- I campi vengono redatti dei contenuti sensibili (corpo dei messaggi, API key) prima della scrittura su disco, quindi i record salvati non contengono il testo dei prompt.

### Health

```http
GET /health
```

Risposta esempio:

```json
{
  "ok": true,
  "authenticated": true
}
```

### Stato auth locale

```http
GET /auth/status
```

### Logout locale

```http
POST /auth/logout
```

### Registry provider (`/v1/llm/providers`)

Registry dei provider lato piattaforma, separato dallo store locale delle credenziali `copilot-token.json`. Viene persistito in `provider-registry.json` dentro il data root ed e` usato dal routing in platform mode; le entry non vengono rispecchiate automaticamente nella lista provider della CLI.

```http
GET    /v1/llm/providers
POST   /v1/llm/providers
DELETE /v1/llm/providers/{id}
```

- `GET /v1/llm/providers` restituisce `{ entries: [...] }`, filtrato opzionalmente dai parametri `scope_type`, `scope_id` o `provider`.
- `POST /v1/llm/providers` fa upsert di una entry; in platform mode e` richiesta la HierarchyContext (`400 HIERARCHY_CONTEXT_REQUIRED` se assente) e viene applicata la proprieta` tenant (`403 AUTH_REQUIRED` se non si e` admin/owner).
- `DELETE /v1/llm/providers/{id}` rimuove una entry e risponde `404 NOT_FOUND` quando non esiste.

### API runtime (CLI via REST)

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

Note operative:

- `GET /api/logs` e` uno snapshot (tail statico).
- `GET /api/logs?follow=true` **non e` supportato**: risponde `400` con un messaggio esplicito. Per il tail live usa `GET /api/logs/stream` (SSE).
- `GET /api/logs/stream` e` streaming live via Server-Sent Events (SSE).
- query opzionale `intervalMs` su `/api/logs/stream` (minimo 200ms).
- `GET /api/config` e `GET /api/config/{key}` richiedono un project path risolvibile: passa `projectPath` (query/body) o l'header `x-project-path`, altrimenti l'API risponde `403 PROJECT_PATH_NOT_ALLOWED`.
- Le chiavi di configurazione sono **scope-bound**: leggere o scrivere una chiave service-scope (es. `LLMPROXY_ENV`) senza `scope=service` fallisce con `400`. Vale anche per `config:get <key>` da CLI: passa `--scope service`.
- `POST /api/config/{key}` con una chiave `restartRequired` risponde `"restarting": true` e pianifica un riavvio del servizio (200 ms); `DBLAYER_URL`, `EVENTBUS_URL`, `LLMPROXY_SENDGRID_*` e `LLMPROXY_REORDERING` sono hot-reloadable e riconfigurano i sink senza riavvio.
- `POST /api/claude/setup` accetta body JSON con:

```json
{
  "projectPath": "/assoluto/percorso/progetto",
  "model": "2"
}
```

- `POST /api/providers/order` accetta:

```json
{
  "id": "backup",
  "position": 1
}
```

- `POST /api/providers/{id}/rename` accetta:

```json
{
  "name": "Backup EU"
}
```

- `POST /api/providers/{id}/api-key` imposta una credenziale API-key per un provider noto (non-Copilot):

```json
{
  "api_key": "sk-...",
  "name": "La mia chiave OpenRouter"
}
```

- `PATCH /api/providers/{id}` aggiorna i metadati del provider e richiede un envelope `patch` esplicito — i campi piatti vengono rifiutati con `400`:

```json
{
  "patch": {
    "vision": false,
    "free_model": true,
    "name": "Il mio provider rinominato"
  }
}
```

- `DELETE /api/providers/{id}` risponde `200` in caso di successo e `404` (payload CLI-style, `success: false`, `Provider non trovato`) quando il provider non esiste.

- Gate API-key in ingresso: quando `LLMPROXY_API_KEY` e` configurata (o in produzione), tutti gli endpoint tranne `/health`, `/auth/logout`, `/v1/llm/health`, `/v1/models` richiedono `Authorization: Bearer <key>` oppure `x-api-key: <key>`.

### Compatibilità Anthropic + OpenAI: come funziona

llmProxy parla tre dialetti lato client sulla stessa porta e raggiunge provider che parlano uno di due dialetti lato upstream. Internamente ogni richiesta viene normalizzata nella forma Anthropic Messages, passa per la stessa selezione provider, bilanciamento del carico e catena di fallback, e viene riconvertita nel dialetto usato dal client.

| Dialetto client | Route (standalone) | Route (platform, richiedono gli header di gerarchia) |
|---|---|---|
| Anthropic Messages | `POST /v1/messages` | `POST /v1/llm/messages` |
| OpenAI Chat Completions | `POST /v1/chat/completions` | `POST /v1/llm/chat/completions` |
| OpenAI Responses | `POST /v1/responses` | `POST /v1/llm/responses` |
| Catalogo modelli | `GET /v1/models`, `GET /v1/models/:id` | — |

- **Streaming** in ogni combinazione: eventi SSE Anthropic, chunk OpenAI `chat.completion.chunk` chiusi da `data: [DONE]`, eventi Responses (`response.created`, `response.output_text.delta`, `response.completed`).
- **Tool** in entrambe le direzioni: `tool_calls` / messaggi `role: "tool"` OpenAI e blocchi `tool_use` / `tool_result` Anthropic vengono tradotti nel dialetto del provider upstream.
- **Header upstream** secondo il provider: `Authorization: Bearer` per provider in stile OpenAI, `x-api-key` più `anthropic-version` per provider in stile Anthropic (`anthropic` e i modelli OpenCode Go che usano l'endpoint Messages).
- **Auth in ingresso** (quando il gate è attivo): `Authorization: Bearer <LLMPROXY_API_KEY>` oppure `x-api-key: <LLMPROXY_API_KEY>`, su tutti i dialetti.
- **Scelta del modello**: `llmproxy` (o `llmproxy auto`) per il routing dinamico, oppure forzalo con `provider:model`, `provider#model`, `model@provider` o il campo `provider` nel body. Gli errori scorrono nella catena ordinata dei provider.
- **Non implementati**: Assistants, embeddings, files, batches, fine-tuning.

L'intera matrice (3 dialetti client × 2 dialetti upstream, streaming e non, tool call e tool result) è coperta end-to-end con socket HTTP reali in `tests/e2e-dual-compat.test.js`.

### Proxy Anthropic-compatible

```http
POST /v1/messages
```

Body minimo di esempio:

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
          "text": "Ciao"
        }
      ]
    }
  ]
}
```

Per migliorare il logging del progetto chiamante, aggiungi se possibile:

```http
x-project-path: /assoluto/percorso/del/progetto
```

### Provider OpenAI-compatible (per client generici)

`llmProxy` espone una superficie OpenAI-compatible. Qualunque client che accetta una base URL OpenAI custom per **Chat Completions** puo` usarlo come provider: VS Code Copilot Chat, OpenCode, SDK OpenAI-compatible, LangChain e script generici. Nulla di Anthropic-specific su questa superficie: body di richiesta/risposta, chunk di streaming ed errori seguono le forme OpenAI.

“OpenAI-compatible” qui significa compatibilita` con Chat Completions e Responses; non promette tutte le API prodotto di OpenAI, come Assistants, embeddings, files, batches o fine-tuning.

#### Base URL e auth

- Base URL: `http://127.0.0.1:5045/v1` (`6045` staging, `7045` production).
- Auth: quando il gate in ingresso e` attivo (`LLMPROXY_API_KEY` configurata, o produzione), invia `Authorization: Bearer <LLMPROXY_API_KEY>` (funziona anche `x-api-key: <key>`). `GET /v1/models` resta pubblico anche col gate attivo, cosi` i client possono sempre recuperare prima il catalogo.

#### `GET /v1/models` — catalogo modelli live

Restituisce una lista OpenAI con il modello virtuale di routing dinamico `llmproxy` un `group:<nome>` per ogni gruppo di account con lo stesso LLM e un `<modello>@<id account>` per ogni account configurato (vedi [Scegliere l'LLM](#scegliere-lllm-auto-gruppo-o-singolo-account)):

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

Scegli l'id in base al comportamento desiderato:

- `llmproxy`: routing dinamico. LLMProxy sceglie dall'ordine corrente dei provider, applica le regole di routing e usa il fallback quando serve. E` il modello predefinito consigliato per un client.
- `group:<nome>`: distribuisce la richiesta su tutti gli account del gruppo (stesso LLM, account diversi).
- `<modello>@<id account>`: fissa la richiesta a quel singolo account, ad esempio `deepseek-v4-flash@opencode-bacin`.

L'endpoint e` live: aggiungere o rimuovere un provider cambia subito il catalogo API. I client che mettono in cache i modelli devono aggiornare cache o elenco.

Per **Codex CLI ≥ 0.152**, `GET /v1/models` restituisce anche un catalogo decodificato con lo schema strict `ModelInfo` (`codex-rs/protocol/src/openai_models.rs`): ogni entry porta i campi obbligatori (`truncation_policy`, `model_messages.instructions_template`, `service_tiers` con `priority`/`flex`, `shell_type`, livelli di reasoning, …) cosi` Codex aggiorna l'elenco modelli senza errori di decode `missing field` ne` fallback di metadata lato client.

#### `POST /v1/chat/completions` — streaming e non-streaming

Richiesta standard OpenAI Chat Completions con `stream: true` oppure `stream: false`:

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

- **Streaming** (`stream: true`): risponde `Content-Type: text/event-stream` ed emette eventi SSE OpenAI `chat.completion.chunk` — il primo chunk porta `delta: {"role":"assistant"}`, i text delta portano `delta: {"content": ...}`, il chunk finale porta `finish_reason` (`stop`, `length` o `tool_calls`) e, con `stream_options.include_usage` a `true`, un ulteriore chunk `choices: []` con `usage` subito prima di `data: [DONE]`.
- **Modelli reasoning**: i thinking delta vengono inoltrati come `delta: {"reasoning_content": ...}` (estensione usata da client DeepSeek-R1/Kimi-style; i client OpenAI puri raggiungono comunque `content` dopo).
- **Tool calls**: `tools`/`tool_choice` OpenAI vengono tradotti verso il protocollo upstream; i tool call in streaming arrivano come `delta: {"tool_calls":[{"index":0,"type":"function","id":...,"function":{"name":...,"arguments":...}}]}` con `finish_reason: "tool_calls"`.
- **Errori**: i fallimenti restituiscono l'error envelope OpenAI — `{"error": {"message": ..., "type": ..., "code": ...}}` (es. `401` → `type: "authentication_error"`, `code: "invalid_api_key"`) — mai l'envelope Anthropic-style `{"type":"error",...}`.

Le risposte non-streaming sono oggetti OpenAI `chat.completion` standard (il campo `model` riporta il modello upstream effettivamente usato).

#### `POST /v1/responses` — OpenAI Responses API (Codex CLI ≥ 0.152)

Endpoint in forma OpenAI Responses per client che parlano il protocollo Responses (Codex CLI ≥ 0.152, OpenAI Agents SDK). La richiesta usa gli item Responses (array `input` con item `input_text` / `function_call` / `function_call_output`, `instructions`, `max_output_tokens`, `tools`, `tool_choice`, `stream`):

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

- **Non-streaming**: restituisce un oggetto Responses — `object: "response"`, `status: "completed"`, `output[]` con item `message` (`content[].type: "output_text"`) o `function_call`, `usage` con `input_tokens` / `output_tokens` / `total_tokens`.
- **Streaming** (`stream: true`): risponde `Content-Type: text/event-stream` ed emette eventi SSE Responses — `response.created`, `response.output_item.added`, `response.output_text.delta`, `response.function_call_arguments.delta`, `response.completed` — terminati da `data: [DONE]`.
- **Mapping**: `instructions` → system prompt, `max_output_tokens` → `max_tokens` upstream, gli input item `function_call_output` → messaggi `tool`, `tools`/`tool_choice` → protocollo tool upstream.
- **Errori**: stesso error envelope OpenAI di `/v1/chat/completions` — `{"error": {"message": ..., "type": ..., "code": ...}}`.

Per usarlo dalla Codex CLI, configura un provider custom che punta al proxy. In questo repository il profilo dedicato e` gia` pronto — basta lanciare `codex -p llmproxy` (nessun export di `LLMPROXY_API_KEY` necessario: l'auth e` un header statico `Authorization: Bearer proxy-local` in `.codex/llmproxy.config.toml`):

```toml
model_provider = "llmproxy"
model = "llmproxy"   # oppure un qualsiasi id da GET /v1/models

[model_providers.llmproxy]
name = "LLMProxy (local)"
base_url = "http://127.0.0.1:7045/v1"
wire_api = "responses"   # richiesto da Codex >= 0.152
# L'auth statico corrisponde alla chiave di default del gate in ingresso del
# proxy (proxy-local); evita il fallimento "Missing environment variable:
# LLMPROXY_API_KEY" quando la variabile non e` esportata. Per una chiave di
# gate diversa, commenta l'header e imposta env_key = "LLMPROXY_API_KEY"
# esportando la variabile nella shell.
http_headers = { Authorization = "Bearer proxy-local" }
# env_key = "LLMPROXY_API_KEY"
```

`wire_api = "responses"` e` obbligatorio per Codex ≥ 0.152 (il client parla il protocollo Responses).

#### Esempio — registrare llmProxy come provider custom OpenAI

In qualsiasi client che supporta endpoint OpenAI custom (schema provider opencode-style), configura:

```json
{
  "provider": {
    "llmproxy": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "LLMProxy (locale)",
      "options": {
        "baseURL": "http://127.0.0.1:5045/v1",
        "apiKey": "<LLMPROXY_API_KEY>"
      },
      "models": { "gpt-4o-mini": { "name": "openai:gpt-4o-mini" } }
    }
  }
}
```

Gli `id` dei `models` arrivano da `GET /v1/models`. Usa `llmproxy` per il routing dinamico, `group:<nome>` per un gruppo di account, oppure `<modello>@<id account>` per fissarne uno. Setup equivalente in LangChain: `ChatOpenAI(base_url="http://127.0.0.1:5045/v1", api_key="<LLMPROXY_API_KEY>", model="llmproxy")`.

#### VS Code Copilot Chat

Esegui una volta questo comando per aggiungere nella Chat di VS Code il provider custom chiamato `llmProxy`:

```bash
llmproxy vscode-chat:setup
```

Il comando scrive modelli espliciti perche` Copilot Chat non scopre in modo affidabile il catalogo live di un endpoint custom. Nel picker vedrai `llmProxy · Auto` (il modello `llmproxy` con routing dinamico) e i singoli modelli dei provider selezionabili.

Il file generato `chatLanguageModels.json` non contiene la chiave del proxy: usa il riferimento sicuro `${input:chat.lm.secret.llmproxy}`. Apri **Chat: Manage Language Models**, configura `llmProxy` e inserisci lo stesso valore impostato come `LLMPROXY_API_KEY` del proxy; VS Code lo conserva nel proprio secret storage e lo invia come `Authorization: Bearer <key>`. Per VS Code Chat non serve alcun `.claude/settings.json`.

Per un servizio persistente/production, conserva la chiave inbound autorevole nella configurazione service-scope di llmProxy, non in un file di progetto: `llmproxy config:set LLMPROXY_API_KEY '<key>' --scope service`, poi riavvia il servizio. Inserisci la stessa chiave una volta nella configurazione VS Code di `llmProxy`. Sono volutamente due secret store distinti: VS Code non può esporre il proprio secret storage al proxy.

#### Altri picker statici di modelli

Lo stesso catalogo viene generato per tre client molto usati che hanno provider OpenAI-compatible documentati e configurati tramite file:

```bash
llmproxy opencode:setup  # ~/.config/opencode/opencode.json oppure .jsonc
llmproxy continue:setup  # ~/.continue/config.yaml
llmproxy zed:setup       # ~/.config/zed/settings.json
```

Ogni comando preserva le impostazioni non correlate e scrive `llmProxy · Auto` piu` gli elementi `provider:model` configurati. OpenCode e Continue includono nella configurazione del provider la chiave locale `proxy-local`. Zed volutamente non mette chiavi API in `settings.json`: inserisci `proxy-local` nella UI/keychain del provider Zed oppure avvia Zed con `LLMPROXY_API_KEY=proxy-local`.

Dopo che uno di questi client (o VS Code Chat) e` configurato, `llmproxy provider:remove <id>` (oppure `llmp p:rm <id>`) riscrive automaticamente il catalogo statico: il provider/modello rimosso sparisce dal relativo picker. Se il menu modelli era gia` aperto, ricarica la finestra del client per aggiornare la lista mostrata.

#### Limiti

- `POST /v1/llm/chat/completions` (variante con attribuzione hierarchy) richiede platform mode con db-layer/event-bus raggiungibili; in standalone mode non e` disponibile.
- I tool call sono supportati a livello base (mapping definizioni + delta in streaming); le feature lato provider oltre il protocollo base dipendono dal provider upstream.

### Mappa CLI -> REST (runtime)

| CLI | REST |
| --- | --- |
| `llmproxy version` | `GET /api/version` |
| `llmproxy help [cmd]` | `GET /api/help[?command=cmd]` |
| `llmproxy setup` | `GET /api/setup` |
| `llmproxy release-notes [--version <v>]` | `GET /api/release-notes` |
| `llmproxy logout` | `POST /api/auth/logout` |
| _(solo REST)_ | `POST /api/auth/login` — avvia il device flow Copilot, come `llmproxy provider:add copilot` |
| `llmproxy status` | `GET /api/service/status` |
| `llmproxy service:start` | `POST /api/service/start` |
| `llmproxy service:stop` | `POST /api/service/stop` |
| `llmproxy service:restart` | `POST /api/service/restart` |
| `llmproxy service:runtime <docker\|native\|launchd>` | `POST /api/service/runtime` |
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
| _(solo REST)_ | `GET /api/providers/load` — stato live del bilanciatore (richieste in corso, cooldown, contatori) |
| `llmproxy provider:groups` | `GET /api/providers/groups` |
| `llmproxy provider:usage` | `GET /api/providers/usage` |
| _(solo REST)_ | `GET /api/providers/usage/report` — JSON dettagliato per account/modello e finestre UTC |
| `llmproxy provider:add <id> [--name <n>] [--vision <t|f>]` | `POST /api/providers/{id}/login` |
| `llmproxy provider:add <id> --api-key <key> --vision <t|f>` | `POST /api/providers/{id}/api-key` |
| `llmproxy provider:key <id> --api-key <key> [--vision <t|f>]` | `POST /api/providers/{id}/api-key` |
| `llmproxy provider:order <id> <position>` | `POST /api/providers/order` |
| `llmproxy provider:reorder` | `POST /api/providers/reorder` |
| `llmproxy provider:rename <id> <name>` | `POST /api/providers/{id}/rename` |
| `llmproxy provider:update <id> [--vision <t|f>] [--free-model <t|f>] [--name <n>] [--group <nome|none>]` | `PATCH /api/providers/{id}` |
| `llmproxy provider:remove <id>` | `DELETE /api/providers/{id}` |
| `llmproxy stats` | `GET /api/stats` |
| `llmproxy config:list [--scope <project\|global\|service>]` | `GET /api/config` |
| `llmproxy config:get <key> [--scope <project\|global\|service>]` | `GET /api/config/{key}` |
| `llmproxy config:set <key> <value> [--scope <project\|global\|service>]` | `POST /api/config/{key}` |
| `llmproxy config:unset <key> [--scope <project\|global\|service>]` | `DELETE /api/config/{key}` |
| `llmproxy update` | `POST /api/update` |
| `llmproxy uninstall` | `POST /api/uninstall` |

## Comandi CLI

### `llmproxy setup`

Prepara directory runtime e mostra il service manager selezionato.

### `llmproxy logout`

Rimuove i token Copilot locali.

### `llmproxy run`

Avvia il proxy locale/dev in foreground su `127.0.0.1:5045`.

### `llmproxy stop`

Ferma solo l'istanza locale/dev su `127.0.0.1:5045`. Non ferma il servizio persistente.

### `llmproxy status`

Mostra:

- service manager rilevato
- stato del servizio
- presenza del token Copilot
- provider attivo
- ordine di fallback configurato

### `llmproxy models:list`

Mostra l'elenco numerato dei modelli disponibili che puoi usare con `llmproxy claude:setup --model <indice>`.

Se sei autenticato, il comando interroga il catalogo live `https://api.githubcopilot.com/models` e salva il risultato in cache locale.
Se il catalogo live non e` raggiungibile, usa la cache locale o il fallback statico incluso nel progetto.

### `llmproxy test`

Esegue un test rapido di inferenza contro il proxy locale inviando questo prompt fisso:

```text
Ciao! rispondimi solo: ciao creatore
```

Se il proxy risponde correttamente, il comando stampa a terminale solo il testo restituito dall'assistant.
E` utile per verificare rapidamente che il servizio locale sia attivo e che il percorso `/v1/messages` stia funzionando.

Usa `llmproxy test --all-providers` se vuoi verificare tutti i provider configurati invece del solo provider attivo.
Il comando rimuove le righe di metadati llmProxy dal testo stampato, cosi` nel terminale vedi solo la risposta leggibile.

### `llmproxy stats`

Mostra statistiche aggregate di utilizzo token raggruppate per provider e modello.

In base alla modalita` runtime, il comando legge le statistiche da:

- sink db-layer configurato, quando disponibile
- fallback locale JSONL, quando db-layer non e` disponibile
- file metering locale standalone, quando il proxy non gira in platform mode

Usalo quando vuoi una vista rapida operativa di:

- richieste totali, riuscite e fallite
- token input/output/totali
- token di lettura/scrittura della cache prompt dichiarati dal provider e quota di input letta dalla cache
- utilizzo per provider
- utilizzo per modello

Con un sink JSONL locale, il comando legge e aggrega tutto il file in streaming, senza applicare il limite di 1.000 record usato dalle query paginated. Mostra anche quante richieste richiedono la contabilizzazione dei costi; non calcola importi monetari perché i record metering non salvano prezzi provider o importi fatturati.

### `llmproxy provider:usage`

Mostra per ogni account configurato i token osservati da llmProxy per modello e per giorno UTC, settimana ISO UTC e mese di calendario UTC, includendo i token di cache e la data di reset dei periodi locali. Dove il provider offre una API di quota collegata, mostra anche quel dato: OpenCode Go restituisce percentuale consumata e reset per finestra rolling di 5 ore, settimana e ciclo mensile; OpenRouter restituisce consumi monetari e limiti della chiave; DeepSeek restituisce il saldo account. Per gli altri provider la soglia upstream è indicata come non disponibile via API.

La quota Go è una allowance condivisa tra i modelli, non un tetto in token. Il report mostra quindi la percentuale upstream esatta e separa i token locali per modello; l’endpoint non espone token assoluti. I consumi locali includono solo richieste passate da llmProxy. `GET /api/providers/usage/report` restituisce lo stesso report in JSON.

### `llmproxy stats:reset`

Azzera tutte le statistiche di utilizzo (tronca i record metering).

```bash
llmproxy stats:reset
```

- Il comando **non accetta flag**: qualsiasi flag (incluso il legacy `--hard`) viene rifiutato con exit code `1` e il messaggio `Flag non supportato per stats:reset: --<flag>`, e il file metering viene lasciato intatto.
- Senza flag, tronca i record metering e stampa `Statistiche azzerate: metering.` (exit `0`); se non esiste alcun file di statistiche segnala `Nessun file di statistiche trovato` (exit `0`).

### `llmproxy provider:add <id> [--name <name>] [--api-key <key>] [--model <model>] [--vision <true|false>] [--plan <plan>]` oppure endpoint custom

Aggiunge un provider identificato da `<id>`. Il comportamento dipende dal tipo di provider:

- **Provider Copilot OAuth** (id sconosciuti o `copilot`): avvia il device flow di GitHub Copilot.
- **Provider con API-key** (es. `openrouter`, `qwen`, `groq`, `anthropic`, `openai`, `deepseek`, `mistral`, `xai`, `perplexity`, `together`, `fireworks`, `kimi`, `meta`, `zai`, `opencode`, `opencode-go`): salva direttamente la `--api-key` fornita, senza flusso browser. Richiede `--vision <true|false>` per indicare se il modello supporta l'input di immagini.

Per i provider di immagini/video (`kie`) usa `--img` e/o `--vid` al posto di `--model` / `--vision`: vedi [Generazione di immagini e video](#generazione-di-immagini-e-video-kieai).

Per qualunque servizio compatibile con OpenAI Chat Completions o Anthropic Messages, usa `--endpoint` e `--protocol` al posto dell'id provider. L'endpoint è l'URL base API: llmProxy aggiunge `/chat/completions` per OpenAI e `/v1/messages` (oppure `/messages` se l'endpoint termina già con `/v1`) per Anthropic. Puoi indicare anche l'URL completo dell'operazione. Prima di salvare chiave ed endpoint, il comando verifica il modello con una richiesta minima.

```bash
llmproxy provider:add --endpoint https://api.orcarouter.ai/v1 --protocol openai --name OrcaRouter --api-key "$ORCAROUTER_API_KEY" --model deepseek/deepseek-v4.1-flash-free --vision false --free-model true
llmproxy provider:add --endpoint https://api.example.ai --protocol anthropic --name "Custom Anthropic API" --api-key "$CUSTOM_ANTHROPIC_API_KEY" --model claude-sonnet-4-5 --vision true
```

`--protocol` accetta `openai` / `openai-compatible` oppure `anthropic` / `anthropic-compatible`. `--name` identifica l'istanza nell'elenco fallback. Gli endpoint custom usano autenticazione API key standard; non attivano OAuth, billing o discovery specifici del provider.

Il flag `--vision` è **obbligatorio** per i provider API-key. Quando una richiesta contiene immagini, i provider con `vision: false` vengono automaticamente saltati durante il fallback.

Provider noti con API-key:

| id | Servizio |
|---|---|
| `openrouter` | OpenRouter |
| `qwen` | Qwen |
| `openai` | OpenAI |
| `anthropic` | Anthropic |
| `meta` | Meta AI (Responses API `api.meta.ai/v1/responses`, modello default `muse-spark-1.2`) |
| `groq` | Groq |
| `deepseek` | DeepSeek |
| `mistral` | Mistral AI |
| `xai` | xAI / Grok |
| `perplexity` | Perplexity AI |
| `together` | Together AI |
| `fireworks` | Fireworks AI |
| `kimi` | Kimi (Moonshot) |
| `zai` / `z.ai` | Z.ai |
| `opencode` | OpenCode Zen (consumo) |
| `opencode-go` | OpenCode Go |
| `custom-openai` | Qualunque endpoint compatibile con OpenAI Chat Completions (configurato con `--endpoint`) |
| `custom-anthropic` | Qualunque endpoint compatibile con Anthropic Messages (configurato con `--endpoint`) |

Nota `qwen`: `llmproxy` usa automaticamente l'endpoint OpenAI-compatible del Token Plan per le chiavi `sk-sp-...` e continua a usare `dashscope-intl` per le normali chiavi pay-as-you-go. Se vuoi forzare esplicitamente la scelta in configurazione, usa `--plan subscription` oppure `--plan payg`.

Esempio:

```bash
llmproxy provider:add openrouter --api-key sk-or-... --model claude-sonnet-4 --vision true
llmproxy provider:add groq --api-key gsk_... --model llama-3.3-70b-versatile --vision false
llmproxy provider:add qwen --api-key sk-sp-... --model qwen3.7-plus --vision true --plan subscription
llmproxy provider:add qwen --api-key sk-qwen-... --model qwen3.7-max --vision false --plan payg
llmproxy provider:add deepseek --api-key sk-... --model deepseek-v4-pro --vision false
llmproxy provider:add kimi --api-key sk-... --model kimi-k2.6 --vision true
llmproxy provider:add meta --api-key "$MODEL_API_KEY" --model muse-spark-1.2 --vision true
llmproxy provider:add opencode-go --api-key "$OPENCODE_GO_API_KEY" --model minimax-m3 --vision false
```

OpenCode Go usa il protocollo Anthropic Messages sull'endpoint Go di OpenCode. llmProxy inoltra l'header `x-opencode-session` ricevuto dal client oppure ne genera uno per la richiesta, come richiesto dal servizio per il routing e il prompt caching.

> **Nota (OpenAI `max_tokens`)**: i modelli OpenAI correnti (es. `gpt-5.6-luna`) rifiutano `max_tokens`. llmProxy invia automaticamente `max_completion_tokens` per ogni richiesta e probe del provider `openai`.

### `llmproxy provider:available`

Mostra i provider supportati dalla CLI prima della configurazione.

Usalo per confermare:

- l'id canonico da passare a `provider:add`
- il display name mostrato da llmProxy
- quali provider usano OAuth e quali API-key

### `llmproxy provider:key <id> --api-key <key> [--model <model>] [--vision <true|false>] [--plan <plan>]`

Imposta o sostituisce la credenziale API-key per un provider con API-key già registrato, senza rieseguire il device flow OAuth. Il flag `--vision` è opzionale; se omesso, viene mantenuta l'impostazione vision esistente.

```bash
llmproxy provider:key openrouter --api-key sk-or-nuova-chiave --vision true
llmproxy provider:key qwen --api-key sk-sp-... --vision true --plan subscription
```

### `llmproxy provider:list`

Mostra l'ordine attuale di fallback dei provider configurati. Per ogni provider vengono mostrati su righe separate:

- `model=<modello>` — il modello configurato
- `credit=<credito>` — il credito residuo (se disponibile), altrimenti `n/a`
- `coding=<punteggio>` — il punteggio `coding_index` da CloudPrice benchmarks
- `vision=<true|false>` — capacità di visione su riga dedicata
- `price=<prezzo>` — il prezzo corrente normalizzato
- `best=<provider> (<prezzo>)` — l'alternativa più economica trovata
- `proxy=<url>` — se il provider usa un proxy
- `bench=<ms|errore>` — latenza del probe di velocità (es. `672 ms`) oppure codice errore se fallisce (es. `errore 429`)

Il comando mostra anche `reorder=price>speed>power (ultimo: 2m fa)` se il reordering automatico e` attivo.

### `llmproxy provider:test`

Testa la capacità di visione di tutti i provider configurati inviando un'immagine di test e analizzando le risposte.

Usalo per verificare:

- che il flag `--vision` sia impostato correttamente per ogni provider
- che i modelli con visione elaborino effettivamente le immagini
- che i modelli senza visione saltino correttamente l'elaborazione delle immagini

Esempio di output:

```
Test visione provider...

🔍 Qwen (qwen3.7-plus) - atteso: visione ✅
  ✅ PASS - Visione confermata
     Risposta: L'immagine è molto semplice e astratta, composta da...
🔍 DeepSeek (deepseek-v4-pro) - atteso: testo ❌
  ✅ PASS - Visione correttamente disabilitata
     Risposta: [risposta vuota]

Risultati: 2 pass, 0 fail, 0 skip
```

### `llmproxy provider:status`

Mostra il provider attivo e la lista ordinata dei provider con indicazione del fallback corrente.

### `llmproxy provider:order <id> <position>`

Sposta un provider nella posizione richiesta dell'ordine di fallback.

### `llmproxy provider:rename <id> <name>`

Aggiorna il nome descrittivo di un provider senza cambiarne l'identificatore.

### `llmproxy provider:remove <id>`

Rimuove il provider indicato dal registry locale.

- Rimuovere un provider inesistente fallisce con exit code `1` e `Provider non trovato: <id>`.
- L'alias REST `DELETE /api/providers/{id}` risponde `404` (payload CLI-style con `success: false`) per un provider sconosciuto — in linea con `DELETE /v1/llm/providers/{id}` — e `200` in caso di successo.
- Se `llmProxy` e` gia` configurato in VS Code Chat, OpenCode, Continue o Zed, il comando aggiorna anche il catalogo esplicito del picker: il provider/modello rimosso non viene piu` mostrato.

### `llmproxy provider:reorder`

Forza un ciclo immediato di reordering automatico (price/power/speed, secondo `LLMPROXY_REORDERING`) senza attendere il timer. Stampa i criteri usati, l'ordine risultante e i punteggi grezzi per ogni provider. Non fa nulla (e lo segnala) se `LLMPROXY_REORDERING` non e` impostata.

### `llmproxy logs`

Mostra il tail statico dei log stdout/stderr del servizio e dell'ultimo audit log JSONL disponibile.

### `llmproxy logs --follow`

Segue i log in tempo reale usando i file del servizio nativo.

### `llmproxy service:start`

Installa e avvia il servizio persistente nativo.
Se il profilo installato usa Docker, valida anche il container runtime e supporta sia `docker compose` sia il legacy `docker-compose`.

Su macOS il servizio riparte dopo reboot quando la sessione utente viene caricata.
Non e` un demone di sistema globale: parte nel contesto dell'utente.

### `llmproxy service:stop`

Ferma il servizio persistente nativo.

### `llmproxy help`

Mostra una guida descrittiva dei comandi disponibili, con:

- a cosa serve ogni comando
- quando usarlo
- il flusso consigliato per prima configurazione, servizio persistente, fallback provider e aggiornamenti
- una sezione troubleshooting con i problemi piu` comuni

Supporta anche `llmproxy help <comando>` per vedere una scheda piu` dettagliata del singolo comando.
La scheda del singolo comando include sintassi, descrizione, quando usarlo ed un esempio pratico.

### `llmproxy service:restart`

Riavvia il servizio persistente e, se il profilo installato usa Docker, verifica anche il runtime container. Se il container gestito `llmproxy` manca o e` fermo, il comando esegue anche `docker compose up -d` oppure il legacy `docker-compose up -d` (piu` `--build` quando richiesto dal wrapper) prima dell'health check finale.

### `llmproxy claude:setup`

Crea o aggiorna `.claude/settings.json` nella cartella corrente con le variabili `env` necessarie per usare `llmProxy` come backend di Claude Code.

Supporta `--model <indice>` per mostrare in output il modello selezionato dalla lista, mantenendo `.claude/settings.json` minimale (`model: llmProxy` piu` base URL del proxy).

### Riordino automatico provider

`LLMPROXY_REORDERING` e` una variabile a livello di servizio (letta dall'ambiente del proxy in esecuzione, non da `.claude/settings.json` per-progetto).

Come funziona:

1. ogni `LLMPROXY_REORDERING_MINUTES` minuti (default 5), riordina tutti i provider registrati usando dati reali
2. i criteri sono una lista ordinata separata da `-`, ammesso un sottoinsieme di: `price`, `power`, `speed`
3. `price`: costo reale da CloudPrice (i provider `free_model=true` valgono costo 0)
4. `power`: `coding_index` reale da CloudPrice benchmarks
5. `speed`: latenza reale misurata con un probe di inferenza
6. l'ordine calcolato viene salvato stabilmente: e` quello che vede `provider:list`, quello usato dal fallback di `/v1/messages`, e resta valido fino al ciclo successivo

Esempio `.env` del servizio:

```
LLMPROXY_REORDERING=price-speed-power
LLMPROXY_REORDERING_MINUTES=5
```

Se `LLMPROXY_REORDERING` non e` impostata, il reordering automatico e` disattivato e resta l'ordine impostato manualmente con `llmproxy provider:order`. Usa `llmproxy provider:reorder` per forzare subito un ciclo.

Esempio notifiche progetto:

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
- **Complesso con visione + tool** → nessun modello adatto (nessuno dei modelli registrati supporta visione)

Per gestire richieste con visione, aggiungi un provider con un modello che supporti visione:

```bash
llmproxy provider:add openrouter --model claude-sonnet-4 --api-key sk-or-xxx
```

### `llmproxy model:set <model>`

Aggiorna rapidamente `model` e `env.ANTHROPIC_DEFAULT_MODEL` nel progetto corrente senza rifare `claude:setup`.

Usalo quando vuoi passare a un valore raw provider-aware come `deepseek:deepseek-v4-flash` oppure impostare una chain esplicita come `copilot:gpt-5.4,deepseek:deepseek-v4-flash`.

### `llmproxy update`

Aggiorna l'installazione globale di `llmproxy` clonando l'ultima versione della repository GitHub `alessiobacin/llmProxy` e reinstallandola globalmente.
Dopo l'update rilancia il binario aggiornato con `llmproxy version` per verificare che la nuova installazione sia attiva.
Prima di confermare il successo esegue ora uno smoke test sul CLI appena installato (`version`, `config:list`, `status`).
Se questa verifica fallisce, `llmproxy update` ripristina automaticamente il package globale precedente e riavvia il servizio gestito dalla versione ripristinata.
Durante l'update viene mantenuta una sola installazione globale attiva e vengono rimossi eventuali wrapper globali duplicati di `pnpm`.
La reinstallazione è forzata anche quando la stringa di versione del package non cambia, così anche build di manutenzione con la stessa versione sostituiscono davvero i file installati.
Come parte dell'update, llmProxy normalizza anche i file di configurazione gestiti (progetto, globale e servizio) allo schema corrente e inietta i default correnti per le variabili mancanti.
Prima di reinstallare, l'update ora killa preventivamente tutto cio` che ascolta sulla porta `7045`, prova a disinstallare copie npm/pnpm precedenti, rimuove wrapper globali obsoleti e ripulisce le directory legacy scoperte nei path globali piu` comuni. Questo rende piu` robusti gli upgrade da `0.2.77` e precedenti anche su macchine che hanno accumulato installazioni storiche.

Su sistemi Linux dove npm globale è sotto `/usr/local` (di proprietà di root), il comando rileva automaticamente l'errore di permessi e ritenta con `sudo`. Non è necessario lanciare manualmente `sudo llmproxy update`.

### `llmproxy install:persistent-it`

Percorso esplicito in italiano per l'installazione persistente.

Se stai lavorando dal checkout locale e non hai ancora `llmproxy` disponibile nel `PATH`, esegui:

```bash
pnpm run install:persistent-it
```

Se la CLI e` gia` installata globalmente, puoi usare:

```bash
llmproxy install:persistent-it
```

Il comando installa globalmente la CLI corrente e attiva il servizio persistente nativo per l'OS.
Prima di modificare qualcosa, valida prerequisiti come `npm`, service manager, Docker e Docker Compose e, se manca qualcosa, stampa i comandi consigliati in base all'OS.
Quando usi questo comando, l'output del comando, le spiegazioni della help dedicata e i messaggi di errore di questo percorso vengono mostrati in italiano.

### `llmproxy install:persistent-en`

Percorso esplicito in inglese per l'installazione persistente.

Se stai lavorando dal checkout locale e non hai ancora `llmproxy` disponibile nel `PATH`, esegui:

```bash
pnpm run install:persistent-en
```

Oppure:

```bash
node bin/llmproxy.js install:persistent-en
```

Se la CLI e` gia` installata globalmente, puoi usare:

```bash
llmproxy install:persistent-en
```

Il comando installa globalmente la CLI corrente e attiva il servizio persistente nativo per l'OS.
Prima di modificare qualcosa, valida prerequisiti come `npm`, service manager, Docker e Docker Compose e, se manca qualcosa, stampa i comandi consigliati in base all'OS.
Quando usi questo comando, l'output del comando, le spiegazioni della help dedicata e i messaggi di errore di questo percorso vengono mostrati in inglese.

### `llmproxy install`

Alias inglese breve di `llmproxy install:persistent-en`.

Scelta rapida:

- se vuoi il percorso in italiano, usa `llmproxy install:persistent-it`
- se vuoi il percorso in inglese esplicito, usa `llmproxy install:persistent-en`
- se vuoi il percorso in inglese breve, usa `llmproxy install`

Se stai lavorando dal checkout locale e non hai ancora `llmproxy` disponibile nel `PATH`, esegui:

```bash
node bin/llmproxy.js install
```

Se la CLI e` gia` installata globalmente, puoi usare:

```bash
llmproxy install
```

Il comando installa globalmente la CLI corrente e attiva il servizio persistente nativo per l'OS.
Quando usi questo alias, l'output del comando, le spiegazioni della help dedicata e i messaggi di errore di questo percorso vengono mostrati in inglese.

### `llmproxy version`

Stampa la versione corrente della CLI installata.

Puoi usare anche gli alias `llmproxy --version` e `llmproxy -v`.

### Alias utili

- `llmproxy --help` e `llmproxy -h` equivalgono a `llmproxy help`
- `llmproxy install` equivale a `llmproxy install:persistent-en`
- `llmproxy --version` e `llmproxy -v` equivalgono a `llmproxy version`

### `llmproxy uninstall`

Rimuove `llmproxy` dalle installazioni globali supportate e pulisce eventuali wrapper residui.
Usalo quando vuoi disinstallare completamente la CLI dal sistema.

## Percorsi Runtime

Puoi forzare il data root con `LLMPROXY_HOME`.

Default per macOS:

```text
~/Library/Application Support/llmProxy
```

Default per Linux:

```text
~/.local/share/llmProxy
```

All'interno del data root vengono creati:

- `copilot-token.json`
- `copilot-models.json`
- `copilot-endpoints.json`
- `provider-registry.json`
- `logs/service.out.log`
- `logs/service.err.log`
- `logs/requests-YYYY-MM-DD.jsonl`

`copilot-token.json` conserva sia il provider predefinito sia eventuali provider Copilot aggiuntivi con il loro ordine di fallback.
`copilot-models.json` conserva l'ultimo catalogo modelli recuperato dal live endpoint di GitHub Copilot.
`provider-registry.json` conserva i provider configurati con le loro credenziali e l'ordine di fallback.

## Variabili Ambiente

### Due modi di configurare

| Metodo | Cosa configuri | Effetto | File |
|--------|---------------|--------|------|
| **CLI** `llmproxy config:set` | variabili **project-scope** | **immediato** (senza restart) | `.claude/settings.json` → `env` |
| **.env** | variabili **service-scope** | dopo **restart** del servizio | `.env` |

Tutte le variabili, indipendentemente dallo scope, possono essere sovrascritte tramite il campo `env` di `.claude/settings.json` (impostabile anche con Claude Code `/statusline` o manualmente). Questo è il metodo raccomandato per configurare Claude Code.

### Project-Scope (CLI — effetto immediato)

[.env.example](/Users/alessiobacin/Development/llmProxy/.env.example) e` il catalogo canonico di tutte le variabili supportate. Parti da li` se vuoi una lista completa quando cloni la repo da zero.

Regole importanti per i valori progetto:

- se una variabile project-scope non e` presente in `.claude/settings.json`, llmProxy prova prima a ereditarla da `~/.claude/settings.json`
- se manca sia nel progetto sia nel file globale Claude, viene usato il default effettivo di llmProxy

Queste variabili sono gestite con `llmproxy config:*` e l'effetto è immediato, senza restart del proxy. Vengono lette da `.claude/settings.json` a ogni richiesta.

```bash
llmproxy config:list                                      # mostra i valori effettivi project + global + service
llmproxy config:list --scope global                       # mostra solo i default gestiti in ~/.claude/settings.json
llmproxy config:get ANTHROPIC_BASE_URL                    # legge una variabile dal suo scope effettivo
llmproxy config:set LLMPROXY_REORDERING price-speed-power --scope service
llmproxy config:unset ANTHROPIC_DEFAULT_MODEL --scope project
```

| Variable | Default | Valori Disponibili | Descrizione |
| --- | --- | --- | --- |
| `ANTHROPIC_BASE_URL` | auto | URL (es. `http://127.0.0.1:7045`) | URL base dell'endpoint Anthropic-compatibile (il proxy stesso) |
| `ANTHROPIC_DEFAULT_MODEL` | unset | qualsiasi model ID o catena di fallback | modello predefinito per le richieste Anthropic; supporta catene come `copilot:claude-sonnet-4-6,openai:gpt-5` |
| `ANTHROPIC_AUTH_TOKEN` | auto-managed | stringa | placeholder locale gestito automaticamente in `~/.claude/settings.json`; non serve nel file progetto |
| `API_TIMEOUT_MS` | auto | millisecondi | timeout per le richieste API |
| `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` | unset | `0`, `1` | se `1`, disabilita le beta sperimentali di Claude Code |
| `LLMPROXY_SENDGRID_API_KEY` | unset | stringa | API key SendGrid per notifiche email a livello progetto |
| `LLMPROXY_SENDGRID_FROM_EMAIL` | unset | email | mittente delle notifiche email del progetto |
| `LLMPROXY_SENDGRID_TO_EMAIL` | unset | email | destinatario delle notifiche email del progetto |
| `LLMPROXY_SENDGRID_TO_MESSAGE_TYPE` | `service_unreachable,service_recovered,provider_error,provider_credit_exhausted,service_update` | lista separata da virgole, `all`, `*` | categorie di notifiche abilitate nel progetto |

### Service-Scope (.env — richiede restart)

Per una lista completa e pronta da copiare delle variabili, vedi `[.env.example](/Users/alessiobacin/Development/llmProxy/.env.example)`.

Queste variabili sono lette solo all'avvio del server. Per applicare una modifica:

```bash
# 1. modifica .env o lancia
llmproxy service:restart
# 2. oppure kill + llmproxy run
```

Possono comunque essere sovrascritte anche nel campo `env` di `.claude/settings.json` (per i progetti Claude Code).

| Variable | Default | Valori Disponibili | Descrizione |
| --- | --- | --- | --- |
| `HOST` | `127.0.0.1` | qualsiasi IP/hostname valido | indirizzo di bind del server |
| `PORT` | auto (da profilo) | qualsiasi porta valida | porta del proxy; auto-derivata: `5045` dev, `6045` staging, `7045` production |
| `NODE_ENV` | auto (da profilo) | `development`, `staging`, `production` | ambiente Node.js standard |
| `LLMPROXY_ENV` | auto (da profilo) | `development`, `staging`, `production` | ambiente llmProxy |
| `LLMPROXY_RUNTIME_PROFILE` | auto | `development` (o `dev`), `staging`, `production` (o `prod`) | profilo runtime; determina i default di `NODE_ENV`, `LLMPROXY_ENV`, porte, db-layer URL ed event-bus URL |
| `LLMPROXY_MODE` | `standalone` | `standalone`, `platform` | `standalone` e` il default. `platform` e` consentito solo se db-layer ed event-bus rispondono ai rispettivi `/health` |
| `LLMPROXY_INFERENCE_INFO_INLINE` | unset | `0`, `1` | se `1`, aggiunge all'inizio dell'inferenza provider e modello usati; se assente in `.claude/settings.json`, il valore di progetto e` `0` |
| `DBLAYER_URL` | auto | URL completo | override esplicito opzionale del db-layer. Se assente, llmProxy deriva `5001` dev, `6001` staging, `7001` production |
| `EVENTBUS_URL` | auto | URL completo | override esplicito opzionale dell'event-bus. Se assente, llmProxy deriva `5048` dev, `6048` staging, `7048` production |
| `LLMPROXY_SECRET` | unset | stringa arbitraria | secret HMAC opzionale per la firma di token interni |
| `LLMPROXY_API_KEY` | unset | stringa arbitraria | gate API-key in ingresso: se impostata (o in produzione), le richieste devono presentare `Authorization: Bearer <key>` o `x-api-key: <key>`, tranne i path pubblici `/health`, `/auth/logout`, `/v1/llm/health`, `/v1/models`. In produzione una chiave mancante risponde `503 SERVICE_MISCONFIGURED` |
| `LLMPROXY_SERVICE_RUNTIME` | auto | `native`, `docker` | runtime del servizio persistente: `native` (LaunchAgent/systemd) o `docker` (Docker Compose) |
| `LLMPROXY_DOCKER_COMPOSE_FILE` | auto | percorso file | file Docker Compose per il runtime docker |
| `LLMPROXY_DOCKER_SERVICE` | auto | nome servizio | nome del servizio docker nel compose file |
| `LLMPROXY_DOCKER_POLL_MS` | auto | millisecondi | intervallo di polling per verifica stato container docker |
| `LLMPROXY_GLOBAL_SERVICE` | unset | `0`, `1` | se `1`, abilita il servizio globale sulle porte riservate 6045/7045 |
| `LLMPROXY_HOME` | auto (OS-specific) | percorso directory | directory dati runtime; default: `~/Library/Application Support/llmProxy` (macOS), `~/.local/share/llmProxy` (Linux) |
| `LLMPROXY_REORDERING` | unset (`off`) | lista `-`-separata di `price`, `power`, `speed` | riordina automaticamente i provider ogni N minuti in base a dati reali |
| `LLMPROXY_REORDERING_MINUTES` | `5` (solo se REORDERING e` impostata) | minuti | intervallo del ciclo di reordering |
| `LLMPROXY_PROVIDER_MAX_CONCURRENT` | `4` | intero ≥ 0 | richieste contemporanee preferite per provider prima di passare al successivo (`0` = nessun limite). Hot-reloadable. Vedi [Richieste parallele e bilanciamento](#richieste-parallele-e-bilanciamento-dei-provider) |
| `LLMPROXY_PROVIDER_QUEUE_MS` | `5000` | intero ≥ 0 (ms) | attesa massima in coda quando tutti i provider sono occupati o stanno per riprendersi da un cooldown (`0` = non attendere mai). Hot-reloadable |
| `LLMPROXY_LOG_RETENTION_DAYS` | `7` (dev/staging), `30` (production) | numero intero | giorni di retention dei log JSONL |
| `LLMPROXY_LOG_MAX_BYTES` | `5242880` | numero intero | dimensione massima in byte di un file JSONL prima della rotazione |
| `LLMPROXY_LOG_MAX_FILES` | `5` | numero intero | numero massimo di file JSONL archiviati per giorno |
### Port Mapping per Ambiente

Le porte dei servizi seguono la convenzione V11: `<prefix><module_number>`, dove prefix è `5` (dev), `6` (staging), `7` (production).

| Servizio | Modulo | Dev | Staging | Production |
|----------|--------|-----|---------|------------|
| `llm-proxy` | 45 | `5045` | `6045` | `7045` |
| `db-layer` | 46 | `5046` | `6046` | `7046` |
| `event-bus` | 48 | `5048` | `6048` | `7048` |

## Persistenza Dopo Reboot

### macOS

Il comando `llmproxy service:start` installa un `LaunchAgent` utente.
Questo significa:

- il servizio torna disponibile dopo reboot
- viene riavviato quando la sessione utente viene caricata
- non richiede PM2
- non parte prima del login dell'utente

Se usi `pnpm run install:persistent`, il comando installa prima la CLI globalmente e poi registra lo stesso `LaunchAgent`, quindi il riavvio continua a funzionare anche dopo reboot.

### Linux

Il comando `llmproxy service:start` installa un servizio `systemd --user`.

Nota pratica:

- in molti ambienti il servizio utente parte quando l'utente effettua login
- se serve persistenza anche senza login grafico o shell, puo` essere necessario configurare `linger`
- nei setup production/shared usa una sola istanza globale di `llmproxy`, appoggiata al runtime Docker e in ascolto su `127.0.0.1:7045`

Con il bootstrap one-shot:

```bash
pnpm run install:persistent
```

la CLI viene prima installata globalmente e poi il servizio `systemd --user` viene abilitato. Per garantire riavvio anche senza login utente, abilita anche:

```bash
sudo loginctl enable-linger $USER
```

## Logging

`llmProxy` mantiene due livelli di log:

### 1. Log servizio

Sono i file stdout/stderr del servizio nativo, usati da `llmproxy logs`.

### 2. Audit log JSONL

I log strutturati delle richieste vengono scritti in `logs/requests-YYYY-MM-DD.jsonl`.

Questi file vengono ruotati automaticamente per dimensione:

- soglia default `5 MB` per file
- fino a `5` archivi per giornata
- naming progressivo `requests-YYYY-MM-DD.jsonl.1`, `.2`, ...
- retention per giorni gestita da `LLMPROXY_LOG_RETENTION_DAYS`

`llmproxy logs` mostra sia i log del servizio sia l'ultimo audit log JSONL disponibile.

Ogni richiesta genera entry strutturate con:

- timestamp
- `requestId`
- `projectPath`
- sorgente del `projectPath`
- modello richiesto
- endpoint Copilot scelto
- esito
- durata

## Troubleshooting

### `llmproxy` non viene trovato dopo l'installazione globale

Verifica dove pnpm espone i binari globali:

```bash
pnpm bin -g
command -v llmproxy
```

Se stai lavorando da una checkout locale, il percorso piu` affidabile e`:

```bash
pnpm link --global
hash -r
command -v llmproxy
```

Se il comando risolve a un path dentro `.pnpm-global/bin`, la CLI e` pronta.

### `llmproxy provider:add copilot` fallisce

- verifica di essere collegato a Internet
- riesegui il comando e completa il device flow GitHub
- se il token e` scaduto, usa `llmproxy logout` e poi `llmproxy provider:add copilot`

### Il proxy risponde `authentication_error`

Il token locale manca o non e` piu` valido:

```bash
llmproxy provider:add copilot
```

### Il servizio non parte

1. controlla `llmproxy status`
2. leggi `llmproxy logs`
3. avvia in foreground con `llmproxy run` per isolare gli errori

### I log non mostrano il progetto corretto

Invia il path esplicito nel header:

```http
x-project-path: /percorso/assoluto/progetto
```

## Note di Sviluppo

Questo progetto e` standalone e non richiede dipendenze runtime esterne oltre a quelle installate dal package stesso.

Workflow consigliato:

```bash
pnpm install
pnpm test
pnpm dev
```

Test esistenti:

- detection del project context
- device flow token polling
- logger JSONL
- rendering del servizio launchd
- runtime HTTP `/health`, `/auth/status` e `/v1/messages`
