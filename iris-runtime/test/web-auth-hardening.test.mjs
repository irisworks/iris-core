// Web UI hardening: upload size cap, login backoff, session cookie
// Secure flag / expiry / revocation on password change.

import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebTransport } from "../dist/transports/web/web.js";

const closers = [];
after(() => {
	for (const close of closers) close();
});

function start(port) {
	const workingDir = mkdtempSync(join(tmpdir(), "iris-webauth-test-"));
	writeFileSync(join(workingDir, "agents.json"), "{}");
	const transport = new WebTransport({ port, workingDir, dispatch: () => {}, commands: { stop: async () => {}, compact: async () => {}, reset: async () => {} } });
	transport.start();
	closers.push(() => transport.stop());
	return { transport, workingDir };
}

const post = (port, password, headers = {}) =>
	fetch(`http://127.0.0.1:${port}/login`, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify({ password }),
	});

test("upload: body over IRIS_WEBUI_MAX_UPLOAD_MB is rejected with 413 and leaves no file", async () => {
	process.env.IRIS_WEBUI_MAX_UPLOAD_MB = "1";
	const port = 19621;
	const { workingDir } = start(port);
	try {
		const ok = await fetch(`http://127.0.0.1:${port}/upload?channel=WEBUI-big`, {
			method: "POST",
			headers: { "X-Filename": "small.bin" },
			body: Buffer.alloc(512 * 1024),
		});
		assert.equal(ok.status, 200);

		const big = await fetch(`http://127.0.0.1:${port}/upload?channel=WEBUI-big`, {
			method: "POST",
			headers: { "X-Filename": "big.bin" },
			body: Buffer.alloc(2 * 1024 * 1024),
		});
		assert.equal(big.status, 413);
		const dir = join(workingDir, "WEBUI-big", "attachments");
		const files = existsSync(dir) ? readdirSync(dir) : [];
		assert.equal(files.filter((f) => f.endsWith("big.bin")).length, 0);
		assert.equal(files.filter((f) => f.endsWith("small.bin")).length, 1);
	} finally {
		delete process.env.IRIS_WEBUI_MAX_UPLOAD_MB;
	}
});

test("login: repeated failures from one IP trigger 429 backoff; a different IP is unaffected", async () => {
	process.env.IRIS_WEBUI_PASSWORD = "s3cret";
	const port = 19622;
	start(port);
	try {
		for (let i = 0; i < 4; i++) assert.equal((await post(port, "bad")).status, 401);
		const locked = await post(port, "s3cret");
		assert.equal(locked.status, 429);
		assert.ok(Number(locked.headers.get("retry-after")) >= 1);
		// Another client behind the (loopback) proxy is not locked out.
		const other = await post(port, "s3cret", { "X-Real-IP": "203.0.113.9" });
		assert.equal(other.status, 200);
	} finally {
		delete process.env.IRIS_WEBUI_PASSWORD;
	}
});

test("session cookie: Secure only over TLS; changing the password revokes sessions", async () => {
	process.env.IRIS_WEBUI_PASSWORD = "first";
	const port = 19623;
	start(port);
	try {
		const plain = await post(port, "first");
		assert.doesNotMatch(plain.headers.get("set-cookie"), /;\s*Secure/);

		const tls = await post(port, "first", { "X-Forwarded-Proto": "https", "X-Real-IP": "203.0.113.10" });
		const setCookie = tls.headers.get("set-cookie");
		assert.match(setCookie, /;\s*Secure/);
		assert.match(setCookie, /HttpOnly/);
		const cookie = setCookie.split(";")[0];

		const authed = await fetch(`http://127.0.0.1:${port}/`, { headers: { Cookie: cookie } });
		assert.equal(authed.status, 200);

		process.env.IRIS_WEBUI_PASSWORD = "second";
		const after = await fetch(`http://127.0.0.1:${port}/api/threads`, { headers: { Cookie: cookie }, redirect: "manual" });
		assert.equal(after.status, 401);
	} finally {
		delete process.env.IRIS_WEBUI_PASSWORD;
	}
});
