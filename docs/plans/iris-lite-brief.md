# Iris Lite: migration brief (plain-English overview)

This is a short, plain-English companion to the full architecture doc,
`docs/plans/2026-12-10-iris-lite-architecture-and-build-plan.md`. That doc
has the real detail and is the source of truth when the two disagree. This
one exists so anyone new to the project, or new to Cloudflare, can see the
shape of the migration without reading all of it.

## 1. What we are trying to do

Today, Iris runs on our own servers: a long-running process plus a
Firecracker microVM per user. We manage uptime, scaling, patching, disk,
egress costs, boot times and backups ourselves.

"Iris Lite" is a second, lighter build of Iris that runs entirely on
Cloudflare's serverless platform instead. No server to manage — Cloudflare
runs the code on demand, close to the user, and scales it automatically.
It lives in a new `iris-lite/` folder inside this same repo; it does not
replace or rewrite the existing self-hosted product.

```
TODAY (iris-core, self-hosted)
┌─────────────────────────────────────────────┐
│   Your own server / VM (Firecracker)         │
│                                               │
│   ┌─────────────┐     ┌──────────────────┐  │
│   │ Iris agent   │────▶│ microVM sandbox  │  │
│   │ process      │     │ (per user)       │  │
│   └─────────────┘     └──────────────────┘  │
│                                               │
│   You manage: uptime, scaling, patching,     │
│   disk, egress costs, boot times, backups    │
└─────────────────────────────────────────────┘

AFTER (Iris Lite, serverless on Cloudflare)
┌─────────────────────────────────────────────┐
│          Cloudflare's global network         │
│                                               │
│   ┌─────────────┐                            │
│   │   Worker     │  (the app's "front door")  │
│   └──────┬───────┘                            │
│          │                                    │
│   ┌──────▼────────┐   ┌────────────────────┐ │
│   │ IrisChannel    │   │  IrisWorkspace     │ │
│   │ (one per chat) │   │  (one, shared)     │ │
│   │ own mini DB    │   │  sessions list,    │ │
│   └───────────────┘   │  secrets, settings  │ │
│                        └────────────────────┘ │
│                                               │
│   Cloudflare manages: uptime, scaling,       │
│   patching — you just deploy code            │
└─────────────────────────────────────────────┘
```

## 2. How a message flows through Iris Lite

```
User on Telegram/API
       │
       ▼
┌─────────────┐     checks bearer token / webhook secret
│   Worker     │◀─── (the "security guard" at the door)
└──────┬──────┘
       │  routes by conversation id
       ▼
┌─────────────────────┐
│  IrisChannel          │   ← one of these per conversation
│  (a Durable Object)   │     keeps its own chat history
│                        │     in its own tiny SQLite file
└──────────┬────────────┘
           │ needs a secret (API key) or the sessions list
           ▼
┌─────────────────────┐
│  IrisWorkspace         │   ← ONE shared object for the whole app
│  (a Durable Object)   │     holds: session registry, encrypted
│                        │     secrets, model config
└──────────┬────────────┘
           │ sends the actual prompt
           ▼
┌─────────────────────┐
│  AI model (via        │   e.g. Claude, OpenAI, or Cloudflare's
│  Gateway or Workers   │   own "Workers AI" models
│  AI)                   │
└─────────────────────┘
           │
           ▼
       Reply streams back to the user
```

## 3. Cloudflare terms, plain English

| Term | What it actually means |
|---|---|
| **Worker** | A small bit of code Cloudflare runs on-demand, close to the user, whenever a request comes in. Think "function that wakes up instantly" instead of "server that's always on." |
| **Durable Object (DO)** | A Worker that also *remembers things* — it has its own private, persistent storage, and only one instance of it exists for a given ID (e.g. one per conversation). This is how Iris Lite keeps chat history without running a database server. |
| **SQLite-backed DO** | A Durable Object can have its own tiny embedded SQLite database attached to it, instead of just key-value storage. That's where chat messages, sessions and secrets get stored. |
| **Migration** (`new_sqlite_classes`) | A one-time declaration telling Cloudflare "these classes need SQLite storage, set it up." Done once, when a Durable Object class is first created. |
| **Binding** | A named connection the Worker's code uses to reach something else — a Durable Object, an AI model, a secret. E.g. the `IRIS_CHANNEL` binding is the code's handle to talk to the `IrisChannel` Durable Object. Configured in `wrangler.jsonc`, then used in code like a variable. |
| **`wrangler.jsonc`** | The config file that says what the Worker is called, what it's allowed to talk to (its bindings), and how it should be deployed. Like `package.json`, but for Cloudflare deployment. |
| **Wrangler** | The command-line tool for developing and deploying Cloudflare Workers. |
| **Workers AI** | Cloudflare's own built-in AI model hosting — call AI models without going to OpenAI/Anthropic directly, billed through Cloudflare. Offered as a cheaper/simpler *option*, not the default. |
| **AI Gateway** | A proxy that sits between the Worker and an AI provider. Adds logging, caching and spend limits. This is the main ("gateway") lane for bring-your-own-key users. |
| **Workers Paid / Free plan** | Cloudflare's pricing tiers. Free has strict limits (e.g. 10ms CPU time per request) that may be too tight for an AI agent; Paid removes most of those limits. |
| **Deploy button** | A one-click flow where a user clicks a link, Cloudflare forks a template repo into their own GitHub, and deploys it to their own Cloudflare account — how end users install their own copy of Iris Lite. |
| **`nodejs_compat`** | A compatibility flag that lets Cloudflare's runtime (not plain Node.js) run code written assuming Node.js APIs exist. Needed because most npm packages assume Node. |
| **Workerd** | The actual open-source runtime that executes Workers code — what tests run against locally to simulate the real Cloudflare environment. |

## 4. Where this fits in the repo

- `iris-lite/` — the new package (`@irisworks/iris-lite`): the Worker, the Durable
  Object classes, the sessions API, the agent logic. This is what gets
  published and versioned.
- `iris-lite/template/` — a thin, self-contained starter folder with no
  links back into this repo. This is what the Deploy button forks into a
  new user's own GitHub account.
- Everything else in the existing repo (`iris-runtime`, `agents`, etc.) is
  untouched; Iris Lite reuses pure logic from `iris-runtime` where it can,
  but ships separately.

## 5. Build order (milestones)

Work is broken into milestones (M1, M2, ...), each milestone into numbered
tickets (M1.1, M1.2, ...). M1 is "Core API and shared package" — the
part that must exist before Iris Lite can hold a conversation at all.
Later milestones (M2+) add things like Telegram, skills, and
install/packaging polish.

See the full architecture doc
(`docs/plans/2026-12-10-iris-lite-architecture-and-build-plan.md`) for the
complete decisions log, all phases, and every open question.
