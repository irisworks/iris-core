import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/router";

const env = { IRIS_API_TOKEN: "s3cret" } as Env;

describe("iris-lite router", () => {
	it("answers GET /health without a token, reporting whether one is configured", async () => {
		const configured = await worker.fetch(new Request("https://example.com/health"), env);
		expect(configured.status).toBe(200);
		expect(await configured.json()).toEqual({ ok: true, configured: true });

		const unconfigured = await worker.fetch(
			new Request("https://example.com/health"),
			{ IRIS_API_TOKEN: "" } as Env,
		);
		expect(unconfigured.status).toBe(200);
		expect(await unconfigured.json()).toEqual({ ok: true, configured: false });
	});

	it("answers an unknown path with the shared JSON 404 once authorized", async () => {
		const request = new Request("https://example.com/no-such-route", {
			headers: { Authorization: "Bearer s3cret" },
		});
		const response = await worker.fetch(request, env);
		expect(response.status).toBe(404);
		expect((await response.json()) as { error: { code: string } }).toMatchObject({
			error: { code: "not_found" },
		});
	});

	it("turns a thrown error into the shared JSON 500 instead of crashing", async () => {
		const badRequest = { headers: new Headers(), url: "not a url" } as Request;
		const response = await worker.fetch(badRequest, env);
		expect(response.status).toBe(500);
	});

	it("echoes the caller's request id on a success response, not only on errors", async () => {
		const response = await worker.fetch(
			new Request("https://example.com/health", { headers: { "X-Iris-Request-Id": "abc-123" } }),
			env,
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("X-Iris-Request-Id")).toBe("abc-123");
	});

	it("makes one request id per request and shows the same one in the header and the error body", async () => {
		const uuid = vi.spyOn(crypto, "randomUUID");
		const response = await worker.fetch(new Request("https://example.com/sessions"), env);
		const body = (await response.json()) as { requestId: string };
		expect(response.status).toBe(401);
		expect(uuid).toHaveBeenCalledTimes(1);
		expect(response.headers.get("X-Iris-Request-Id")).toBe(body.requestId);
		uuid.mockRestore();
	});

	it("keeps the detail of an internal error out of the response and writes it to the log", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const broken = {
			get IRIS_API_TOKEN(): string {
				throw new Error("internal detail: db password=hunter2");
			},
		} as unknown as Env;
		const response = await worker.fetch(
			new Request("https://example.com/sessions", { headers: { "X-Iris-Request-Id": "req-9" } }),
			broken,
		);
		const body = await response.json();
		expect(response.status).toBe(500);
		expect(JSON.stringify(body)).not.toContain("hunter2");
		expect(body).toEqual({ error: { code: "internal_error", message: "internal error" }, requestId: "req-9" });
		expect(response.headers.get("X-Iris-Request-Id")).toBe("req-9");
		expect(log).toHaveBeenCalledTimes(1);
		expect(String(log.mock.calls[0][0])).toContain("req-9");
		expect(String((log.mock.calls[0][1] as Error).message)).toContain("hunter2");
		log.mockRestore();
	});
});
