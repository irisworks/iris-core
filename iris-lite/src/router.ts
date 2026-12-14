import { authorize } from "./auth";
import type { Env } from "./env";
import { errorResponse, requestId } from "./errors";

// Kept separate from index.ts so it can be tested in plain Node/vitest,
// without pulling in the Durable Object classes (and "cloudflare:workers",
// which only exists in the real Workers runtime).
export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		let id = crypto.randomUUID();
		try {
			id = requestId(request);
			const unauthorized = authorize(request, env);
			if (unauthorized) return unauthorized;

			const { pathname } = new URL(request.url);
			switch (pathname) {
				case "/health":
					return Response.json({ ok: true, configured: Boolean(env.IRIS_API_TOKEN) });
				// Routes get added by later tickets (M1.8 sessions, M2.5 Telegram, ...).
				default:
					return errorResponse(404, "not_found", "not found", id);
			}
		} catch (error) {
			return errorResponse(
				500,
				"internal_error",
				error instanceof Error ? error.message : String(error),
				id,
			);
		}
	},
};
