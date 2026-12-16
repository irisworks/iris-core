# Iris Lite M3.6 — TypeScript tools: github, send_email, search_web, transcribe_audio

IRIS-263. Four proxyOnly TypeScript tools replacing the self-hosted bash skills of the same
name (`skills/github`, `skills/send-email`, `skills/search-web`, `skills/transcribe-audio`),
built on the existing `fetchWithService`/`SERVICES` map from M2.9 (`iris-lite/src/service-fetch.ts`).

Independent of M3.5 (skills `requires:` field): these are registered tools, not skills.

## What each tool does, mirroring the self-hosted skill's own API choice

- **github** — calls `api.github.com` with the stored `GITHUB-TOKEN`. The self-hosted skill
  used local `git push`, which has no meaning in a Worker (no filesystem, no clone); the
  architecture plan (section 10) says this one is "rewritten as a TypeScript tool that calls
  the API directly", so it is a thin, generic REST wrapper (method/path/body), not scoped to
  one operation.
- **send_email** — calls Resend's `/emails` exactly as `skills/send-email` does, from
  `IRIS_EMAIL_FROM` (new `Env` var, a Worker variable not a secret, matching the skill's
  `${IRIS_EMAIL_FROM:-iris@example.com}` default).
- **search_web** — calls Perplexity's `/chat/completions` with `model: sonar-pro` exactly as
  `skills/search-web/search.sh` does. Perplexity was missing from `SERVICES`/`BUNDLED_SERVICES`;
  added to both (iris-lite's copy is tested against core's verbatim, so both changed together).
- **transcribe_audio** — calls OpenAI's Whisper endpoint exactly as
  `skills/transcribe-audio/transcribe-audio.sh` does (`model=whisper-1`, multipart), reading the
  audio from the conversation's own workspace file store (`workspace.fs.readFile`, the same
  store `fileTools`/attachments already use) rather than from a local path.

## Secrets

No new `SecretReader`/`SecretListing` shape needed — `github` and `search_web` and
`transcribe_audio` reuse the existing `options.secrets` already wired to every `IrisChannel`.
`send_email` additionally needs the from-address, a new `emailFrom` extension option fed from
`env.IRIS_EMAIL_FROM`.

## Phases

Given the time budget, built as one phase: all four tools, tests (stub upstream responses,
redaction, missing-secret messaging), changelog/docs, in one PR into `feat/m3.6`, then the
final PR into `iris-lite` with `Closes IRIS-263`.
