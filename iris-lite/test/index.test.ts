import { describe, expect, it } from "vitest";
import worker from "../src/index";

describe("iris-lite empty worker", () => {
	it("answers 501 until the real agent logic lands (M1.4)", async () => {
		const response = await worker.fetch(new Request("https://example.com"), {} as never);
		expect(response.status).toBe(501);
	});
});
