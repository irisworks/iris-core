// The sessions API's contract: status codes, the shared error shape, and the
// request id echo - written against a plain `callRoute` function, not
// against Lite's own internals, so the same checks can later run against
// core's equivalent routes too (control-plane parity, M4).
import { expect } from "vitest";

export type CallRoute = (path: string, init?: RequestInit) => Promise<Response>;

const JSON_HEADERS = { "Content-Type": "application/json" };

export async function checkSessionsContract(callRoute: CallRoute): Promise<void> {
	// Every error uses the shared shape: { error: { code, message }, requestId }.
	const notFound = await callRoute("/sessions/does-not-exist", { headers: JSON_HEADERS });
	expect(notFound.status).toBe(404);
	const notFoundBody = (await notFound.json()) as { error: { code: string; message: string }; requestId: string };
	expect(notFoundBody.error).toEqual({ code: "not_found", message: expect.any(String) });
	expect(notFoundBody.requestId).toEqual(expect.any(String));

	// The request id is echoed both in the body and as a response header, on an error -
	expect(notFound.headers.get("X-Iris-Request-Id")).toBe(notFoundBody.requestId);

	// - and on a success.
	const givenId = "contract-test-id-1";
	const created = await callRoute("/sessions", {
		method: "POST",
		headers: { ...JSON_HEADERS, "X-Iris-Request-Id": givenId },
		body: JSON.stringify({}),
	});
	expect(created.status).toBe(201);
	expect(created.headers.get("X-Iris-Request-Id")).toBe(givenId);
	const { id } = (await created.json()) as { id: string };
	expect(id).toEqual(expect.any(String));

	const fetched = await callRoute(`/sessions/${id}`, { headers: JSON_HEADERS });
	expect(fetched.status).toBe(200);
	const session = await fetched.json();
	expect(session).toMatchObject({ id, status: "active", transport: "api" });

	const patched = await callRoute(`/sessions/${id}`, {
		method: "PATCH",
		headers: JSON_HEADERS,
		body: JSON.stringify({ title: "a contract test session" }),
	});
	expect(patched.status).toBe(200);
	expect((await patched.json()).title).toBe("a contract test session");

	const listed = await callRoute("/sessions", { headers: JSON_HEADERS });
	expect(listed.status).toBe(200);
	const { sessions } = (await listed.json()) as { sessions: Array<{ id: string }> };
	expect(sessions.some((s) => s.id === id)).toBe(true);

	const deleted = await callRoute(`/sessions/${id}`, { method: "DELETE", headers: JSON_HEADERS });
	expect(deleted.status).toBe(200);

	const goneCheck = await callRoute(`/sessions/${id}`, { headers: JSON_HEADERS });
	expect(goneCheck.status).toBe(404);
}
