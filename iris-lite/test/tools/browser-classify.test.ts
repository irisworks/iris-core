import { describe, expect, it } from "vitest";
import { classifyBrowserCode } from "../../src/tools/browser-classify";

const confirm = (code: string) => classifyBrowserCode(code).action === "confirm";

describe("classifyBrowserCode", () => {
	it.each([
		["a password field by type", `await page.type('input[type="password"]', pw)`],
		["a password field by name", `document.querySelector('#current-password').value = x`],
		["an OTP field", `await Runtime.evaluate({ expression: "document.querySelector('#otp-input').value='123456'" })`],
		["a one-time-code autocomplete", `input[autocomplete=one-time-code]`],
		["a 2FA prompt", `fill the 2FA box`],
		["a verification code", `type the Verification Code into the form`],
		["an SMS code", `sms_code`],
		["placing an order", `click the button labelled "Place Order"`],
		["confirming a purchase", `[...document.querySelectorAll('button')].find(b => /confirm purchase/i.test(b.innerText)).click()`],
		["buy now", `click('Buy now')`],
	])("asks for approval for %s", (_name, code) => {
		expect(confirm(code)).toBe(true);
	});

	it("says why, and joins several reasons", () => {
		expect(classifyBrowserCode(`type password`).reason).toBe("The browser code enters a password.");
		expect(classifyBrowserCode(`type password then the OTP`).reason).toBe("The browser code enters a password and enters a one-time code (OTP / 2FA).");
	});

	it.each([
		["navigating", `await Page.navigate({ url: "https://example.com" })`],
		["reading the page", `return document.body.innerText.slice(0, 2000)`],
		["a screenshot", `const shot = await Page.captureScreenshot({ format: "png" })`],
		["filling a search box", `document.querySelector('input[name=q]').value = 'biryani near me'`],
		["clicking a menu item", `document.querySelector('[data-testid=add-to-cart]').click()`],
		["scrolling", `window.scrollBy(0, 800)`],
		["reading a page that says 'one time offer'", `return document.body.innerText.includes('one time offer')`],
		["a word that only contains a trigger", `const spinner = 'otpion'; const hotpot = 1; const p = 'pinned'`],
	])("lets %s through", (_name, code) => {
		expect(classifyBrowserCode(code)).toEqual({ action: "allow" });
	});

	it("returns the code around each match, for the approval preview", () => {
		const code = `${"a".repeat(300)} type password ${"b".repeat(300)}`;
		const { snippets } = classifyBrowserCode(code);
		expect(snippets).toHaveLength(1);
		expect(snippets![0]).toContain("type password");
		expect(snippets![0].length).toBeLessThan(220);
	});

	it("never denies, only asks", () => {
		expect(classifyBrowserCode("password otp place order").action).toBe("confirm");
	});

	// Known false positive, kept so a change to the patterns is a deliberate one: the code merely names a password link.
	it("also asks about code that only looks for a 'forgot password' link", () => {
		expect(confirm(`find the 'Forgot password' link`)).toBe(true);
	});

	// Known miss, the same limit classifyCommand has: nothing in the code says what the field is.
	it("does not catch a vaguely named field", () => {
		expect(confirm(`document.querySelector('#f2').value = '482913'`)).toBe(false);
	});
});
