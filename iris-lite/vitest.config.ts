import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: {
		alias: { "cloudflare:workers": fileURLToPath(new URL("./test/cloudflare-workers-stub.ts", import.meta.url)) },
	},
	test: {
		include: ["test/**/*.test.ts"],
		// test/workerd/ is its own isolated package (own vitest, own lockfile) so
		// esbuild/Miniflare stay out of this package's dependency tree - run with
		// `cd test/workerd && npm test`, not from here.
		exclude: ["test/workerd/**", "**/node_modules/**"],
		// Processed by vite so the alias above reaches its "cloudflare:workers" import.
		server: { deps: { inline: ["@cloudflare/computer"] } },
	},
});
