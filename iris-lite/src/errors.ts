const REQUEST_ID_HEADER = "X-Iris-Request-Id";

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
