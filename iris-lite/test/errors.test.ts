import { describe, expect, it } from "vitest";
import { errorResponse, requestId, withRequestId } from "../src/errors";

describe("requestId", () => {
	it("echoes the caller's X-Iris-Request-Id when sent", () => {
		const request = new Request("https://example.com", {
			headers: { "X-Iris-Request-Id": "abc-123" },
		});
		expect(requestId(request)).toBe("abc-123");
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
});
