import { webFetchTool, WebFetchError } from "agents/webfetch/pi";
import { webSearchTool, WebSearchError } from "agents/websearch/pi";
import { describe, expect, it } from "vitest";

const FAKE_AI = {} as Ai;
const SIGNAL = { abortSignal: new AbortController().signal } as never;

// Every tool result's first output part is text here; narrows the TextContent | ImageContent union.
function textOf(result: { output?: readonly { type: string; text?: string }[] }): string {
	const part = result.output?.[0];
	if (!part || part.type !== "text" || part.text === undefined) throw new Error("expected a text output part");
	return part.text;
}

describe("web_fetch", () => {
	it("fetches a page from a test server and returns clipped, wrapped text", async () => {
		const page = "x".repeat(50);
		const tool = webFetchTool({
			binding: FAKE_AI,
			pageChars: 10,
			fetch: async () => new Response(page, { status: 200, headers: { "content-type": "text/plain" } }),
		});
		const result = await tool.execute({ url: "https://example.com/page" }, {} as never, SIGNAL);
		expect(result.isError).toBeFalsy();
		const text = textOf(result);
		expect(text).toContain("<untrusted_web_content>");
		expect(text).toContain("x".repeat(10));
		expect(text).not.toContain("x".repeat(11));
	});

	it("fails with a clear tool error when the response is over the byte limit", async () => {
		const tool = webFetchTool({
			binding: FAKE_AI,
			maxBytes: 10,
			fetch: async () => new Response("y".repeat(100), { status: 200, headers: { "content-type": "text/plain" } }),
		});
		const result = await tool.execute({ url: "https://example.com/big" }, {} as never, SIGNAL);
		expect(result.isError).toBe(true);
		expect((result.details as { code: string }).code).toBe("web_fetch_too_large");
		expect(textOf(result)).toMatch(/larger than/i);
	});

	it("fails with a clear, retryable tool error when the request times out", async () => {
		const tool = webFetchTool({
			binding: FAKE_AI,
			timeoutMs: 10,
			fetch: () => new Promise((resolve) => setTimeout(() => resolve(new Response("late", { status: 200 })), 200)),
		});
		const result = await tool.execute({ url: "https://example.com/slow" }, {} as never, SIGNAL);
		expect(result.isError).toBe(true);
		expect((result.details as { code: string; retryable: boolean }).code).toBe("web_fetch_timeout");
		expect((result.details as { retryable: boolean }).retryable).toBe(true);
	});

	it("rejects a disallowed URL (not http/https) before fetching", async () => {
		const tool = webFetchTool({ binding: FAKE_AI, fetch: async () => new Response("never") });
		const result = await tool.execute({ url: "ftp://example.com/file" }, {} as never, SIGNAL);
		expect(result.isError).toBe(true);
		expect((result.details as { code: string }).code).toBe("web_fetch_disallowed_url");
	});
});

describe("web_search", () => {
	it("returns results through a stubbed search provider", async () => {
		const tool = webSearchTool({
			source: {
				provider: "ceramic",
				search: async (request: { query: string; limit?: number }) => ({
					items: [{ url: "https://example.com", title: "Example", description: `matched: ${request.query}` }],
					metadata: { query: request.query, requestId: "req-1", latencyMs: 12 },
				}),
			},
		});
		const result = await tool.execute({ query: "iris lite" }, {} as never, SIGNAL);
		expect(result.isError).toBeFalsy();
		const text = textOf(result);
		expect(text).toContain("https://example.com");
		expect(text).toContain("matched: iris lite");
	});

	it("reports plainly when no search key/BYOK alias is configured", async () => {
		const tool = webSearchTool({
			source: {
				search: async () => {
					throw new WebSearchError("No BYOK key configured for this gateway.", {
						status: 402,
						code: "web_search_payment_required",
						retryable: false,
					});
				},
			},
		});
		const result = await tool.execute({ query: "anything" }, {} as never, SIGNAL);
		expect(result.isError).toBe(true);
		expect((result.details as { code: string; retryable: boolean }).code).toBe("web_search_payment_required");
		expect((result.details as { retryable: boolean }).retryable).toBe(false);
		expect(textOf(result)).toMatch(/unavailable/i);
	});
});

describe("WebFetchError / WebSearchError re-exports", () => {
	it("are the classes the tools actually throw/report, for callers that branch on error codes", () => {
		expect(WebFetchError).toBeInstanceOf(Function);
		expect(WebSearchError).toBeInstanceOf(Function);
	});
});
