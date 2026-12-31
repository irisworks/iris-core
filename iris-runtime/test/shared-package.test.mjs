// @irisworks/iris-shared (issue #353): the exposed subpaths, installable without the engine.
// Builds the package into a throwaway project and uses it the way a consumer would.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSharedPackage } from "../scripts/build-shared-package.mjs";

const runtimePkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8"));
const subpaths = Object.keys(runtimePkg.exports).filter((k) => k !== "." && k !== "./package.json");

const project = mkdtempSync(join(tmpdir(), "iris-shared-consumer-"));
after(() => rmSync(project, { recursive: true, force: true }));
const installed = join(project, "node_modules", "@irisworks", "iris-shared");
mkdirSync(installed, { recursive: true });
writeFileSync(join(project, "package.json"), JSON.stringify({ private: true, type: "module" }));
buildSharedPackage(installed);

test("manifest: no dependencies, the runtime's version, every subpath and no root", () => {
	const manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf-8"));
	assert.deepEqual(Object.keys(manifest).filter((k) => /dependencies/i.test(k)), []);
	assert.equal(manifest.version, runtimePkg.version);
	assert.deepEqual(Object.keys(manifest.exports).sort(), [...subpaths, "./package.json"].sort());
});

test("every subpath loads and exports the same names as the runtime's", async () => {
	const script = `const out = {};
for (const s of ${JSON.stringify(subpaths)}) out[s] = Object.keys(await import("@irisworks/iris-shared/" + s.slice(2)));
console.log(JSON.stringify(out));`;
	const loaded = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: project, encoding: "utf-8" }));
	for (const sub of subpaths) {
		assert.deepEqual(loaded[sub], Object.keys(await import(`@irisworks/iris-runtime/${sub.slice(2)}`)), sub);
	}
});

test("types check on their own: no engine, Pi or Node types, no skipLibCheck", () => {
	const imports = subpaths.map((s, i) => `import * as m${i} from "@irisworks/iris-shared/${s.slice(2)}";\nexport const v${i} = m${i};`);
	writeFileSync(join(project, "consumer.ts"), imports.join("\n"));
	const compilerOptions = { target: "ES2022", lib: ["ES2022"], module: "Node16", moduleResolution: "Node16", strict: true, noEmit: true, skipLibCheck: false, types: [] };
	writeFileSync(join(project, "tsconfig.json"), JSON.stringify({ compilerOptions, files: ["consumer.ts"] }));
	const tsc = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));
	const r = spawnSync(process.execPath, [tsc, "-p", project], { encoding: "utf-8" });
	assert.equal(r.status, 0, r.stdout + r.stderr);
});
