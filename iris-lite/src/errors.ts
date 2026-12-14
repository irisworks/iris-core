export const REQUEST_ID_HEADER = "X-Iris-Request-Id";

/** The request id a caller sent, or a fresh one. Every response echoes it back. */
export function requestId(request: Request): string {
	return request.headers.get(REQUEST_ID_HEADER) || crypto.randomUUID();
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
	const out = new Response(response.body, response);
	out.headers.set(REQUEST_ID_HEADER, id);
	return out;
}
