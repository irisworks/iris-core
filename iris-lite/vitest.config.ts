import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: {
		alias: { "cloudflare:workers": fileURLToPath(new URL("./test/cloudflare-workers-stub.ts", import.meta.url)) },
	},
	test: {
		include: ["test/**/*.test.ts"],
		// Processed by vite so the alias above reaches its "cloudflare:workers" import.
		server: { deps: { inline: ["@cloudflare/computer"] } },
	},
});
