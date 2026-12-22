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

	it("sends security headers whose nonce matches the page's inline style and script", async () => {
		const response = setupPage();
		const csp = response.headers.get("Content-Security-Policy") ?? "";
		const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
		expect(nonce).toBeTruthy();
		expect(csp).toContain(`style-src 'nonce-${nonce}'`);
		for (const directive of ["default-src 'none'", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'"]) {
			expect(csp).toContain(directive);
		}
		expect(response.headers.get("X-Frame-Options")).toBe("DENY");
		expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
		expect(response.headers.get("Cache-Control")).toBe("no-store");

		const body = await response.text();
		expect(body).toContain(`<style nonce="${nonce}">`);
		expect(body).toContain(`<script nonce="${nonce}">`);
		expect(body.match(/<(script|style)\b/g)).toHaveLength(2); // no tag without a nonce
	});

	it("uses a new nonce for every response", async () => {
		const nonce = (r: Response) => /nonce-([^']+)/.exec(r.headers.get("Content-Security-Policy") ?? "")?.[1];
		expect(nonce(setupPage())).not.toBe(nonce(setupPage()));
	});

	it("never writes server text as HTML, and only links t.me / telegram.me", async () => {
		const body = await setupPage().text();
		expect(body).not.toContain("innerHTML");
		expect(body).not.toContain("insertAdjacentHTML");
		expect(body).toContain("https://t.me/");
		expect(body).toContain("https://telegram.me/");
		expect(body).toContain("Unexpected claim link");
		// a second submit must not leave a second poll running
		expect(body).toMatch(/let poll;[\s\S]*clearInterval\(poll\);\n\s+const token/);
		// the script must still parse (a stray template-literal escape would break it)
		const script = /<script nonce="[^"]+">([\s\S]*)<\/script>/.exec(body)?.[1] ?? "";
		expect(() => new Function(`return async () => {${script}}`)).not.toThrow();
	});
});
