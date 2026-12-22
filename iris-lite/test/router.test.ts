import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/router";

const env = { IRIS_API_TOKEN: "s3cret" } as Env;

describe("iris-lite router", () => {
	it("answers GET /health without a token, reporting whether one is configured", async () => {
		const configured = await worker.fetch(new Request("https://example.com/health"), env);
		expect(configured.status).toBe(200);
		expect(await configured.json()).toEqual({ ok: true, configured: true });

		const unconfigured = await worker.fetch(
			new Request("https://example.com/health"),
			{ IRIS_API_TOKEN: "" } as Env,
		);
		expect(unconfigured.status).toBe(200);
		expect(await unconfigured.json()).toEqual({ ok: true, configured: false });
	});

	it("answers GET and HEAD on /health and /setup without a token, and 405 for any other method", async () => {
		for (const path of ["/health", "/setup"]) {
			for (const method of ["GET", "HEAD"]) {
				const ok = await worker.fetch(new Request(`https://example.com${path}`, { method }), env);
				expect(ok.status).toBe(200);
			}
			for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
				const response = await worker.fetch(new Request(`https://example.com${path}`, { method }), env);
				expect(response.status).toBe(405);
				expect((await response.json()) as { error: { code: string } }).toMatchObject({
					error: { code: "method_not_allowed" },
				});
			}
		}
	});

	it("still answers 401 for a protected route called with the wrong method and no token", async () => {
		const response = await worker.fetch(new Request("https://example.com/sessions", { method: "DELETE" }), env);
		expect(response.status).toBe(401);
	});

	it("answers an unknown path with the shared JSON 404 once authorized", async () => {
		const request = new Request("https://example.com/no-such-route", {
			headers: { Authorization: "Bearer s3cret" },
		});
		const response = await worker.fetch(request, env);
		expect(response.status).toBe(404);
		expect((await response.json()) as { error: { code: string } }).toMatchObject({
			error: { code: "not_found" },
		});
	});

	it("turns a thrown error into the shared JSON 500 instead of crashing", async () => {
		const badRequest = { headers: new Headers(), url: "not a url" } as Request;
		const response = await worker.fetch(badRequest, env);
		expect(response.status).toBe(500);
	});

	it("echoes the caller's request id on a success response, not only on errors", async () => {
		const response = await worker.fetch(
			new Request("https://example.com/health", { headers: { "X-Iris-Request-Id": "abc-123" } }),
			env,
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("X-Iris-Request-Id")).toBe("abc-123");
	});

	it("makes one request id per request and shows the same one in the header and the error body", async () => {
		const uuid = vi.spyOn(crypto, "randomUUID");
		const response = await worker.fetch(new Request("https://example.com/sessions"), env);
		const body = (await response.json()) as { requestId: string };
		expect(response.status).toBe(401);
		expect(uuid).toHaveBeenCalledTimes(1);
		expect(response.headers.get("X-Iris-Request-Id")).toBe(body.requestId);
		uuid.mockRestore();
	});

	it("keeps the detail of an internal error out of the response and writes it to the log", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const broken = {
			get IRIS_API_TOKEN(): string {
				throw new Error("internal detail: db password=hunter2");
			},
		} as unknown as Env;
		const response = await worker.fetch(
			new Request("https://example.com/sessions", { headers: { "X-Iris-Request-Id": "req-9" } }),
			broken,
		);
		const body = await response.json();
		expect(response.status).toBe(500);
		expect(JSON.stringify(body)).not.toContain("hunter2");
		expect(body).toEqual({ error: { code: "internal_error", message: "internal error" }, requestId: "req-9" });
		expect(response.headers.get("X-Iris-Request-Id")).toBe("req-9");
		expect(log).toHaveBeenCalledTimes(1);
		expect(String(log.mock.calls[0][0])).toContain("req-9");
		expect(String((log.mock.calls[0][1] as Error).message)).toContain("hunter2");
		log.mockRestore();
	});

	describe("POST /sessions/:id/attachments", () => {
		const saved: unknown[] = [];
		const channelEnv = {
			IRIS_API_TOKEN: "s3cret",
			IRIS_WORKSPACE: { getByName: () => ({ getSession: async (id: string) => (id === "ghost" ? undefined : { id, status: "active" }) }) },
			IRIS_CHANNEL: {
				getByName: (name: string) => ({
					saveAttachment: async (file: string, bytes: Uint8Array) =>
						file === "big.bin" ? { error: "too big" } : (saved.push({ name, file, size: bytes.length }), { path: `/workspace/attachments/${file}` }),
				}),
			},
		} as unknown as Env;
		const upload = (body: BodyInit | null, headers: Record<string, string>, method = "POST") =>
			worker.fetch(new Request("https://example.com/sessions/chat-1/attachments", { method, body, headers: { Authorization: "Bearer s3cret", ...headers } }), channelEnv);

		it("stores the raw body under the given name in that conversation", async () => {
			const response = await upload("hello", { "X-Filename": "notes.txt" });
			expect(response.status).toBe(201);
			expect(await response.json()).toEqual({ path: "/workspace/attachments/notes.txt" });
			expect(saved).toEqual([{ name: "chat-1", file: "notes.txt", size: 5 }]);
		});

		it("accepts the full 128-character session ID limit", async () => {
			const sessionId = "a".repeat(128);
			const response = await worker.fetch(new Request(`https://example.com/sessions/${sessionId}/attachments`, {
				method: "POST",
				headers: { Authorization: "Bearer s3cret", "X-Filename": "notes.txt" },
				body: "hello",
			}), channelEnv);
			expect(response.status).toBe(201);
			expect(saved.at(-1)).toMatchObject({ name: sessionId });
		});

		it("answers 404 for an id that is not in the registry, without touching the conversation", async () => {
			const before = saved.length;
			const response = await worker.fetch(new Request("https://example.com/sessions/ghost/attachments", { method: "POST", body: "x", headers: { Authorization: "Bearer s3cret", "X-Filename": "a" } }), channelEnv);
			expect(response.status).toBe(404);
			expect(saved).toHaveLength(before);
		});

		it("needs the bearer token, the POST method and an X-Filename", async () => {
			const noToken = await worker.fetch(new Request("https://example.com/sessions/chat-1/attachments", { method: "POST", body: "x", headers: { "X-Filename": "a" } }), channelEnv);
			expect(noToken.status).toBe(401);
			expect((await upload(null, { "X-Filename": "a" }, "GET")).status).toBe(405);
			expect((await upload("x", {})).status).toBe(400);
		});

		it("answers 413 for a file over the upload limit, also when the body is streamed with no Content-Length", async () => {
			const limit = 25 * 1024 * 1024;
			expect((await upload(new Uint8Array(limit + 1), { "X-Filename": "a" })).status).toBe(413);
			const streamed = new ReadableStream({
				start(controller) {
					controller.enqueue(new Uint8Array(limit));
					controller.enqueue(new Uint8Array(1));
					controller.close();
				},
			});
			const response = await worker.fetch(
				new Request("https://example.com/sessions/chat-1/attachments", { method: "POST", body: streamed, duplex: "half", headers: { Authorization: "Bearer s3cret", "X-Filename": "a" } } as RequestInit),
				channelEnv,
			);
			expect(response.status).toBe(413);
		});

		it("answers 413 when the workspace refuses the file", async () => {
			expect((await upload("x", { "X-Filename": "big.bin" })).status).toBe(413);
		});

		it("reads X-Filename as percent-encoded UTF-8, and uses a malformed one as sent", async () => {
			saved.length = 0;
			await upload("x", { "X-Filename": "r%C3%A9sum%C3%A9.pdf" });
			await upload("x", { "X-Filename": "100%.txt" });
			expect(saved).toMatchObject([{ file: "résumé.pdf" }, { file: "100%.txt" }]);
		});
	});

	describe("POST /event", () => {
		const created: unknown[] = [];
		const eventEnv = {
			IRIS_API_TOKEN: "s3cret",
			IRIS_WORKSPACE: {
				getByName: () => ({
					createSchedule: async (event: { text: string }) => (event.text === "refused" ? { error: "invalid cron" } : (created.push(event), { id: "schedule-1" })),
				}),
			},
		} as unknown as Env;
		const post = (body: string, headers: Record<string, string> = { Authorization: "Bearer s3cret" }, method = "POST") =>
			worker.fetch(new Request("https://example.com/event", { method, body: method === "POST" ? body : undefined, headers }), eventEnv);

		it("adds an event written like core's event files, immediate included", async () => {
			created.length = 0;
			const response = await post(JSON.stringify({ type: "periodic", channelId: "chat-1", text: "standup", schedule: "0 9 * * 1-5", timezone: "Asia/Kolkata" }));
			expect(response.status).toBe(201);
			expect(await response.json()).toEqual({ id: "schedule-1" });
			expect((await post(JSON.stringify({ type: "immediate", channelId: "chat-1", text: "now" }))).status).toBe(201);
			expect(created).toEqual([
				{ type: "periodic", channelId: "chat-1", text: "standup", schedule: "0 9 * * 1-5", timezone: "Asia/Kolkata", runAsTask: false },
				{ type: "immediate", channelId: "chat-1", text: "now" },
			]);
		});

		it("needs the bearer token and POST", async () => {
			expect((await post("{}", {})).status).toBe(401);
			expect((await post("", { Authorization: "Bearer s3cret" }, "GET")).status).toBe(405);
		});

		it("answers 400 with the reason for a malformed or incomplete event, or one the workspace refuses", async () => {
			const bad = async (body: string) => {
				const response = await post(body);
				expect(response.status).toBe(400);
				return ((await response.json()) as { error: { message: string } }).error.message;
			};
			expect(await bad("not json")).toBeTruthy();
			expect(await bad("null")).toBeTruthy();
			expect(await bad(JSON.stringify({ type: "immediate", text: "no channel" }))).toContain("Missing required fields");
			expect(await bad(JSON.stringify({ type: "one-shot", channelId: "c", text: "x" }))).toContain("'at'");
			expect(await bad(JSON.stringify({ type: "weekly", channelId: "c", text: "x" }))).toContain("Unknown event type");
			expect(await bad(JSON.stringify({ type: "immediate", channelId: "c", text: "refused" }))).toBe("invalid cron");
		});

		it("answers 413 for a huge body, also when it is streamed with no Content-Length", async () => {
			expect((await post(JSON.stringify({ type: "immediate", channelId: "c", text: "x".repeat(20_000) }))).status).toBe(413);
			const streamed = new ReadableStream({
				start(controller) {
					controller.enqueue(new Uint8Array(20_000));
					controller.close();
				},
			});
			const response = await worker.fetch(new Request("https://example.com/event", { method: "POST", body: streamed, duplex: "half", headers: { Authorization: "Bearer s3cret" } } as RequestInit), eventEnv);
			expect(response.status).toBe(413);
		});
	});

	describe("control-plane parity routes", () => {
		it("streams workspace activity from GET /sessions/watch", async () => {
			const streamingEnv = {
				IRIS_API_TOKEN: "s3cret",
				IRIS_WORKSPACE: {
					getByName: () => ({
						fetch: async () => new Response(": connected\n\n", { headers: { "Content-Type": "text/event-stream" } }),
					}),
				},
			} as unknown as Env;
			const response = await worker.fetch(new Request("https://example.com/sessions/watch", { headers: { Authorization: "Bearer s3cret" } }), streamingEnv);
			expect(response.status).toBe(200);
			expect(response.headers.get("Content-Type")).toBe("text/event-stream");
			expect(await response.text()).toContain(": connected");
		});

		it("wakes and aborts an existing session", async () => {
			const id = "session-1";
			const calls: string[] = [];
			const actionEnv = {
				IRIS_API_TOKEN: "s3cret",
				IRIS_WORKSPACE: { getByName: () => ({ getSession: async () => ({ id, status: "active" }) }) },
				IRIS_CHANNEL: {
					getByName: (sessionId: string) => ({
						warm: async () => calls.push(`warm:${sessionId}`),
						abort: async () => calls.push(`abort:${sessionId}`),
					}),
				},
			} as unknown as Env;
			const post = (path: string) => worker.fetch(new Request(`https://example.com${path}`, {
				method: "POST",
				headers: { Authorization: "Bearer s3cret" },
			}), actionEnv);

			expect((await post(`/sessions/${id}/warm`)).status).toBe(200);
			expect((await post(`/sessions/${id}/abort`)).status).toBe(200);
			expect(calls).toEqual([`warm:${id}`, `abort:${id}`]);
		});

		it("uploads base64 content to the shared control-plane workspace", async () => {
			let stored: { name: string; bytes: Uint8Array } | undefined;
			const uploadEnv = {
				IRIS_API_TOKEN: "s3cret",
				IRIS_CHANNEL: {
					getByName: (name: string) => ({
						saveAttachment: async (fileName: string, bytes: Uint8Array) => {
							expect(name).toBe("control-plane-uploads");
							stored = { name: fileName, bytes };
							return { path: `/workspace/attachments/${fileName}` };
						},
					}),
				},
			} as unknown as Env;
			const uploadRequest = (body: unknown) => new Request("https://example.com/sessions/upload", {
				method: "POST",
				headers: { Authorization: "Bearer s3cret" },
				body: JSON.stringify(body),
			});
			const response = await worker.fetch(
				uploadRequest({ filename: "note.txt", contentBase64: btoa("hello") }),
				uploadEnv,
			);
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ local: "attachments/note.txt", original: "note.txt" });
			expect(stored?.name).toBe("note.txt");
			expect(new TextDecoder().decode(stored?.bytes)).toBe("hello");
		});

		it("rejects malformed or unsupported uploads and missing sessions", async () => {
			const uploadEnv = {
				IRIS_API_TOKEN: "s3cret",
				IRIS_CHANNEL: { getByName: () => ({ saveAttachment: async () => ({ path: "/workspace/attachments/file" }) }) },
			} as unknown as Env;
			const postUpload = (body: unknown) => worker.fetch(new Request("https://example.com/sessions/upload", {
				method: "POST",
				headers: { Authorization: "Bearer s3cret" },
				body: JSON.stringify(body),
			}), uploadEnv);
			expect((await postUpload({ filename: "x", contentBase64: "!" })).status).toBe(400);
			expect((await postUpload({ filename: "x", contentBase64: "ab!d" })).status).toBe(400);
			expect((await postUpload({ filename: "x", contentBase64: btoa("x"), sessionId: "../x" })).status).toBe(400);
			expect((await postUpload({ filename: "x", contentBase64: "A".repeat(17 * 1024 * 1024) })).status).toBe(413);
			expect((await postUpload({ filename: "x", contentBase64: btoa("x"), agentName: "agent-1" })).status).toBe(400);

			const actionEnv = {
				IRIS_API_TOKEN: "s3cret",
				IRIS_WORKSPACE: { getByName: () => ({ getSession: async () => undefined }) },
			} as unknown as Env;
			expect((await worker.fetch(new Request("https://example.com/sessions/missing/warm", {
				method: "POST",
				headers: { Authorization: "Bearer s3cret" },
			}), actionEnv)).status).toBe(404);
		});
	});
});
