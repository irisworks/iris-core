# M1.6: Encrypted secrets table and IRIS_ENCRYPTION_KEY — plan

Ticket: IRIS-228. Blocked by M1.1 (in practice, by the current `IrisWorkspace`
from M1.4/M2.1/M2.2). Blocks M1.9, M2.9. Plan: section 11, Appendix C.

## What this ticket is

User secrets (a GitHub token, an email key) need somewhere to live other than
the plain `settings` table, which `IrisWorkspace` already has from M2.1 and
which is never encrypted. This ticket is the foundation every later secret
depends on: M1.9's `PUT /config/model` stores the model API key through it,
M2.9 adds the actual `/secrets/:name` HTTP routes on top of it.

- A `SecretStore` class, composed into `IrisWorkspace` the same way
  `Workspace`/files are composed into `IrisChannel`: its own file, its own
  table, `IrisWorkspace` delegates to it.
- Encryption with WebCrypto AES-GCM, keyed from `IRIS_ENCRYPTION_KEY`. WebCrypto
  appends the auth tag to the ciphertext itself, so core's separate `tag`
  column is dropped - one less thing to keep in sync.
- `set`/`get`/`list`/`delete`, with `list()` metadata-only - never a value,
  never an iv, never a ciphertext.
- A row that stops decrypting (wrong or changed key) is flagged, never fatal:
  `list()` marks it `decryptable: false` instead of throwing.

Done when: a secret round-trips through the class in a real workerd test
(not just the Node simulation most of this ticket's own tests use), and
nothing in the plain `settings` table ever holds a key or a value.

## Row shape and what core brings over

Core's `SecretMeta` (`iris-runtime/src/engine/secret-store.ts`):

```ts
interface SecretMeta {
	createdAt: string;    // ISO string
	updatedAt: string;    // ISO string
	source: SecretSource; // "drop" | "api" | "cli" | "import"
	proxyOnly: boolean;
	agentReadable: boolean;
}
```

Core's stored row also has `iv`/`tag`/`ciphertext`; Lite drops `tag` (per the
ticket, WebCrypto appends it to the ciphertext). `SECRET_NAME_RE` is
`^[A-Za-z0-9_-]{1,128}$`, same file, carried over exactly.

Core's `SecretStore` shape, adapted (not ported verbatim - core's is
Node-file-based, Lite's is DO-SQLite-based): `has`, `meta`, `get` (returns
`undefined` on a wrong key or tampered ciphertext, **never throws** - a bad
decrypt must fail closed and quietly), `set` (throws on an invalid name,
**preserves `createdAt` on overwrite**, bumps `updatedAt`, defaults
`proxyOnly: false`/`agentReadable: true`), `delete`, `list` (strips
`iv`/`ciphertext`/the value entirely - metadata only). Lite's `list()` adds
one field core doesn't have: `decryptable: boolean` - core's key never
silently changes under a running process the way Lite's `IRIS_ENCRYPTION_KEY`
env var could across a redeploy, so this needs surfacing somewhere core never
had to.

`proxyOnly`/`agentReadable` *enforcement* (refusing a plaintext read, routing
through a broker proxy gateway) is explicitly out of scope here - that is
M2.6/M2.9's job. This ticket only stores and surfaces the flags correctly.

## Testing, in two layers (the ticket's acceptance criteria asks for both)

1. **Plain Node, fast.** `SecretStore` takes a minimal storage interface
   (`{ exec(query, ...bindings): { toArray(): T[] } }` - exactly what
   `ctx.storage.sql` already looks like), so a `node:sqlite`-backed fake
   storage (same pattern as `test/node-workspace.ts` already uses for files)
   exercises nearly everything: round trip, wrong key, key changed, tampered
   ciphertext, `list()` leaking nothing, name validation, `decryptable: false`
   flagging. Real SQL, real WebCrypto (Node has `crypto.subtle` natively) -
   no workerd needed for any of this.
2. **Real workerd, once.** The ticket's literal acceptance criteria says "a
   workerd test" - Node's SQLite and WebCrypto are close enough to prove the
   logic, but not proof the actual Durable Object wiring works. A new
   `iris-lite/test/workerd/` directory, mirroring `iris-runtime/test/workerd/`'s
   own precedent (its own `package.json` so `miniflare` stays out of the main
   package's lockfile, a `run.mjs` using `Miniflare` directly), proves a
   secret genuinely round-trips through a real `IrisWorkspace` object's SQLite
   storage inside actual workerd. Wired into the `iris-lite` CI job so it runs
   on every PR that touches `iris-lite/`.

## Phase 2: WebCrypto AES-GCM + name validation

- `src/secret-crypto.ts`: `importKey(base64Key)` - decodes and imports
  `IRIS_ENCRYPTION_KEY` once via `crypto.subtle.importKey("raw", ..., "AES-GCM")`;
  rejects anything that isn't exactly 32 bytes once base64-decoded, with a
  clear error (no passphrase KDF in v1, per the ticket's own suggested
  decision). `encrypt(key, name, plaintext)` - a fresh random 12-byte IV per
  write, the secret name as AES-GCM additional authenticated data (AAD) so a
  ciphertext cannot be moved to another name. `decrypt(key, name, iv,
  ciphertext)` - `undefined` on any failure (WebCrypto throws on a bad tag;
  caught and swallowed, matching core's fail-closed `get()`). `SECRET_NAME_RE`.
- Unwired on its own - nothing calls it yet. `docs-not-needed`/
  `changelog-not-needed`.

## Phase 3: `SecretStore` + wiring into `IrisWorkspace`

- `src/secret-store.ts`: the `secrets` table, the class itself, built on
  phase 2's crypto helpers.
- `IrisWorkspace` composes it (`readonly secrets = new SecretStore(...)`) and
  exposes thin top-level methods (`setSecret`/`getSecret`/`listSecrets`/
  `deleteSecret`), matching the existing `getSetting`/`setSetting` and
  `readMemory`/`writeMemory` style rather than nested RPC property access.
- Tests: the `node:sqlite`-backed fake storage covers round trip, wrong key,
  key changed, tampered ciphertext, `list()` leaking nothing, name
  validation, `decryptable: false`. `CHANGELOG.md`/`docs/iris-lite.md`
  updated here - this is where the behavior actually goes live.

## Phase 4: the real workerd test

- `iris-lite/test/workerd/`: its own `package.json` (a `miniflare`
  devDependency, its own lockfile), a `run.mjs` that bundles a small entry
  importing the real `IrisWorkspace` with esbuild, spins up a `Miniflare`
  instance with a Durable Object binding and `nodejs_compat`, and proves a
  secret set through `setSecret` comes back unchanged through `getSecret` -
  in a real Durable Object's SQLite storage, not the Node simulation.
- Wired into `.github/workflows/ci.yml`'s `iris-lite` job as a step after
  `npm test`.

## Flagged, not fixed here

`iris-lite/package.json` currently depends on `@irisworks/iris-runtime`
(added by other work, for `DEFAULT_MAX_UPLOAD_BYTES`/`SESSION_USER_ID_RE`).
`npm audit` already shows 8 vulnerabilities (4 critical) from that package's
own dependency on `@earendil-works/pi-coding-agent` - the exact problem M1.5
found and avoided by mirroring `secretMatches` locally instead of depending
on the package. This ticket does not touch that dependency and does not add
a new one (WebCrypto AES-GCM is native to both workerd and Node), but the
existing regression is worth fixing separately.
