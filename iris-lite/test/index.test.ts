import { describe, expect, it } from "vitest";
import worker from "../src/index";

describe("iris-lite worker skeleton", () => {
	it("answers an unknown path with a JSON 404 until real routes land", async () => {
		const response = await worker.fetch(new Request("https://example.com/no-such-route"), {} as never);
		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ error: "not found" });
	});

	it("turns a thrown error into a JSON 500 instead of crashing", async () => {
		const badRequest = { url: "not a url" } as Request;
		const response = await worker.fetch(badRequest, {} as never);
		expect(response.status).toBe(500);
	});
});
