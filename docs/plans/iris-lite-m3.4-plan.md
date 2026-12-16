# M3.4 (IRIS-261): Install and upgrade docs

## Purpose

`docs/iris-lite.md` had grown into a single page covering everything: the
prompt, memory, files, sessions API, models, schedules, Telegram, secrets,
Langfuse, and a short "Installing" section. This splits it into standalone
pages so each can stand alone (frontmatter, no repo-internal jargon, per the
docs-source-of-truth rule in `CLAUDE.md`), and adds the pages the ticket asks
for that didn't exist yet: an install page covering both routes (the script,
and the Deploy button - M3.3), a configuration reference, an upgrade guide, a
troubleshooting page, and a costs page.

## Grounding / corrections found while building

- `feat/m3.4` was branched from `iris-lite` before M3.2 (IRIS-259) actually
  merged, so it was missing the published package.json, the real
  `.dev.vars.example`/`package.json` Deploy-button fields, and the upgrade
  notes already written into `docs/RELEASING.md`. Merged current `iris-lite`
  in before writing the install/configuration/upgrading pages, so they
  describe what's actually built, not a stale guess.
- The ticket's own wording assumed the Deploy-button form would ask for the
  Telegram token and model provider/key too. M3.2 already decided against
  that (a blank optional field blocks Cloudflare's form) and shipped a
  two-field form (`IRIS_API_TOKEN`, `IRIS_ENCRYPTION_KEY`) with everything
  else configured after the first deploy. The install page documents the
  real, built behavior.
- The no-terminal claim page itself (`GET /setup`) is M3.3's own deliverable
  and hadn't landed as of this ticket. The install page describes it as
  still being built, with the script's claim flow as the fallback, rather
  than documenting a page that doesn't exist yet.
- The upgrade guide reuses the real mechanics already written into
  `docs/RELEASING.md` by M3.2 (migration tags for added/renamed Durable
  Object classes, no supported downgrade) rather than re-deriving them, since
  that text was already verified against Pi's own type declarations.
- Costs reuses the real, previously-researched Cloudflare pricing already in
  the architecture plan (section 9) rather than re-fetching it, since that
  research is recent and the plan's own figures are cited from Cloudflare's
  published pricing.

## Phases

1. Plan doc (this file), committed directly to `feat/m3.4`.
2. The docs restructure: rewrite `docs/iris-lite.md` as an overview page;
   add `iris-lite-install`, `iris-lite-configuration`,
   `iris-lite-sessions`, `iris-lite-memory`, `iris-lite-files`,
   `iris-lite-models`, `iris-lite-schedules`, `iris-lite-telegram`,
   `iris-lite-secrets`, `iris-lite-langfuse`, `iris-lite-upgrading`,
   `iris-lite-troubleshooting`, `iris-lite-costs`; register all of them in
   `docs/meta.json`; `iris-lite/CHANGELOG.md` entry.
