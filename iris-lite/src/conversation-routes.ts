import type { Env } from "./env";
import { errorResponse } from "./errors";
import { DEFAULT_MESSAGE_TIMEOUT_MS } from "./messages";

export const MESSAGE_PATH = /^\/sessions\/([\w-]{1,128})\/message$/;
export const OPERATION_PATH = /^\/sessions\/([\w-]{1,128})\/operations\/([\w-]{1,128})$/;

/**
 * POST /sessions/:id/message. `operationId` is `requestId` (the caller's
 * X-Iris-Request-Id) - Pi's own idempotency key, so a retried request id
 * never runs twice. Sync (default): waits for the answer, 504 on timeout,
 * like core; the run itself keeps going in the background even if the
 * wait times out, readable later through the operations route.
 */
export async function postMessage(request: Request, env: Env, requestId: string, sessionId: string): Promise<Response> {
	if (request.method !== "POST") return errorResponse(405, "method_not_allowed", "use POST", requestId);

	let body: { text?: string; wait?: boolean };
	try {
		const text = await request.text();
		body = text ? (JSON.parse(text) as typeof body) : {};
	} catch {
		return errorResponse(400, "bad_request", "invalid JSON body", requestId);
	}
	if (!body.text) return errorResponse(400, "bad_request", "text is required", requestId);

	const channel = env.IRIS_CHANNEL.getByName(sessionId);
	// accepted is false when this operation id was already submitted - a retry, not a new run either way.
	await channel.submitMessage(body.text, requestId);

	if (body.wait === false) return Response.json({ operationId: requestId }, { status: 202 });

	try {
		const result = await channel.waitForMessage(requestId, DEFAULT_MESSAGE_TIMEOUT_MS);
		return Response.json({ text: result.text, sessionId, status: result.status, reason: result.reason });
	} catch {
		// The wait's AbortSignal fired - the run is still going, not failed.
		return errorResponse(504, "timeout", "session message timed out", requestId);
	}
}

/** GET /sessions/:id/operations/:opId - a non-blocking peek, for async mode's result. */
export async function getOperation(request: Request, env: Env, requestId: string, sessionId: string, operationId: string): Promise<Response> {
	if (request.method !== "GET") return errorResponse(405, "method_not_allowed", "use GET", requestId);
	const status = await env.IRIS_CHANNEL.getByName(sessionId).getOperation(operationId);
	return Response.json(status);
}
