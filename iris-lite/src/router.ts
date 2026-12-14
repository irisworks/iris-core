import type { Env } from "./env";

// Kept separate from index.ts so it can be tested in plain Node/vitest,
// without pulling in the Durable Object classes (and "cloudflare:workers",
// which only exists in the real Workers runtime).
export default {
	async fetch(request: Request, _env: Env): Promise<Response> {
		try {
			const { pathname } = new URL(request.url);
			switch (pathname) {
				// Routes get added by later tickets (M1.5 auth/health, M1.8 sessions, ...).
				default:
					return Response.json({ error: "not found" }, { status: 404 });
			}
		} catch (error) {
			return Response.json(
				{ error: error instanceof Error ? error.message : String(error) },
				{ status: 500 },
			);
		}
	},
};
