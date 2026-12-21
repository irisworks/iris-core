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
		"https://192.0.0.8",
		"https://192.0.2.1",
		"https://198.51.100.7",
		"https://203.0.113.9",
		"https://240.0.0.1",
		"https://224.0.0.1",
		"https://2130706433/", // 127.0.0.1 written as one decimal number
		"https://0x7f.0.0.1/",
		"https://[::1]/v1",
		"https://[::]/v1",
		"https://[fd00::1]/v1",
		"https://[fe80::1]/v1",
		"https://[::ffff:127.0.0.1]/v1",
		"https://[::ffff:169.254.169.254]/v1",
		"https://[64:ff9b::a9fe:a9fe]/", // NAT64 for 169.254.169.254
		"https://[2002:7f00:1::]/", // 6to4 for 127.0.0.1
		"https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/", // Teredo
		"https://[2001:db8::1]/", // documentation
		"https://[ff02::1]/", // multicast
		"https://metadata/v1", // single-label internal name
		"https://printer.local",
		"https://db.internal/v1",
		"https://myservice.svc/",
		"https://thing.invalid/",
		"https://thing.example/",
		"https://db.cluster.local/",
	])("refuses %s", (url) => expect(isPublicHost(host(url))).toBe(false));
});
