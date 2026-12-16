# M3.5 (IRIS-262): Skills - requires field, the skills() extension, bundled instruction skills, the skills prompt section

## Purpose

Core's skills are bash scripts and none run in a Worker as they are. This adds a
`requires` capability field so a skill is only offered when the deploy can
actually run it, wires the Agents SDK's own `skills()` extension (pi tools for
activating a skill and reading its resources), fills in the `iris` extension's
own `skills` system-prompt section (left as a placeholder by M2.1), and bundles
the two instruction-only skills the plan calls for: `self-extend` and one
example skill with a resource file, for the acceptance tests.

## Grounding

- `feat/m3.5` was branched from `iris-lite` before M3.4 (docs restructure),
  IRIS-247 (approval flow) and the direct-model-lane work had merged. Synced
  `origin/iris-lite` in before writing docs, resolving one real conflict
  (`env.ts`: both this ticket's `BROWSER`/`LOADER` bindings and the
  model-lane's `IRIS_MODEL_BASE_URL` kept).
- The installed `agents` package (0.36.0) exports a real `skills()` extension
  at `agents/harness/pi` (confirmed by reading its `.d.ts` and compiled JS,
  not guessed from the ticket text): `skills(sources: SkillSource[]):
  Promise<Extension>`, named `"agents.skills"`, supplying `activate_skill`
  and `read_skill_resource` tools plus its own `skills` prompt section built
  from `loadSkillCatalog`. Sources come from `agents/skills`
  (`agentSkills.manifest(...)`, `.workspace(...)`, `.r2(...)`). Because
  `skills()` is async, `irisRegistry()` became async too, and
  `PiHarness`'s `harness` factory (already allowed to return a `Promise<Harness>`
  per its own type) now awaits it.
- `activate_skill`'s parameter is `name` (not `skill`), and an unknown name is
  an `isError: true` tool result, not a thrown error - confirmed by reading
  the compiled `skillTools()` implementation rather than guessing the shape.
- Section keys are unique per-extension, not globally (`PromptSection.key`'s
  own doc comment), so the `agents.skills` extension's own `skills` section
  and the `iris` extension's own `skills` section (this ticket's bullet 3)
  coexist without conflict - they are two separate system-prompt entries, not
  a collision.
- No `LOADER` or `BROWSER` binding existed anywhere in iris-lite before this
  ticket (checked `wrangler.jsonc`, `env.ts`, and grepped `src/` - a prior
  session note that `LOADER` already existed was wrong). Both are added to
  `Env` as optional; neither is bound by default in `wrangler.jsonc` or the
  template, since Worker Loader is still in Cloudflare's open beta and
  Browser Rendering needs its own binding most deploys won't configure.
  `wrangler deploy --dry-run` still bundles cleanly without them.
- Lite has no shell/sandbox at all and no MCP servers configured in v1, so
  `requires: [shell]` and `requires: ["mcp:<server>"]` skills are always
  hidden; only `browser` and `code` can ever be satisfied.
- Bundled skills ship as plain TypeScript modules exporting string constants
  (`src/skills/self-extend.ts`, `src/skills/example.ts`), the same pattern
  `src/constitution.ts` already uses - there is no filesystem to read
  `SKILL.md` files from at Worker runtime, so this isn't a build step, just
  source files.

## What shipped

- `src/skills/types.ts`: `Capability` (`shell | browser | code | mcp:<server>`)
  and `BundledSkill` (name, description, requires, body, resources).
- `src/skills/capabilities.ts`: `detectCapabilities(env)` (reads `BROWSER`/
  `LOADER`) and `skillAvailable(skill, capabilities)`.
- `src/skills/self-extend.ts`, `src/skills/example.ts`, `src/skills/bundled.ts`:
  the two bundled skills (`self-extend` always available; `example` requires
  `code`, bundles `notes.md`) and their aggregate list.
- `src/skills/index.ts`: `availableSkills(env)`, the capability-filtered list,
  used by both the registry (to build the manifest) and the channel (to build
  the prompt index).
- `src/iris-extension.ts`: `IrisExtensionOptions.skillsIndex` and a
  `renderSkillsIndex()` that turns it into deterministic Markdown (name + one-
  line description per skill); an unchanged list renders identical text, so
  it costs no new system entry.
- `src/iris-registry.ts`: now `async`, takes the env's `BROWSER`/`LOADER` as a
  second argument, builds an `agentSkills.manifest(...)` source from
  `availableSkills(env)`, and installs `await skills([source])` alongside the
  `iris` extension.
- `src/iris-channel.ts`: awaits `irisRegistry`, passes `this.env`, and builds
  `skillsIndex` from `availableSkills(this.env)`.
- `src/env.ts`: adds optional `BROWSER?: Fetcher` and `LOADER?: WorkerLoader`.
- Tests: `test/skills.test.ts` (pure capability-filtering unit tests,
  including the "hidden without LOADER / listed with it" criterion and that
  the index is deterministic) and new cases in `test/iris-registry.test.ts`
  (the `agents.skills` extension installs; `activate_skill` on `example`
  fails without `LOADER` and succeeds with it; `read_skill_resource` reads
  `example`'s bundled `notes.md`). Updated every existing test call site for
  the new async two-argument `irisRegistry` signature.

## Acceptance criteria

> A bundled skill with `requires: [code]` is hidden without the `LOADER`
> binding and listed with it, the agent can activate a skill and read a
> resource file, and an unchanged index adds no new system entry.

- Hidden/listed: `test/skills.test.ts` and `test/iris-registry.test.ts` both
  cover this directly (unit-level on `availableSkills`, and integration-level
  via the real `activate_skill` tool's `isError`).
- Activate + read a resource: `test/iris-registry.test.ts`'s
  `read_skill_resource` case activates `example` and reads `notes.md`.
- Deterministic index: `renderSkillsIndex` is a pure function of
  `skillsIndex`, and `test/skills.test.ts` asserts the same capabilities
  produce the same ordered name list every call.

## Decided in this ticket

- User-added skills (R2-backed) are **not** built in v1, per the ticket's own
  "decide in this ticket" note. Only the two bundled skills are offered;
  adding one means editing the package and redeploying (which is exactly
  what the bundled `self-extend` skill's own instructions say).
