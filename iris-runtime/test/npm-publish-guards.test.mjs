// scripts/check-npm-publish.sh: the offline guards in front of `npm publish`.
// Runs the real script against throwaway git repos.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// PROPOSED is set by the publish workflow during a rehearsal and would leak into these runs.
const { PROPOSED: _proposed, ...env } = process.env;

const script = fileURLToPath(new URL("../../scripts/check-npm-publish.sh", import.meta.url));

function git(cwd, ...args) {
	return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
}

/** A repo whose `main` has iris-runtime/package.json at 1.2.3. */
function makeRepo() {
	const dir = mkdtempSync(join(tmpdir(), "iris-npm-guards-"));
	git(dir, "init", "-q", "-b", "main");
	git(dir, "config", "user.email", "t@example.com");
	git(dir, "config", "user.name", "t");
	git(dir, "config", "tag.gpgsign", "false");
	git(dir, "config", "commit.gpgsign", "false");
	mkdirSync(join(dir, "iris-runtime"));
	writeFileSync(join(dir, "iris-runtime", "package.json"), JSON.stringify({ name: "@irisworks/iris-runtime", version: "1.2.3" }));
	git(dir, "add", ".");
	git(dir, "commit", "-q", "-m", "init");
	return dir;
}

function run(dir, tag, extraEnv = {}) {
	const r = spawnSync("bash", [script, tag], { cwd: dir, encoding: "utf-8", env: { ...env, MAIN_REF: "main", ...extraEnv } });
	return { ok: r.status === 0, out: `${r.stdout}${r.stderr}` };
}

test("a tag on main whose version matches package.json passes", () => {
	const dir = makeRepo();
	git(dir, "tag", "npm-v1.2.3");
	const r = run(dir, "npm-v1.2.3");
	assert.equal(r.ok, true, r.out);
});

test("anything that is not npm-vX.Y.Z is refused", () => {
	const dir = makeRepo();
	for (const tag of ["v1.2.3", "npm-1.2.3", "npm-v1.2", "npm-v1.2.3-beta", "npm-v1.2.3.4", "xnpm-v1.2.3", "npm-v1.2.3; echo hi", ""]) {
		const r = run(dir, tag);
		assert.equal(r.ok, false, `accepted '${tag}'`);
	}
});

test("a tag version that differs from package.json is refused", () => {
	const dir = makeRepo();
	git(dir, "tag", "npm-v1.2.4");
	const r = run(dir, "npm-v1.2.4");
	assert.equal(r.ok, false);
	assert.match(r.out, /bump the version/);
});

test("a tag that does not exist is refused", () => {
	const r = run(makeRepo(), "npm-v1.2.3");
	assert.equal(r.ok, false);
	assert.match(r.out, /does not exist/);
});

test("a tag on a commit that is not on main is refused", () => {
	const dir = makeRepo();
	git(dir, "checkout", "-q", "-b", "side");
	writeFileSync(join(dir, "iris-runtime", "package.json"), JSON.stringify({ name: "@irisworks/iris-runtime", version: "9.9.9" }));
	git(dir, "commit", "-q", "-am", "unreviewed bump");
	git(dir, "tag", "npm-v9.9.9");
	const r = run(dir, "npm-v9.9.9");
	assert.equal(r.ok, false);
	assert.match(r.out, /not on main/);
});

test("a proposed tag (dry-run rehearsal) need not exist, but format and version still must match", () => {
	const dir = makeRepo();
	assert.equal(run(dir, "npm-v1.2.3", { PROPOSED: "1" }).ok, true);
	assert.equal(run(dir, "npm-v1.2.4", { PROPOSED: "1" }).ok, false, "version mismatch");
	assert.equal(run(dir, "v1.2.3", { PROPOSED: "1" }).ok, false, "wrong format");
	assert.equal(run(dir, "npm-v1.2.3").ok, false, "without PROPOSED a missing tag is refused");
});
