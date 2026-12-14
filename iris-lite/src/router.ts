import { authorize } from "./auth";
import type { Env } from "./env";
import { errorResponse, requestId, withRequestId } from "./errors";

// Kept separate from index.ts so it can be tested in plain Node/vitest,
// without pulling in the Durable Object classes (and "cloudflare:workers",
// which only exists in the real Workers runtime).
export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		// One id per request, made here and echoed on every response, success or error.
		const id = requestId(request);
		return withRequestId(await handle(request, env, id), id);
	},
};

async function handle(request: Request, env: Env, id: string): Promise<Response> {
	try {
		const unauthorized = authorize(request, env, id);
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
		// The caller gets a generic message and the id; the detail goes to the Worker's logs.
		console.error(`[${id}] unhandled error`, error);
		return errorResponse(500, "internal_error", "internal error", id);
	}
}
