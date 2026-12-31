#!/usr/bin/env node
// Builds @irisworks/iris-shared: the Worker-safe helpers behind this package's `exports`
// subpaths, without the engine or any dependency (issue #353).
//
//   npm run build && npm run build:shared     # writes iris-runtime/dist-shared/
//
// Everything comes from package.json's `exports`: each subpath's compiled .js and .d.ts,
// plus the files they import. A file that imports anything else fails the build.

import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const RUNTIME_DIR = fileURLToPath(new URL("../", import.meta.url));

/** Node built-ins that work in Workers under `nodejs_compat`. */
const ALLOWED_BARE = new Set(["node:crypto", "node:buffer"]);
const IMPORT_RE = /(?:^|[\n;])\s*(?:import|export)\s[^"'`]*?from\s*["']([^"']+)["']|(?:^|[\n;])\s*import\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;

/** Every file `entry` (a compiled .js or .d.ts) reaches, and each import Workers cannot run. */
export function walkImports(entry) {
	const files = new Set();
	const violations = [];
	const walk = (file, via) => {
		if (files.has(file)) return;
		files.add(file);
		for (const m of readFileSync(file, "utf-8").matchAll(IMPORT_RE)) {
			const spec = m[1] ?? m[2] ?? m[3];
			if (spec.startsWith(".")) {
				const target = resolve(dirname(file), spec);
				const next = file.endsWith(".d.ts") ? target.replace(/\.js$/, ".d.ts") : target;
				if (existsSync(next)) walk(next, `${via} -> ${spec}`);
				else violations.push(`${via} -> ${spec} (missing file)`);
			} else if (!ALLOWED_BARE.has(spec)) {
				violations.push(`${via} -> ${spec}`);
			}
		}
	};
	walk(entry, relative(RUNTIME_DIR, entry));
	return { files, violations };
}

const README = `# @irisworks/iris-shared

Small pure helpers from [Iris](https://github.com/irisworks/iris-core) that run on Node and in
Cloudflare Workers. No dependencies.

\`\`\`ts
import { redactKnownSecrets } from "@irisworks/iris-shared/redact";
\`\`\`

These are the same files as the subpaths of \`@irisworks/iris-runtime\`, published at the same
version without the engine. Use one package or the other in a project, not both. See
[Runtime helper subpaths](https://github.com/irisworks/iris-core/blob/main/docs/runtime-subpaths.md).
`;

/** Writes the package to `outDir` and returns its manifest. Needs `npm run build` first. */
export function buildSharedPackage(outDir) {
	const pkg = JSON.parse(readFileSync(join(RUNTIME_DIR, "package.json"), "utf-8"));
	const { ".": _root, ...subpaths } = pkg.exports; // the root is the whole engine

	const files = new Set();
	const violations = [];
	for (const [subpath, target] of Object.entries(subpaths)) {
		if (subpath === "./package.json") continue;
		for (const path of [target.default, target.types]) {
			const result = walkImports(join(RUNTIME_DIR, path));
			for (const file of result.files) files.add(file);
			violations.push(...result.violations);
		}
	}
	if (violations.length > 0) {
		throw new Error(`exposed files import something @irisworks/iris-shared cannot ship:\n  ${violations.join("\n  ")}`);
	}

	rmSync(join(outDir, "dist"), { recursive: true, force: true });
	for (const file of files) {
		const dest = join(outDir, relative(RUNTIME_DIR, file));
		mkdirSync(dirname(dest), { recursive: true });
		copyFileSync(file, dest);
		copyFileSync(`${file}.map`, `${dest}.map`);
	}
	for (const name of ["LICENSE", "NOTICE"]) copyFileSync(join(RUNTIME_DIR, "..", name), join(outDir, name));
	writeFileSync(join(outDir, "README.md"), README);

	const manifest = {
		name: "@irisworks/iris-shared",
		version: pkg.version,
		description: "Small pure helpers from Iris that run on Node and in Cloudflare Workers, with no dependencies",
		type: "module",
		exports: subpaths,
		files: ["dist", "NOTICE"],
		publishConfig: pkg.publishConfig,
		author: pkg.author,
		license: pkg.license,
		repository: pkg.repository,
	};
	writeFileSync(join(outDir, "package.json"), `${JSON.stringify(manifest, null, "\t")}\n`);
	return manifest;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const outDir = join(RUNTIME_DIR, "dist-shared");
	const { name, version } = buildSharedPackage(outDir);
	console.log(`${name}@${version} written to ${outDir}`);
}
