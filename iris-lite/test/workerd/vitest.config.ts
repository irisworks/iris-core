import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["*.test.ts"],
		// Each test boots a real Miniflare instance (and the first one in a run
		// also bundles the Worker with esbuild) - slower than a plain unit test's
		// default 5s.
		testTimeout: 30_000,
	},
});
