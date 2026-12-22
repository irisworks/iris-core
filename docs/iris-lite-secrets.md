---
title: Iris Lite - Secrets
description: Encrypted user secrets, the secrets API, and how the agent can use them without seeing them.
---

# Secrets

A user secret (a GitHub token, an email key) is an encrypted row in
`IrisWorkspace`, never a plain value in the `settings` table.

- Encrypted with WebCrypto AES-GCM, keyed from `IRIS_ENCRYPTION_KEY` - a
  base64 string of exactly 32 random bytes, set once at deploy. A fresh
  random IV per write, and the secret's own name as additional authenticated
  data, so a stored ciphertext cannot be moved to another name.
- Losing or changing `IRIS_ENCRYPTION_KEY` makes every stored secret
  unreadable. There is no rotation yet: keep a copy of the key, and re-enter
  secrets after a loss. See [Troubleshooting](iris-lite-troubleshooting).
- `list()` never returns a value, an iv, or a ciphertext - metadata only. A
  row that no longer decrypts under the current key is flagged
  `decryptable: false` there, not treated as an error - `GET /setup/status`
  reports how many.
- Entry is only through the authenticated API (bearer token) - there is no
  drop-link page, since there is no web UI:
  - `PUT /secrets/:name` with `{ "value": "...", "proxyOnly": true, "agentReadable": false }`
    (the flags are optional; `proxyOnly` implies not `agentReadable`; a PUT replaces the whole row, flags included, so repeat them when rotating a value). `DELETE /secrets/:name` removes it.
  - `GET /secrets` lists names and flags; `GET /secrets/:name` returns the same plus `value`
    only for a row that set `agentReadable: true` explicitly and is not `proxyOnly` - a bare
    `PUT` with no flags at all hides the value from `GET` too, not just from the agent.
- **The agent never sees a value, whatever the flags.** Its `secrets` tool lists names and flags. Its `service_fetch`
  tool calls a bundled service (`github`, `resend`, `anthropic`, `openai`, `slack`, `deepseek`,
  `mistral`, `perplexity`, with the same secret names as core, e.g. `GITHUB-TOKEN`) and adds the
  stored credential to the request itself. Only that service's own upstream is reachable, and
  redirects are not followed. When the secret is not set, the tool tells the user to set it with
  `PUT /secrets/<name>`.
- Four focused tools built the same way, replacing the self-hosted `github`, `send-email`,
  `search-web` and `transcribe-audio` bash skills (each calls the same upstream API the skill
  did): `github` (the GitHub REST API, `GITHUB-TOKEN`), `send_email` (Resend, `RESEND-API-KEY`,
  from the `IRIS_EMAIL_FROM` Worker variable), `search_web` (Perplexity `sonar-pro`,
  `PERPLEXITY-API-KEY`) and `transcribe_audio` (OpenAI Whisper, `OPENAI-API-KEY`, reading a file
  already stored in the conversation's workspace, e.g. a Telegram voice note). `send_email` and
  `transcribe_audio` are each offered only once their own key (`RESEND-API-KEY`,
  `OPENAI-API-KEY`) actually exists - not before, so the agent can't claim it can send an email
  or transcribe audio and only find out it can't when it tries; `github` and `search_web` are
  offered whenever secrets are. A tool's earlier
  failure in a conversation (a bad key, for example) is not its current result: the operator
  constitution's rule 7 tells the agent to call the tool again when asked, not answer from a
  past result in memory - a fixed key or any other change should be tried, not reported as
  still broken from before.
- `search_web` is not the only way the agent searches: `web_search` (see
  [Configuration](iris-lite-configuration)) runs through Cloudflare's Web
  Search API instead of Perplexity, needs no stored secret, and is always
  offered. The two are named and described differently so the model picks
  the right one - `search_web` for a synthesized answer with citations,
  `web_search` for raw results to read further with `web_fetch`.
- Every value the Worker injects is registered with core's redaction, and every tool result is
  masked (`[REDACTED-SECRET]`) before it enters the transcript. Redaction is best effort: a value
  the model transforms (base64, split across lines) is not caught, and a value shorter than 8
  characters is not tracked.
- The conversation routes (`POST /message`, `GET /operations/:id`, `GET /history`, `GET /stream`) and
  the Telegram reply mask the stored secret values too. The conversation reloads them from the
  workspace each time it answers (the stream at most every 5 seconds), because the masking list is
  empty again after the object wakes from hibernation. A secret split across two streamed
  `thinking` frames is not caught.
