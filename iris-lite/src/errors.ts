export const REQUEST_ID_HEADER = "X-Iris-Request-Id";

// A caller's id is echoed in responses and written to logs, so only a short, plain one is accepted.
const SAFE_ID = /^[\w-]{1,64}$/;

/** The request id a caller sent (if it is short and plain), or a fresh one. Every response echoes it back. */
export function requestId(request: Request): string {
	const sent = request.headers.get(REQUEST_ID_HEADER);
	return sent && SAFE_ID.test(sent) ? sent : crypto.randomUUID();
}

/** The one JSON error shape every route uses: `{ error: { code, message }, requestId }`. */
export function errorResponse(status: number, code: string, message: string, id: string): Response {
	return Response.json(
		{ error: { code, message }, requestId: id },
		{ status, headers: { [REQUEST_ID_HEADER]: id } },
	);
}

/** The same response with `X-Iris-Request-Id` set. Copies it, so a response with immutable headers (one from a Durable Object stub) works too. */
export function withRequestId(response: Response, id: string): Response {
	// shortcut: a WebSocket upgrade (101) cannot be rebuilt and is returned as is, without the header; revisit if a route upgrades.
	if (response.status === 101) return response;
	const out = new Response(response.body, response);
	out.headers.set(REQUEST_ID_HEADER, id);
	return out;
}
