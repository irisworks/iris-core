import type { Env } from "./env";
import { errorResponse, requestId } from "./errors";
import { secretMatches } from "./secret-matches";

// Open regardless of auth state. /telegram/webhook gets its own secret-header
// check in M2.5 - carved out here so that ticket doesn't have to touch this gate.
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
