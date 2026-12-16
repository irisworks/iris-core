// run_code against a real Worker Loader in workerd: the script's value, console output, a thrown error, a
// runaway loop, and what the script cannot reach (this Worker's secrets, the network).
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const here = fileURLToPath(new URL(".", import.meta.url));
const SECRET = "super-secret-encryption-key-value";

describe("run_code, in workerd", () => {
	let mf: Miniflare;

	beforeAll(async () => {
		const built = await esbuild.build({
			entryPoints: [`${here}entry-run-code.ts`],
			bundle: true,
			write: false,
			format: "esm",
			platform: "browser",
			conditions: ["workerd", "worker"],
			external: ["cloudflare:*", "node:*"],
		});
		mf = new Miniflare({
			modules: [{ type: "ESModule", path: "run-code.mjs", contents: built.outputFiles[0].text }],
			compatibilityDate: "2026-08-06",
			compatibilityFlags: ["nodejs_compat"],
			durableObjects: { BOX: { className: "CodeBox", useSQLite: true } },
			workerLoaders: { LOADER: {} },
			bindings: { IRIS_ENCRYPTION_KEY: SECRET },
		});
	});
	afterAll(() => mf?.dispose());

	async function run(args: { code: string; input?: unknown; timeoutSeconds?: number }) {
		const response = await mf.dispatchFetch("http://localhost/", { method: "POST", body: JSON.stringify(args) });
		const body = (await response.json()) as { text: string; isError: boolean };
		expect(response.status, JSON.stringify(body)).toBe(200);
		return body;
	}

	it("returns the value the default export returns, given the input", async () => {
		const out = await run({ code: "export default (input) => input.a + input.b;", input: { a: 2, b: 3 } });
		expect(out.isError, out.text).toBe(false);
		expect(out.text).toContain("Result:\n5");
	});

	it("returns console.log output as stdout", async () => {
		const out = await run({ code: 'export default () => { console.log("hello from the script"); return null; };' });
		expect(out.isError, out.text).toBe(false);
		expect(out.text).toContain("hello from the script");
	});

	it("reports a thrown error", async () => {
		const out = await run({ code: 'export default () => { throw new Error("boom"); };' });
		expect(out.isError).toBe(true);
		expect(out.text).toContain("boom");
	});

	// A script that never finishes but yields is stopped by the timeout. A synchronous `for (;;) {}` is stopped by
	// the CPU limit the backend sets to the same value, which Miniflare does not enforce (the loop would block
	// workerd's one thread and hang every test), so that case is not run here.
	it("cuts off a script that never finishes at the timeout", async () => {
		const started = Date.now();
		const out = await run({ code: "export default async () => { for (;;) await new Promise((r) => setTimeout(r, 10)); };", timeoutSeconds: 1 });
		expect(out.isError, out.text).toBe(true);
		expect(out.text).not.toContain("Status: completed");
		expect(Date.now() - started).toBeLessThan(25_000);
	});

	it("cannot read the Worker's secrets or reach the network", async () => {
		const out = await run({
			code: `export default async () => {
				const env = typeof process !== "undefined" ? JSON.stringify(process.env ?? {}) : "";
				const network = await fetch("https://example.com/").then(() => "reached", () => "blocked");
				return { env, network, globals: Object.keys(globalThis).filter((k) => /IRIS|KEY|SECRET/i.test(k)) };
			};`,
		});
		expect(out.isError, out.text).toBe(false);
		expect(out.text).not.toContain(SECRET);
		expect(out.text).toContain('"network": "blocked"');
		expect(out.text).toContain('"globals": []');
	});
});
