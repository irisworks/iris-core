import { describe, expect, it } from "vitest";
import { errorResponse, requestId, withRequestId } from "../../src/http/errors";

describe("requestId", () => {
	it("echoes the caller's X-Iris-Request-Id when sent", () => {
		const request = new Request("https://example.com", {
			headers: { "X-Iris-Request-Id": "abc-123" },
		});
		expect(requestId(request)).toBe("abc-123");
	});

	it("ignores a caller id that is too long or has characters other than letters, digits, _ and -", () => {
		for (const bad of ["x".repeat(65), '{"a":1}', "a b", "line\tbreak", "a/b"]) {
			const request = new Request("https://example.com", { headers: { "X-Iris-Request-Id": bad } });
			expect(requestId(request)).toMatch(/^[0-9a-f-]{36}$/);
		}
		const longest = new Request("https://example.com", { headers: { "X-Iris-Request-Id": "x".repeat(64) } });
		expect(requestId(longest)).toBe("x".repeat(64));
	});

	it("generates a fresh id when the caller sent none", () => {
		const request = new Request("https://example.com");
		expect(requestId(request)).toMatch(/^[0-9a-f-]{36}$/);
	});
});

describe("errorResponse", () => {
	it("builds the shared error shape and echoes the request id header", async () => {
		const response = errorResponse(401, "unauthorized", "no token", "abc-123");
		expect(response.status).toBe(401);
		expect(response.headers.get("X-Iris-Request-Id")).toBe("abc-123");
		expect(await response.json()).toEqual({
			error: { code: "unauthorized", message: "no token" },
			requestId: "abc-123",
		});
	});
});

describe("withRequestId", () => {
	it("sets the request id header and leaves status and body alone", async () => {
		const response = withRequestId(Response.json({ ok: true }, { status: 201 }), "abc-123");
		expect(response.status).toBe(201);
		expect(response.headers.get("X-Iris-Request-Id")).toBe("abc-123");
		expect(await response.json()).toEqual({ ok: true });
	});

	it("works on a response whose headers cannot be changed", () => {
		const immutable = Response.redirect("https://example.com/next", 302);
		expect(() => immutable.headers.set("X", "1")).toThrow();
		const response = withRequestId(immutable, "abc-123");
		expect(response.status).toBe(302);
		expect(response.headers.get("X-Iris-Request-Id")).toBe("abc-123");
	});

	it("returns a WebSocket upgrade (101) untouched, since it cannot be rebuilt", () => {
		const upgrade = { status: 101, headers: new Headers(), body: null } as unknown as Response;
		expect(withRequestId(upgrade, "abc-123")).toBe(upgrade);
	});
});
