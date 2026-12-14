# Changelog

## [Unreleased]

### Added

- `iris-lite/` skeleton: the `@irisworks/iris-lite` package, an empty Worker, the
  thin template end users deploy from, and the `iris-lite` CI job (M1.1).
- Bearer auth on every route except `GET /health` and `POST /telegram/webhook`
  (that one gets its own secret-header check in M2.5): `Authorization: Bearer
  <IRIS_API_TOKEN>`, compared in constant time. Without `IRIS_API_TOKEN` set,
  every route but `/health` answers 503 instead of running open. One shared
  JSON error shape, `{ error: { code, message }, requestId }`, with
  `X-Iris-Request-Id` echoed back on every response (M1.5).
- The `iris` extension (M2.1): the system prompt as three sections, `constitution`
  (Lite's own text, replaceable by the workspace's `constitution_override` setting),
  `channel` (the transport's prompt profile; Telegram's, or a short default for the
  API) and `skills` (left out until skills exist). `IrisWorkspace` gets a `settings`
  table with `getSetting` / `setSetting`.

### Changed

- Every response now carries `X-Iris-Request-Id` (the caller's if it is up to 64
  letters, digits, `_` or `-`, otherwise a fresh one), not only errors, and a
  request makes one id instead of three. An unexpected
  error answers `{ error: { code: "internal_error", message: "internal error" } }`
  and logs the detail with the request id, instead of returning the raw error
  text. The stub model answers every turn, not just the first. Optional
  settings (`TELEGRAM_BOT_TOKEN`, `IRIS_MODEL_PROVIDER`, `IRIS_MODEL_API_KEY`,
  `IRIS_MODEL`) are typed as optional. CI also checks that the Worker bundles.
