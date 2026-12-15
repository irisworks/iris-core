import type { Env } from "./env";
import { errorResponse, requestId } from "./errors";
import { secretMatches } from "./secret-matches";

// Open regardless of auth state. /telegram/webhook is checked by its own handler: Telegram cannot send a
// bearer token, so the handler requires the webhook secret header (and answers only POST).
const OPEN_PATHS = new Set(["/health", "/telegram/webhook"]);

const BEARER_RE = /^Bearer\s+(.+)$/i;

/** The bearer-token gate, checked before any route handler. `null` means the request may proceed. */
export function authorize(request: Request, env: Env, id: string = requestId(request)): Response | null {
	const { pathname } = new URL(request.url);
	if (OPEN_PATHS.has(pathname)) return null;

	if (!env.IRIS_API_TOKEN) {
		return errorResponse(503, "not_configured", "IRIS_API_TOKEN is not set", id);
	}

	const match = BEARER_RE.exec(request.headers.get("Authorization") ?? "");
	if (!match || !secretMatches(match[1], env.IRIS_API_TOKEN)) {
		return errorResponse(401, "unauthorized", "missing or invalid bearer token", id);
	}

	return null;
}
