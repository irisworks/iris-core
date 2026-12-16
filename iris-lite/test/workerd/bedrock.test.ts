// Proves the Bedrock Converse lane can execute in workerd without importing
// pi-ai's Node-only AWS SDK adapter. Ported from the old run-bedrock.mjs script.
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { Miniflare } from "miniflare";
import { afterEach, describe, expect, it } from "vitest";

const here = fileURLToPath(new URL(".", import.meta.url));

describe("Bedrock Converse lane, in workerd", () => {
	let mf: Miniflare;
	afterEach(() => mf?.dispose());

	it("sends the request through fetch and maps the response", async () => {
		const built = await esbuild.build({
			entryPoints: [`${here}entry-bedrock.ts`],
			bundle: true,
			write: false,
			format: "esm",
			platform: "browser",
			conditions: ["workerd", "worker"],
			external: ["cloudflare:*", "node:*"],
		});
		mf = new Miniflare({
			modules: [{ type: "ESModule", path: "bedrock.mjs", contents: built.outputFiles[0].text }],
			compatibilityDate: "2026-08-06",
			compatibilityFlags: ["nodejs_compat"],
		});

		const response = await mf.dispatchFetch("http://localhost/");
		const body = (await response.json()) as Record<string, unknown>;
		expect(response.status, JSON.stringify(body)).toBe(200);
		expect(body.requestUrl).toBe("https://bedrock-runtime.us-west-2.amazonaws.com/model/us.anthropic.claude-sonnet-4-6/converse");
		expect(body.bearerAuth).toBe(true);
		expect(body.stopReason).toBe("stop");
		expect(body.text).toEqual([{ type: "text", text: "Bedrock lane works in workerd." }]);
	});
});
