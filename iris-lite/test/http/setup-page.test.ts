import { describe, expect, it } from "vitest";
import { setupPage } from "../../src/http/setup-page";

describe("setupPage", () => {
	it("serves an HTML page that drives /telegram/claim and /setup/status", async () => {
		const response = setupPage();
		expect(response.headers.get("Content-Type")).toContain("text/html");
		const body = await response.text();
		expect(body).toContain("<!DOCTYPE html>");
		expect(body).toContain("/telegram/claim");
		expect(body).toContain("/setup/status");
		expect(body).toContain("IRIS_API_TOKEN");
	});
});
