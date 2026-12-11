import type { Env } from "./env";

// Placeholder classes so wrangler's Durable Object bindings resolve.
// Phases 3 and 4 of M1.4 fill these in with the real behaviour.
export class IrisChannel {}
export class IrisWorkspace {}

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
