import { describe, expect, it } from "vitest";
import { errorResponse, requestId } from "../src/errors";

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
