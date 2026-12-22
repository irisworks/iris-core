---
title: Releasing
description: Version scheme, changelog rules, and the install upgrade procedure.
---

# Releasing iris-core

## Versioning

- Semver tags `vX.Y.Z` on the repo root. `iris-runtime/package.json` version must match the tag.
- The pinned `@mariozechner/pi-*` library dependencies (0.66.1) version independently; do not couple our version to theirs.
- Planned milestones: `v0.66.1-baseline` (pre-consolidation anchor) → `v0.90.0` (fork features upstreamed) → `v1.0.0` (transport refactor) → `v1.1.0` (panel API / cloud generics).

## Changelog

- Every behavior-changing PR adds an entry to `iris-runtime/CHANGELOG.md` under
  `[Unreleased]` and updates the relevant `docs/` page — the **docs-guard** CI
  workflow enforces both. Maintainers can bypass with the `changelog-not-needed`
  / `docs-not-needed` labels when a change is genuinely invisible to operators.
- No empty releases: a version heading must have content before it is tagged.
- Features ported from install forks cite the source repo and commit SHA.
- Breaking changes (renamed env vars, config schema, data-dir layout) get an `UPGRADING` note in the release entry.

## Signing key

Release tags are GPG-signed. `install.sh` verifies them by fetching the
maintainer's public key from `https://github.com/<user>.gpg` — GitHub's
built-in endpoint for a user's published GPG keys — so there is no key file
to keep in sync in this repo. See [`docs/SETUP.md`](SETUP.md#release-tag-verification)
for how installs consume this.

- **Maintainer:** `katrohit`
- **Fingerprint:** `8790A80B95F47AA98D5DECB1BACEE877F0866BEB`

Fill in the fingerprint above as soon as the signing key exists, update it
whenever the key rotates, and call out both events in the release's
CHANGELOG entry so installs pinning `IRIS_CORE_SIGNING_FINGERPRINT` know to
update.

## Cutting a release

1. Ensure CI is green on `main` (build + smoke).
2. Bump `iris-runtime/package.json` version; finalize CHANGELOG entry.
3. Run `bash scripts/cut-release.sh` to do steps 3-4 below in one shot: it
   reads the version from `package.json`, signs and pushes the tag, and
   publishes the GitHub Release with that version's CHANGELOG section as
   notes. It refuses to run on a dirty tree, off `main`, or if the
   CHANGELOG section is empty.

   Equivalent manual steps, if you need to do it by hand:

   `git tag -s vX.Y.Z -m "vX.Y.Z" && git push origin vX.Y.Z` — the `-s` signs
   the tag with the key listed under [Signing key](#signing-key). Don't drop
   the `-s`: `install.sh` treats any `v*` tag as a release and aborts if it
   isn't signed by the published key.

   If the maintainer's global git config points `user.signingkey` at an SSH
   key (`gpg.format=ssh`, e.g. for commit signing), plain `git tag -s` will
   try to hand that SSH key path to GPG and fail with `gpg failed to sign
   the data`. Override both settings for the tag:

   ```bash
   git -c gpg.format=openpgp -c user.signingKey=<fingerprint> tag -s vX.Y.Z -m "vX.Y.Z"
   ```

   using the fingerprint under [Signing key](#signing-key). If GPG still
   fails with `Inappropriate ioctl for device` or `we are in batchmode`,
   the shell has no TTY for pinentry — run `export GPG_TTY=$(tty)` first,
   or unlock the key once with `gpg --clearsign` from an interactive shell
   to cache it in `gpg-agent`.
4. Pushing the tag does **not** create a GitHub Release — tags and Releases
   are separate GitHub features. Publish one explicitly so the version shows
   up on the repo's Releases page:

   ```bash
   gh release create vX.Y.Z --title vX.Y.Z --notes-file <(awk '/^## \[X.Y.Z\]/{f=1;next}/^## \[/{f=0}/^---$/{f=0}f' iris-runtime/CHANGELOG.md)
   ```

## Publishing to npm

`@irisworks/iris-runtime` is also published to npm so other runtimes (for example a
Cloudflare Worker) can import its [helper subpaths](runtime-subpaths.md). This is
separate from a core release: installs keep using the signed `vX.Y.Z` tags and
never read the npm tag. Publishing is never automatic. Only a pushed
`npm-vX.Y.Z` tag, or running the workflow by hand, starts it.

One-time setup (maintainers): the `@irisworks` scope on npmjs.com with two
owners and 2FA, and an npm automation token. Store the token as the
`NPM_TOKEN` secret of a GitHub Environment named `npm-publish` (not as a repo
secret), and set that environment to deploy only from `main` and `npm-v*` tags, with a required reviewer. Also
protect `npm-v*` tags with a tag ruleset. The workflow file comes from the
commit that was tagged or the branch that was run, so without these two settings
anyone who can push could publish from a branch whose copy skips the checks.
Check the token with `npm whoami`; `npm publish --dry-run` does not check it.

To publish a version:

1. Set `version` in `iris-runtime/package.json` to `X.Y.Z` and merge it to `main`.
   Normally this is the version of the core release being cut.
2. Rehearse: Actions, **Publish @irisworks/iris-runtime to npm**, Run workflow on
   `main`, tag `npm-vX.Y.Z` (it does not need to exist yet), leave **dry run**
   ticked. It runs the checks and the tests and prints the package, but publishes
   nothing. A rehearsal runs on the current `main`, not on the commit you will tag.
3. Publish: tag the exact commit that contains the version bump,
   `git tag npm-vX.Y.Z <that commit> && git push origin npm-vX.Y.Z`. The tag need
   not be GPG-signed. Pushing it publishes for real. If the run fails before
   publishing (for example the tag is on the wrong commit), nothing was published:
   delete the tag with `git push origin :refs/tags/npm-vX.Y.Z` and `git tag -d
   npm-vX.Y.Z`, then tag the right commit.
4. Check: `npm view @irisworks/iris-runtime version`, then install it in a clean
   project and import a subpath such as `@irisworks/iris-runtime/redact`.

The workflow refuses to publish unless the tag is `npm-vX.Y.Z`, `X.Y.Z` equals
the `package.json` version, the tag's commit is on `main`, the build and tests
pass, CI's `build` check is green on that commit, and that version is not already
on npm. That CI check includes loading and running every exposed subpath in workerd,
which CI does on every pull request and every change to `main`. Wait for CI to finish
before you tag. The reviewer on the
`npm-publish` environment approves rehearsals as well as real publishes. If a
publish fails part way, fix the cause and run the workflow by hand with the same
tag and **dry run** unticked (the tag must already exist).

## Publishing @irisworks/iris-lite to npm

`@irisworks/iris-lite` is the package a user's Deploy-button/template repo
depends on - it has to be public for that to work at all. Same idea as
`@irisworks/iris-runtime`'s own publish above, same `npm-publish`
environment and `NPM_TOKEN`, but with its own tag prefix: `lite-vX.Y.Z`, not
`npm-vX.Y.Z`. Publishing is never automatic here either - only a pushed
`lite-vX.Y.Z` tag, or running the workflow by hand, starts it.

One real difference from `iris-runtime`'s own process: `iris-lite`'s code
lives on the long-running `iris-lite` integration branch, not `main` (it has
not merged there yet). Its own guard script,
`scripts/check-npm-publish-lite.sh`, checks the tagged commit's ancestry
against `origin/iris-lite`, not `origin/main` - if `iris-lite` ever merges to
`main`, update `MAIN_REF`'s default there (and in
`.github/workflows/publish-npm-lite.yml`'s checkout ref) to match.

To publish a version:

1. Set `version` in `iris-lite/package.json` to `X.Y.Z` and merge it to
   `iris-lite`.
2. Rehearse: Actions, **Publish @irisworks/iris-lite to npm**, Run workflow
   on `iris-lite`, tag `lite-vX.Y.Z` (it does not need to exist yet), leave
   **dry run** ticked. It runs the checks, builds, tests, and prints the
   package, but publishes nothing. A rehearsal runs on the current
   `iris-lite`, not on the commit you will tag.
3. Publish: tag the exact commit that contains the version bump, `git tag
   lite-vX.Y.Z <that commit> && git push origin lite-vX.Y.Z`. The tag need
   not be GPG-signed. Pushing it publishes for real. If the run fails before
   publishing, nothing was published: delete the tag with `git push origin
   :refs/tags/lite-vX.Y.Z` and `git tag -d lite-vX.Y.Z`, then tag the right
   commit.
4. Check: `npm view @irisworks/iris-lite version`, then install it in a
   clean copy of `iris-lite/template/` and run `wrangler deploy --dry-run`.

The workflow refuses to publish unless the tag is `lite-vX.Y.Z`, `X.Y.Z`
equals the `package.json` version, the tag's commit is on `iris-lite`, the
build and tests pass, CI's `iris-lite` check is green on that commit, and
that version is not already on npm. The reviewer on the `npm-publish`
environment approves rehearsals as well as real publishes.

**Not yet settled, from IRIS-244 - do this before the first real publish**:
a second owner and 2FA on the `@irisworks` npm scope, and rotating the
pasted `NPM_TOKEN`. The workflow and its guards are ready; the account
behind them is not yet.

## Upgrading an install

```bash
bash core/scripts/upgrade.sh vX.Y.Z   # or omit the tag for the latest release
```

Auto-detects a pinned-clone (`install.sh`) vs. overlay+submodule install and
runs the right steps non-interactively — no secret re-prompting. Equivalent
manual steps, for submodule consumers:

```bash
cd <install>/core
git fetch --tags
bash scripts/verify-tag-signature.sh . vX.Y.Z   # aborts if the tag isn't signed by the published key
git checkout vX.Y.Z
cd iris-runtime && npm ci && npm run build
cd ../../..
git add core && git commit -m "core: vX.Y.Z"
sudo systemctl restart iris   # or: docker restart <container> / rootfs rebuild for cloud
```

Run the verification step before checking out the tag, not after — install.sh
uses the same script (see [`docs/SETUP.md`](SETUP.md#release-tag-verification)),
and skipping it here is the one supported upgrade path that wouldn't catch a
tampered or force-moved tag.

Read the release's UPGRADING notes first. Data-dir migrations in the runtime are
idempotent and safe across at least one minor version — do not skip more than one
minor version without reading intermediate release notes.

## Upgrading an `iris-lite` install

An upgrade is bumping `@irisworks/iris-lite` in the template's own
`package.json` (an exact version, not a range - see "Publishing" above for
why) and deploying again:

```bash
cd iris-lite   # your template repo's own iris-lite/ folder
npm install @irisworks/iris-lite@X.Y.Z
npx wrangler deploy
```

If the Worker was installed under a custom name, add `--name <worker>` to `wrangler deploy`, or it deploys the name in `wrangler.jsonc`.

**If a release's own CHANGELOG entry says it adds or renames a Durable
Object class**, `wrangler.jsonc`'s own `migrations` array needs a new entry
too, or the deploy either drops the new feature's storage or throws at
startup:

- **Adds a class** (for example a future `IrisScheduler`): add a new
  migration tag with `new_sqlite_classes` listing the added class -
  `durable_objects.bindings` also needs the new binding. Existing classes
  are untouched; this is purely additive.
- **Renames a class**: add a new migration tag with `renamed_classes`
  mapping the old name to the new one, or Wrangler treats it as a brand new
  class with empty storage and the old one's data becomes unreachable.
  `durable_objects.bindings`' own binding name can stay the same even if the
  underlying `class_name` changes.

**There is no supported downgrade.** Pi 1.8+ (the version `@irisworks/iris-lite`
pins) migrates its own Durable Object storage forward only - confirmed directly
in its installed type declarations: `applySqliteMigrations` only ever applies
pending migrations, and nothing in its public API applies one backward. Once a
version has run against a conversation's storage, do not deploy an older
`@irisworks/iris-lite` on top of it.

## Support policy

- Installs may lag behind; core keeps workspace/data migrations one-way-safe.
- Don't edit files under an install's `core/` submodule — contribute upstream, or
  keep a private mirror if the change can't be published (see
  [Extending Iris](overlay.md)).
