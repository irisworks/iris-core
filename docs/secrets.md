---
title: Secrets
description: The credential broker — encrypted store (default), injection proxy, and out-of-band secret submission.
---

# Secrets

By default (`IRIS_SECRETS_MODE=store`), credentials live in an encrypted local
store and are kept out of `/iris/.env` and the process environment. The legacy
`env` mode — reading credentials straight from `.env` as every release before
the broker did — remains available as an explicit opt-out. It exists because
`env` mode has a sharp edge: everything in `.env` is loaded into the runtime's
environment, agent shell commands inherit that environment, and a single `env`
or `cat /iris/.env` in a tool call can leak every credential into the
conversation.

`.env` is only read once, at process startup (`dotenv/config`, plus whatever
systemd exported at spawn). In `env` mode, editing the file after the fact —
whether by hand or via the agent's own shell/file tools — does not change the
running process's environment; `iris.service` must be restarted before a new or
updated value is resolvable. Note that `set-secret`/`PUT /secrets/:name` has no
writable backend in env mode and returns 503 rather than touching `.env` (see
the API table below), so anything that ends up in `.env` got there by a direct
file write, not through the secrets API. `store`/`proxy` mode doesn't have this
restart gap: the encrypted store file is re-read on every lookup, so secrets
added there apply immediately.

The mode is chosen at bootstrap (`bootstrap.sh --secrets-mode=store|proxy|env`;
`store` needs no flag) or by setting `IRIS_SECRETS_MODE` in `/iris/.env` and
following the migration section below. Installs predating the store default
keep whatever their `.env` records until they pass `--secrets-mode=store`
explicitly — bootstrap never silently migrates an existing env-mode install.

## What each mode protects against

| Mode | Protects against |
|---|---|
| `store` (default) | Accidental leakage: `env` dumps, `cat /iris/.env`, sub-agent `--env-file` inheritance, plaintext store backups. The agent shares a uid with the runtime, so it can still read the key file; `get-secret` still returns plaintext. |
| `proxy` | All of the above, **plus**: key/store files are owned by a dedicated `iris-broker` user the agent cannot read as, and secrets marked *proxy-only* can never be read in plaintext by anyone — only exercised through the injection gateway. |
| `env` (legacy opt-out) | Nothing new — status quo before the broker existed. |

Honest limits: in `store` mode encryption-at-rest mainly stops *accidental*
leaks, not a deliberately malicious agent on the same uid. `proxy` mode adds a
real uid boundary for key material and a hard no-read guarantee for proxy-only
secrets; secrets that CLI tools need in plaintext (`aws`, `az`, `gh`) remain
extractable by design, backstopped by output redaction (below).

## The three tiers (proxy mode)

**Tier 1 — injection gateway (proxy-only secrets).** The broker daemon maps
service names to upstreams and auth headers. A caller hits
`http://127.0.0.1:9099/proxy/<service>/<path>` with
`Authorization: Bearer $IRIS_SECRET_BROKER_TOKEN` and *no credential*; the
broker injects the stored secret into the configured header and forwards over
TLS (streaming, so SSE works). Plaintext reads of proxy-only secrets return
403 for **every** token — the value can be used, never seen. Bundled services:
`resend`, `github`, `anthropic`, `openai`, `slack`, `deepseek`, `mistral`, and
`azure-foundry` (the last requires `AZURE_FOUNDRY_ACCOUNT` in
`/iris/broker/broker.env`, since its upstream is a per-install account
subdomain rather than a fixed URL — bootstrap sets this automatically when
`IRIS_PROVIDER=azure-foundry`). `amazon-bedrock` isn't bundled — it
authenticates via AWS SigV4 request signing, which this header-injection
gateway can't express. Operators add more services in
`/iris/broker/services.json`:

```json
{
  "myapi": {
    "upstream": "https://api.example.com",
    "secret": "MYAPI-KEY",
    "headers": { "Authorization": "Bearer {value}" }
  }
}
```

**Tier 2 — brokered plaintext.** Secrets consumed by CLI tools resolve via the
`get-secret` skill → internal API → broker, subject to per-agent allow-lists
(`agents.json`). Encrypted at rest, never in `.env` or the process
environment.

**Tier 3 — output redaction.** The runtime remembers every plaintext value its
provider resolved and masks those exact strings in command output before it
reaches the model or transcripts. Best-effort: transformed values (base64,
split lines) pass through.

## Storage

Secrets live in a single JSON file encrypted per-entry with AES-256-GCM
(Node's built-in crypto — no extra dependencies). Metadata (name, timestamps,
source, flags) stays readable without decryption; values never are.

| Mode | Key file | Store file | Owner |
|---|---|---|---|
| `store` | `/iris/secret.key` | `/iris/secrets.json.enc` | runtime user |
| `proxy` | `/iris/broker/secret.key` | `/iris/broker/secrets.json.enc` | `iris-broker` |

Both files are 0600; paths are overridable via `IRIS_SECRET_KEY_FILE` /
`IRIS_SECRET_STORE_FILE`.

## Getting secrets in — not through chat

Pasting a credential into chat puts it in the LLM context, transcripts, and
channel logs. The `set-secret request` routes below bypass all three, so Iris
offers an out-of-band route first.

Drop links need the web transport (`IRIS_WEBUI_PORT`). With
`IRIS_BASE_DOMAIN`, expose it over HTTPS with `serve-public`; otherwise, if
`cloudflared` is installed, Iris opens a temporary tunnel scoped to the drop
path. Without either public route, the local path works for someone who can
reach the web UI directly. Set `IRIS_WEBUI_PASSWORD` before exposing the
general web UI.

If no request route works or the user says chat is their only option, Iris
still accepts a pasted secret: she stores it straight from stdin, never
repeats it, and warns once that it remains in the conversation history. Use
short-lived or rotatable tokens this way and revoke them if they were
long-lived.

**Requesting a secret (any user, no shell access).** Iris runs
`set-secret request NAME --channel <id>` (or `POST /secret-drops` on the
internal API). The runtime uses the first route that works and logs which one
it chose (name only, never the value):

1. **Slack form** — when the conversation is on Slack, Iris posts an
   "Enter NAME" button; clicking it opens a modal and the submitted value
   goes straight to the store. Works over Socket Mode — no public URL — but
   the Slack app needs **Interactivity & Shortcuts** turned on (leave the
   Request URL blank). If posting the button fails, the chain moves on.
2. **Drop link** — a one-time `/secret-drop/<token>` page on the web
   transport, where the user pastes the value into a form. Needs
   `IRIS_WEBUI_PORT`. The link is public when `IRIS_BASE_DOMAIN` is set
   (`serve-public`). Otherwise, if `cloudflared` is installed, Iris opens a
   temporary quick tunnel (`https://….trycloudflare.com`, no account needed)
   that exposes only that one drop path — never the rest of the web UI — and
   closes it once the secret is submitted or the link expires.
3. **Local path** — with neither, Iris gets only the path, which works for
   someone who can reach the web UI directly.

Telegram has no in-app form; Telegram conversations use the drop link.

Every request is single-use (default 15-minute expiry), and a *name-only*
notification lands back in the requesting conversation when the secret
arrives. Requests don't survive a runtime restart — ask Iris for a fresh one.

**Pasted in chat (last resort).** Iris never asks for a paste, but accepts one
when no route above works or the user says chat is their only option. She
stores it from stdin, warns once that the value is now in the conversation
history (prefer short-lived or rotatable tokens), and never echoes it back.

**`iris-secret` CLI (operators over SSH).**

```bash
iris-secret set MYAPI-KEY            # value from stdin or hidden prompt — never argv
iris-secret set MYAPI-KEY --proxy-only
iris-secret list                     # names + metadata, never values
iris-secret rm MYAPI-KEY
iris-secret import-env /iris/.env --prune   # migrate known secret vars out of .env
iris-secret import-env /iris/.env --dry-run # list what would move, change nothing
```

The CLI talks to the broker daemon in proxy mode and to the store file
directly in store mode.

The agent-facing `get-secret NAME` / `set-secret NAME` commands are symlinked
onto `PATH` (`/usr/local/bin`, same as `iris-secret`) by `bootstrap.sh`, so the
bare-command form documented above and used by skills works directly — no need
to invoke them through a skill's absolute path.

## Migration from `.env`

Re-running `bootstrap.sh --secrets-mode=<mode>` does everything: generates the
key (and, for proxy, the `iris-broker` user + `iris-broker.service` systemd
unit), then runs `iris-secret import-env /iris/.env --prune`, which moves the
known credential vars (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, `IRIS_SLACK_APP_TOKEN`, `IRIS_SLACK_BOT_TOKEN`,
`TELEGRAM_BOT_TOKEN`, `GITHUB_TOKEN`, `RESEND_API_KEY`, `PERPLEXITY_API_KEY`,
`AZURE_FOUNDRY_KEY`, `DEEPSEEK_API_KEY`, `MISTRAL_API_KEY`) into
the store and rewrites `.env` without them. Idempotent; unknown vars are left
alone, and anything not yet migrated keeps resolving via the env fallback.

On a pinned-clone install, `upgrade-iris` does this as part of an upgrade:
on an env-mode install it prints which vars would move, and
`upgrade-iris --migrate-secrets` passes `IRIS_SECRETS_MODE=store` through to
`bootstrap.sh`. Afterwards, `iris-secret list` shows the migrated names.

Migrated vars are stored with `_` turned into `-` (`AZURE_FOUNDRY_KEY` becomes
`AZURE-FOUNDRY-KEY`). A `models.json` provider's `apiKey` names the secret it
uses: the runtime looks that name up in the store first, then
`<PROVIDER-ID>-API-KEY`, then the `<PROVIDER_ID>_API_KEY` env var. Providers
that share one key (`azure-foundry`, `azure-foundry-responses`) need no aliases.

That built-in list isn't the full story on installs with secret names it
doesn't know about (a custom API key, a storage connection string). Add
`meta/secrets-config.json` (next to `agents.json`) with an
`extraSensitiveEnvVars` array to extend it — both `import-env` and the
runtime's process-env scrub honor the merged list:

```json
{ "extraSensitiveEnvVars": ["AZURE_STORAGE_CONNECTION_STRING", "SEARCHAPI_KEY"] }
```

The file is optional; a missing or malformed one is treated as no extras
(logged, never fatal), same as `meta/mcp.json`.

`import-env` and the runtime resolve `meta/secrets-config.json` from
different sources — `import-env` from `IRIS_STORAGE_ROOT` (default
`/iris/data`), the runtime from the working-directory argument it was
started with. `bootstrap.sh` keeps these in sync, but a custom install
that points the runtime somewhere else must set `IRIS_STORAGE_ROOT` to
match, or `import-env` will read (or write into) the wrong config.

What stays in `.env`: non-secret config plus the two capability tokens
(`IRIS_API_TOKEN`, `IRIS_SECRET_BROKER_TOKEN`). Those are what the agent is
*supposed* to hold — they grant allow-listed reads and gateway use, not the
key material, and not proxy-only plaintext. After startup the runtime also
deletes migrated credential vars (and `IRIS_WEBUI_PASSWORD`) from its own
process environment, so `env` in an agent shell comes back clean. Anything
`aws`/`az`-shaped that used to read env vars directly should switch to
`KEY=$(get-secret NAME)`.

## Sub-agents

With `secrets_mode = "store"` or `"proxy"` on `terraform/modules/agent`, the
container no longer receives `--env-file /iris/.env`. It gets only its
identity, `IRIS_API_URL`, a **required** per-agent token
(`unique_api_token = true`), and `IRIS_SECRET_BROKER_URL` pointing at the
parent's API — the child runtime resolves secrets through the parent's
`/secret/:name` route under its own allow-list. Each agent's `agents.json`
entry must therefore list everything it needs, **including its LLM key**:

```json
{
  "newsletter": {
    "secrets": ["ANTHROPIC-API-KEY", "RESEND-API-KEY"],
    "token": "<terraform module output api_token>"
  }
}
```

See [Sub-agents](sub-agents.md) for the full workflow.

## Internal API surface

All routes require the usual bearer auth (see [Configuration](configuration.md));
writes and listing are iris-only.

| Route | Purpose |
|---|---|
| `GET /secrets/:name` (alias `GET /secret/:name`) | Resolve plaintext (allow-listed; 403 for proxy-only/runtime-only secrets) |
| `PUT /secrets/:name` | Store `{value, proxyOnly?, agentReadable?}` |
| `DELETE /secrets/:name` | Delete |
| `GET /secrets` | Names + metadata, never values |
| `POST /secret-drops` | Mint a one-time submission link `{name, channelId?, ttlSeconds?, proxyOnly?}` |

`agentReadable: false` marks a secret the runtime may use internally but the
API will never serve — enforced at the API layer, unlike `proxyOnly`, which
the broker enforces for every caller.

## External brokers and Key Vault

Unchanged: point `IRIS_SECRET_BROKER_URL` at Vault, Infisical, or any HTTP
service answering `GET /secret/:name` and iris-core uses it instead of the
bundled backends; the Azure Key Vault fallback (`IRIS_KEY_VAULT`) still works
in env/store modes. The bundled broker is deliberately the same contract — a
child Iris can even use its parent as its broker.
