import { describe, expect, it } from "vitest";
import { isPublicHost } from "../../src/http/public-host";

const host = (url: string) => new URL(url).hostname; // the same normalisation the routes see

describe("isPublicHost", () => {
	it.each([
		"https://example.com/v1",
		"https://api.openai.com",
		"https://mcp.example.co.uk/mcp",
		"https://8.8.8.8/v1",
		"https://172.15.0.1", // just below 172.16/12
		"https://172.32.0.1", // just above it
		"https://169.253.1.1",
		"https://[2606:4700:4700::1111]/v1",
	])("allows %s", (url) => expect(isPublicHost(host(url))).toBe(true));

	it.each([
		"https://localhost/v1",
		"https://LOCALHOST./v1",
		"https://app.localhost",
		"https://127.0.0.1/v1",
		"https://127.8.8.8",
		"https://0.0.0.0",
		"https://10.0.0.1/v1",
		"https://172.16.0.1",
		"https://172.31.255.255",
		"https://192.168.1.1",
		"https://169.254.169.254/latest/meta-data",
		"https://100.64.0.1",
		"https://224.0.0.1",
		"https://2130706433/", // 127.0.0.1 written as one decimal number
		"https://0x7f.0.0.1/",
		"https://[::1]/v1",
		"https://[::]/v1",
		"https://[fd00::1]/v1",
		"https://[fe80::1]/v1",
		"https://[::ffff:127.0.0.1]/v1",
		"https://[::ffff:169.254.169.254]/v1",
		"https://metadata/v1", // single-label internal name
		"https://printer.local",
		"https://db.internal/v1",
	])("refuses %s", (url) => expect(isPublicHost(host(url))).toBe(false));
});
