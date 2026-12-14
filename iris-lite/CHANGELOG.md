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
