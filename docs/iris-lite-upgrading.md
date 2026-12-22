---
title: Iris Lite - Upgrading
description: Bumping to a newer release, what changes your wrangler.jsonc, and why there's no downgrade.
---

# Upgrading an install

An upgrade is bumping `@irisworks/iris-lite` to a newer version and deploying
again. Which exact steps depend on which route you installed with - see
[Installing Iris Lite](iris-lite-install).

- **Deploy button**: bump the version in your template repo's own
  `package.json`, commit, and push - it redeploys automatically.
- **Script**: re-run `node scripts/install.mjs` after bumping the dependency
  (it's safe to run again; existing secrets are never regenerated), or just
  `npm install @irisworks/iris-lite@X.Y.Z && npx wrangler deploy` directly
  (add `--name <worker>` if you gave the installer a Worker name other than
  `iris-lite-dev`, or this deploys a different Worker).

```bash
cd iris-lite   # your template repo's own iris-lite/ folder
npm install @irisworks/iris-lite@X.Y.Z
npx wrangler deploy
```

Check `GET /setup/status` afterwards - `version` is what's actually deployed,
`latestVersion` is the newest release on npm (`null` if the registry can't be
reached, or nothing's published yet).

## If a release adds or renames a Durable Object class

Check the release's own CHANGELOG entry. If it does either of these,
`wrangler.jsonc`'s own `migrations` array needs a new entry too, or the
deploy either drops the new feature's storage or throws at startup:

- **Adds a class** (for example a future `IrisScheduler`): add a new
  migration tag with `new_sqlite_classes` listing the added class -
  `durable_objects.bindings` also needs the new binding. Existing classes
  are untouched; this is purely additive.
- **Renames a class**: add a new migration tag with `renamed_classes`
  mapping the old name to the new one, or Wrangler treats it as a brand new
  class with empty storage and the old one's data becomes unreachable.
  `durable_objects.bindings`'s own binding name can stay the same even if the
  underlying `class_name` changes.

## If a release adds an optional binding

Some features need a new binding in `wrangler.jsonc`, for example `BROWSER` and
`LOADER` for the browser tool. These are optional: without them the feature is
not offered and the rest of the install keeps working. To turn it on, copy the
binding from the template's `wrangler.jsonc` and redeploy. See
[Configuration](iris-lite-configuration).

## There is no supported downgrade

Pi 1.8+ (the version `@irisworks/iris-lite` pins) migrates its own Durable
Object storage forward only. Once a version has run against a conversation's
storage, do not deploy an older `@irisworks/iris-lite` on top of it - roll
forward instead.
