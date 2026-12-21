import { describe, expect, it } from "vitest";
import { authorize } from "../../src/http/auth";
import type { Env } from "../../src/env";

const env = { IRIS_API_TOKEN: "s3cret-token" } as Env;
const noTokenEnv = { IRIS_API_TOKEN: "" } as Env;

function request(path: string, token?: string): Request {
	const headers: Record<string, string> = {};
	if (token) headers.Authorization = `Bearer ${token}`;
	return new Request(`https://example.com${path}`, { headers });
}

describe("authorize", () => {
	it("rejects a missing token with 401", () => {
		const response = authorize(request("/sessions"), env);
		expect(response?.status).toBe(401);
	});

	it("rejects a wrong token of the same length with 401", () => {
		const response = authorize(request("/sessions", "x3cret-token"), env);
		expect(response?.status).toBe(401);
	});

	it("rejects a wrong token of a different length with 401, same as same-length - no short-circuit on length", () => {
		const response = authorize(request("/sessions", "short"), env);
		expect(response?.status).toBe(401);
	});

	it("lets the right token through", () => {
		const response = authorize(request("/sessions", "s3cret-token"), env);
		expect(response).toBeNull();
	});

	it("rejects a lowercase or mixed-case bearer scheme with the right token, by design (IRIS-309)", () => {
		const lowercase = new Request("https://example.com/sessions", { headers: { Authorization: "bearer s3cret-token" } });
		expect(authorize(lowercase, env)?.status).toBe(401);
		const mixedCase = new Request("https://example.com/sessions", { headers: { Authorization: "BEARER s3cret-token" } });
		expect(authorize(mixedCase, env)?.status).toBe(401);
	});

	it("answers 503 on a protected route when IRIS_API_TOKEN is not configured", () => {
		const response = authorize(request("/sessions"), noTokenEnv);
		expect(response?.status).toBe(503);
	});

	it("leaves /health open regardless of token state", () => {
		expect(authorize(request("/health"), env)).toBeNull();
		expect(authorize(request("/health"), noTokenEnv)).toBeNull();
	});

	it("leaves /telegram/webhook open for M2.5's own secret-header check", () => {
		expect(authorize(request("/telegram/webhook"), env)).toBeNull();
	});

	it("leaves /setup open - it's static markup with no secrets; the API calls it makes still go through this gate", () => {
		expect(authorize(request("/setup"), env)).toBeNull();
	});

	it("uses the request id it is given in the error it returns", () => {
		const response = authorize(request("/sessions"), env, "given-id");
		expect(response?.headers.get("X-Iris-Request-Id")).toBe("given-id");
	});
});
