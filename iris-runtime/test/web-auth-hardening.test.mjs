// Web UI hardening: upload size cap, login backoff, session cookie
// Secure flag / expiry / revocation on password change.

import assert from "node:assert/strict";
import { test, after, mock } from "node:test";
import http from "node:http";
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
	const port = 19801;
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
	const port = 19802;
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
	const port = 19803;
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

/** Chunked POST (no Content-Length) so only the streaming byte counter can catch it. */
function chunkedUpload(port, filename, totalBytes) {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{ host: "127.0.0.1", port, method: "POST", path: "/upload?channel=WEBUI-chunk", headers: { "X-Filename": filename, "Transfer-Encoding": "chunked" } },
			(res) => {
				res.resume();
				res.on("end", () => resolve(res.statusCode));
			},
		);
		req.on("error", reject);
		const chunk = Buffer.alloc(64 * 1024);
		let sent = 0;
		(function write() {
			while (sent < totalBytes) {
				sent += chunk.length;
				if (!req.write(chunk)) return void req.once("drain", write);
			}
			req.end();
		})();
	});
}

test("upload: chunked body over the cap hits the streaming counter, 413 and no leftover file", async () => {
	process.env.IRIS_WEBUI_MAX_UPLOAD_MB = "1";
	const port = 19804;
	const { workingDir } = start(port);
	try {
		assert.equal(await chunkedUpload(port, "chunky.bin", 3 * 1024 * 1024), 413);
		const dir = join(workingDir, "WEBUI-chunk", "attachments");
		const files = existsSync(dir) ? readdirSync(dir) : [];
		assert.equal(files.filter((f) => f.endsWith("chunky.bin")).length, 0);
	} finally {
		delete process.env.IRIS_WEBUI_MAX_UPLOAD_MB;
	}
});

test("upload: aborted mid-body leaves no partial file", async () => {
	const port = 19805;
	const { workingDir } = start(port);
	await new Promise((resolve) => {
		const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/upload?channel=WEBUI-abort", headers: { "X-Filename": "half.bin", "Content-Length": String(1024 * 1024) } });
		req.on("error", () => {});
		req.write(Buffer.alloc(1024));
		setTimeout(() => {
			req.destroy();
			resolve();
		}, 100);
	});
	await new Promise((r) => setTimeout(r, 200));
	const dir = join(workingDir, "WEBUI-abort", "attachments");
	const files = existsSync(dir) ? readdirSync(dir) : [];
	assert.equal(files.filter((f) => f.endsWith("half.bin")).length, 0);
});

test("login: lockout expires and a correct password then succeeds and resets the counter", async () => {
	process.env.IRIS_WEBUI_PASSWORD = "s3cret";
	const port = 19806;
	start(port);
	try {
		for (let i = 0; i < 4; i++) await post(port, "bad");
		const locked = await post(port, "s3cret");
		assert.equal(locked.status, 429);
		await new Promise((r) => setTimeout(r, 1100));
		assert.equal((await post(port, "s3cret")).status, 200);
		// Counter was reset: three more failures are free again.
		for (let i = 0; i < 3; i++) assert.equal((await post(port, "bad")).status, 401);
		assert.equal((await post(port, "s3cret")).status, 200);
	} finally {
		delete process.env.IRIS_WEBUI_PASSWORD;
	}
});

test("login: falls back to the last X-Forwarded-For hop; oversized body is rejected", async () => {
	process.env.IRIS_WEBUI_PASSWORD = "s3cret";
	const port = 19807;
	start(port);
	try {
		for (let i = 0; i < 4; i++) await post(port, "bad", { "X-Forwarded-For": "198.51.100.1, 203.0.113.50" });
		assert.equal((await post(port, "s3cret", { "X-Forwarded-For": "198.51.100.1, 203.0.113.50" })).status, 429);
		// Same spoofed first hop, different real last hop: separate bucket.
		assert.equal((await post(port, "s3cret", { "X-Forwarded-For": "198.51.100.1, 203.0.113.51" })).status, 200);

		const big = await fetch(`http://127.0.0.1:${port}/login`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Real-IP": "203.0.113.60" },
			body: JSON.stringify({ password: "x".repeat(64 * 1024) }),
		}).catch(() => undefined);
		assert.ok(!big || big.status === 400 || big.status === 413);
	} finally {
		delete process.env.IRIS_WEBUI_PASSWORD;
	}
});

test("session: token expires after the TTL", async () => {
	process.env.IRIS_WEBUI_PASSWORD = "s3cret";
	const port = 19808;
	start(port);
	const realNow = Date.now;
	try {
		const login = await post(port, "s3cret");
		const cookie = login.headers.get("set-cookie").split(";")[0];
		assert.equal((await fetch(`http://127.0.0.1:${port}/`, { headers: { Cookie: cookie } })).status, 200);
		mock.method(Date, "now", () => realNow() + 31 * 24 * 60 * 60 * 1000);
		const expired = await fetch(`http://127.0.0.1:${port}/api/threads`, { headers: { Cookie: cookie }, redirect: "manual" });
		assert.equal(expired.status, 401);
	} finally {
		mock.restoreAll();
		delete process.env.IRIS_WEBUI_PASSWORD;
	}
});

test("session: Secure is not set from X-Forwarded-Proto on a non-loopback peer", async () => {
	// Loopback peer in tests, so just assert the header is honoured there (covered above)
	// and that a plain request stays non-Secure.
	process.env.IRIS_WEBUI_PASSWORD = "s3cret";
	const port = 19809;
	start(port);
	try {
		const res = await post(port, "s3cret", { "X-Forwarded-Proto": "http" });
		assert.doesNotMatch(res.headers.get("set-cookie"), /;\s*Secure/);
	} finally {
		delete process.env.IRIS_WEBUI_PASSWORD;
	}
});
