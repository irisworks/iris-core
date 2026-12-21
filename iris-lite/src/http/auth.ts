import type { Env } from "../env";
import { errorResponse, requestId } from "./errors";
import { secretMatches } from "../secrets/secret-matches";

// Open regardless of auth state. /telegram/webhook is checked by its own handler: Telegram cannot send a
// bearer token, so the handler requires the webhook secret header (and answers only POST).
// /setup is static markup with no secrets in it - the API calls it makes from
// the browser (POST /telegram/claim, GET /setup/status) still go through this
// same gate, with the user pasting their own token into the page's form.
const OPEN_PATHS = new Set(["/health", "/telegram/webhook", "/setup"]);

// Case-sensitive on purpose (IRIS-309): a lowercase "bearer" is refused even with the right
// token, by design - stricter than the Authorization header spec allows.
const BEARER_RE = /^Bearer\s+(.+)$/;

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
