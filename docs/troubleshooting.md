---
title: Troubleshooting
description: Operating the service, logs, and fixes for common failures.
---

# Troubleshooting

## Operating the service

```bash
sudo systemctl status iris      # health
sudo journalctl -u iris -f      # logs
sudo systemctl restart iris     # restart (state is on disk; nothing is lost)
```

If `start` silently does nothing, the built JS is probably missing — rebuild first:

```bash
cd /iris/repo/iris-runtime && npm install && npm run build
sudo systemctl start iris
```

## Common failures

| Symptom | Likely cause | Fix |
|---|---|---|
| `iris.service` fails to start | Missing env vars | Check `/iris/.env` and `journalctl -u iris` |
| Settings ignored after install — broker unreachable, Telegram/Slack silent, provider/model wrong — with no error | `/iris/.env` owned by `root` (not `$TARGET_USER`), so `iris.service` can't read its own config; `dotenv` fails silently and every var falls back to a hardcoded default | `sudo chown $USER:$USER /iris/.env` (or re-run current `bootstrap.sh`, which now `chown`s it after writing) |
| Re-running `bootstrap.sh` (no `--setup`) forces an unwanted `az login` or wipes the LLM key from `/iris/.env` | Older bootstrap defaulted plain re-runs into the Key Vault path even on `/iris/.env` installs | Fixed in current `bootstrap.sh` — re-runs infer the path from the existing `IRIS_KEY_VAULT`; pass `--no-keyvault` / `--keyvault` to force it explicitly |
| `set-secret` (or a drop link) fails with "legacy env mode" | The install is in `IRIS_SECRETS_MODE=env`, which has no writable secrets backend; installs that predate the encrypted store stay in env mode until migrated | `upgrade-iris --check` lists what would move; `upgrade-iris --migrate-secrets` upgrades and migrates. See [Migration from `.env`](secrets.md#migration-from-env) |
| Slack messages ignored | Wrong channel mode | Check `meta/channels.json` — default mode needs an `@iris` mention outside DMs |
| Typing `/stop` in Slack shows "`/stop` is not a valid command" (or nothing happens) | The Slack app has no slash commands registered, so Slack rejects the command in the client and Iris never receives it | Register them (optional step 6 of the [Slack app reference](SETUP.md#slack-app-creation-reference)), or just say `stop` — the bare word works in a DM or an `@iris` mention in any mode. See [Control commands](channel-modes.md#control-commands) |
| Telegram bot silent | Bot not claimed | Send the claim token printed at startup — see [Setup](SETUP.md#telegram-setup) |
| Telegram transport fails to start (`[telegram] Failed to start Telegram transport; Telegram disabled.`) | `TELEGRAM_BOT_TOKEN` is invalid/revoked, or `api.telegram.org` is unreachable | Other transports (Slack/bridge/web) keep running. Fix the token in `/iris/.env` (or re-run `bootstrap.sh`, which verifies it live via `getMe`) and restart `iris.service` |
| After `/reset`/`/clear`, replies still reference the old conversation (visible in `last_prompt.jsonl`) | Pre-current-fix versions: (1) `reset()` truncated `context.jsonl` on disk, but the channel's `SessionManager` is a long-lived, per-process-cached object that keeps its entries in memory and never re-reads that file — so the truncation didn't affect the running process at all, and the next message rebuilt the full pre-reset conversation straight from the untouched in-memory state; (2) even once that's fixed, the sync step that catches up on messages logged while Iris was offline/busy couldn't tell a reset apart from a gap, and would replay the channel's entire `log.jsonl` (the permanent, never-pruned record) back into the freshly-cleared context | Fixed in current `iris-runtime` — `reset()` now reloads the live `SessionManager` from the truncated file and writes a `.reset-watermark` per channel that the log sync skips everything at/before. Update and restart `iris` |
| Model says it has no shell/tools on the first message of a new conversation (a sub-agent `@agentname` request, or the first turn after `/reset`), then works on later turns | Runtime v1.12.0 sent the first request of an empty session with no tool definitions | Fixed in current `iris-runtime` — update and restart `iris` |
| `Timed out waiting for LLM response` | Provider rate limits | Retries are automatic; tune `IRIS_LLM_MAX_RETRIES` / `IRIS_LLM_TIMEOUT_SECS` |
| Slack reply arrives as an `iris-reply.md` file with an error notice | Slack rejected the message (`msg_too_long`) even after automatic re-splitting — usually extremely formatting-dense content (Slack counts `&`, `<`, `>` as their escaped entities) | The full reply is in the attached file; lower `IRIS_SLACK_MAX_CHARS` if it recurs |
| Every reply is `Error: Connection error` | LLM endpoint hostname doesn't resolve (e.g. malformed Foundry `baseUrl` in `models.json`) | Check `getent hosts <host>` for the `baseUrl` host; re-run `bootstrap.sh --setup` with the bare Foundry account name |
| A photo Iris was sent never comes up, and she has nothing to say about it | The active model's entry in `models.json` declares `"input": ["text"]` — `pi-ai` strips image content for any such model before the request goes out | Add `"image"` to that model's `input` array if it's actually multimodal (current `data/models.json.template` ships `Kimi-K2.5`/`Kimi-K2.6` with `["text", "image"]`). Until then, Iris now surfaces this honestly instead of silently dropping it: check `journalctl -u iris` for `Dropping N image attachment(s)` and `last_prompt.jsonl` for a `<dropped_image_attachments>` block |
| Iris says a just-sent attachment is unavailable, or asks you to resend it | The Slack file hadn't finished downloading (or failed to) by the time the message was dispatched — `last_prompt.jsonl` will show an `<unavailable_attachments>` block with a `(still downloading — try again shortly)` or `(download failed)` note per path | Usually transient — Slack was slow to serve the file; ask Iris to look again a moment later. If it's consistently `(download failed)`, check `journalctl -u iris` for `Failed to download attachment` (bad token scope, deleted file, etc.). The bound-wait before dispatch defaults to 10s; raise `IRIS_ATTACHMENT_DOWNLOAD_TIMEOUT_MS` if attachments are routinely larger/slower than that |
| `read` on a PDF returns empty, or errors `pdftotext: command not found` | Empty text with no error means the PDF has no text layer (it's scanned/image-only — `pdftotext` has nothing to extract and there's no OCR fallback); the explicit error means the `pdf-text` [read handler](read-handlers.md)'s command isn't on `PATH` | For a scanned document, send it as an image instead so the vision model can read it. For the missing-binary case, install `poppler-utils` (`bootstrap.sh` does this automatically on fresh installs) |
| Runs hang forever with nothing in the logs, on a `models.json` provider (`azure-foundry`/`deepseek`/`mistral`/`custom`) under `store`/`proxy` mode | The provider's `"apiKey"` names an env var that `store`/`proxy` mode scrubbed after migrating the real key; the resolver echoed the var *name* as the key, so the request went out with a literal string (e.g. `MISTRAL_API_KEY`) as the bearer token and the provider silently 401'd | Fixed in current `iris-runtime` — `getApiKey()` detects the echoed config string and falls through to the broker/env lookup. Confirm the key is in the store (`iris-secret list`) and restart `iris` |
| LLM calls fail (or compaction silently stops running) on a `models.json` provider whose `"apiKey"` is a `$`-prefixed env var reference, once that var is scrubbed from `process.env` under `store`/`proxy` mode | `pi-coding-agent`'s `AgentSession` calls `ModelRegistry.getApiKeyAndHeaders()` directly for compaction and branch-summary, bypassing the `getApiKey()` callback that falls back to the secret store | Fixed in current `iris-runtime` — the secret-store fallback now wraps `ModelRegistry.getApiKeyAndHeaders()` itself, so every caller (ours and `pi-coding-agent`'s internal ones) gets it. Update and restart `iris` |
| Compaction never runs (`journalctl -u iris` shows a 401 from the provider around the compaction threshold, or the session just keeps growing until the main call fails on length) on a `models.json` provider with `"apiKey"` set to a bare env var name (no `$` prefix) | A separate instance of the echo bug above: `ModelRegistry.getApiKeyAndHeaders()` itself echoes an unresolved bare apiKey value, and compaction/branch-summary call it directly instead of going through the `getApiKey()` guard normal turns use | Fixed in current `iris-runtime` — bare legacy-style `apiKey` values in `models.json` are normalized to `$NAME` before the registry loads them, so resolution is correct for every caller, not just normal turns. Update and restart `iris` |
| Every turn fails immediately (no network call, ~200ms) with `No API key found for <provider>`, on a `models.json` provider whose `"apiKey"` is a `$`-prefixed env var reference, once that var is scrubbed from `process.env` under `store`/`proxy` mode | `ModelRegistry.hasConfiguredAuth()` is a separate, synchronous method with the same `process.env`-only bypass as the row above — and it runs in `AgentSession`'s message-send pre-flight check, *before* `getApiKeyAndHeaders()`, so it throws before that fallback is ever reached | Fixed in current `iris-runtime` — the secret-store fallback now wraps `hasConfiguredAuth()` too, checking the store/env synchronously. Update and restart `iris` |
| Every turn fails with `Model 'azure-openai-responses/<model>' not found` after an upgrade | The built-in Azure provider was renamed to `azure` in the release after v1.14.0 | Rename `azure-openai-responses` to `azure` in `IRIS_PROVIDER`, `models.json` and `~/.pi/iris/auth.json`, then restart. The `AZURE_OPENAI_*` variables are unchanged |
| API returns 401 | `IRIS_API_TOKEN` set | Send `Authorization: Bearer <token>` |
| `@agentname` reply is `Bridge request failed.` (504) or `Failed to write event.` (500) | Sub-agent didn't answer within 60s, or its events dir isn't writable | Bridge responses are deliberately generic — the detailed error is in the **sub-agent's** logs (`journalctl` / container logs, `[bridge]` lines) |
| Internal API error body is generic (`"session not found"`, `"session message failed"`, `"internal server error"`) | Expected — responses are sanitized on purpose | Check `journalctl -u iris` for the underlying error (`log.logWarning`) |
| `/dev/kvm` not found | VM series without KVM | On Azure, resize to Ddsv5 (e.g. `Standard_D4ds_v5`) |
| `firecracker: permission denied` | Not in kvm group | `sudo usermod -aG kvm $USER`, re-login |
| VM boots but `/health` times out | exec-server not started | `journalctl -u iris-fc-<name>` |
| Jailer fails to chroot | `irisjailer` user missing | `sudo groupadd -g 10000 irisjailer; sudo useradd -u 10000 -g 10000 -r -s /usr/sbin/nologin irisjailer` |
| rootfs missing | Build script not run | `sudo bash scripts/build-firecracker-rootfs.sh` |
| `build-firecracker-rootfs.sh` fails with `tar: ... Cannot write: No space left on device` | Old script version hardcoded the rootfs image at 2048MiB, smaller than the `iris-runtime:local` export | Pull the latest `scripts/build-firecracker-rootfs.sh` — it now sizes the image from the actual export plus headroom — and re-run |
| `serve-public` exposed URL (`https://<name>.<IRIS_BASE_DOMAIN>`) times out (or `curl: No route to host`) from outside the VM, even though `nginx`/`certbot` succeeded | On Oracle Cloud, default Ubuntu images ship `iptables` rules blocking inbound traffic except SSH *at the OS level*, on top of the cloud-level Security List — `bootstrap.sh`'s NSG automation is Azure-only, so neither layer is opened automatically on Oracle | Open 80/443 in the VM's Oracle Cloud Security List (or NSG), **and** allow them in the VM's own `iptables`/`ufw` rules — e.g. `sudo iptables -I INPUT -p tcp --dport 80 -j ACCEPT` and the same for `443` (persist with `iptables-persistent`), or `sudo ufw allow 80,443/tcp` if you manage the OS firewall with `ufw` instead. Use `-I` (insert at the top of the chain), not `-A` (append) — Oracle's default `INPUT` chain has a catch-all `REJECT` later on, so an appended rule never gets reached. Verify with `sudo iptables -L -n \| grep dpt:`. If using `ufw`, allow SSH (`sudo ufw allow OpenSSH`) before enabling it, or you'll lock yourself out |

### Empty replies after switching models

Chat-completions models such as Kimi-K2.6 can return blank turns on a thread
whose history was written by a different model. Iris rewrites the old tool-call
ids to `functions.<tool>:<n>` in memory when loading history, and retries a
blank turn once before posting an error. If a thread still answers blank, start
a new thread.

## Inspecting the last prompt

Each channel directory in the workspace (`<workspace>/slack/<channel>`, `<workspace>/telegram/<channel>`, or `<workspace>/SESSION-...` for virtual channels) contains a `last_prompt.jsonl` with the exact context of the most recent run — system prompt, message history, the new user message, and the image attachment count. It is written asynchronously on a best-effort basis (a failed write logs a warning and never fails the run) and is stored as compact JSON, so pretty-print it when reading:

```bash
jq . <workspace>/slack/<channel>/last_prompt.jsonl | less
```

## Firecracker VM reset

```bash
sudo systemctl stop iris-fc-public-sandbox
sudo cp --sparse=always \
  /var/lib/iris/firecracker/rootfs.ext4 \
  /var/lib/iris/firecracker/agents/public-sandbox/rootfs.ext4
sudo systemctl start iris-fc-public-sandbox
```

Dynamic-pool VMs reset automatically on session reset or idle timeout.
