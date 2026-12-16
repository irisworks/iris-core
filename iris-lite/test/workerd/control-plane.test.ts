// Control-plane parity routes (warm, abort, watch, upload) against real Durable Objects.
// Ported from the old test/workerd/run-sessions.mjs checks (PR #396).
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness";

describe("control-plane session routes, in real Durable Objects", () => {
	let harness: Harness;
	afterEach(() => harness?.dispose());

	it("warms and aborts an idle session, streams activity, and stores a shared upload", async () => {
		harness = await createHarness();
		const { id } = await harness.createSession();

		const warm = await harness.callRoute(`/sessions/${id}/warm`, { method: "POST" });
		expect(warm.status).toBe(200);
		const abort = await harness.callRoute(`/sessions/${id}/abort`, { method: "POST" });
		expect(abort.status).toBe(200); // aborting an idle session is safe

		const watch = await harness.callRoute("/sessions/watch");
		expect(watch.status).toBe(200);
		expect(watch.headers.get("Content-Type")).toBe("text/event-stream");
		const reader = watch.body!.getReader();
		const decoder = new TextDecoder();
		expect(decoder.decode((await reader.read()).value)).toMatch(/: connected/);
		const workspace = (await harness.stub("IRIS_WORKSPACE", "workspace")) as unknown as { publishSessionActivity(sessionId: string): Promise<void> };
		await workspace.publishSessionActivity(id);
		expect(decoder.decode((await reader.read()).value)).toBe(`event: activity\ndata: ${JSON.stringify({ sessionId: id })}\n\n`);
		await reader.cancel();

		const uploaded = await harness.callRoute("/sessions/upload", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ filename: "control-plane.txt", contentBase64: btoa("uploaded") }),
		});
		expect(uploaded.status).toBe(200);
		expect(await uploaded.json()).toEqual({ local: "attachments/control-plane.txt", original: "control-plane.txt" });

		// With a sessionId the file lands in that conversation's own workspace, where its agent reads it.
		const owned = await harness.callRoute("/sessions/upload", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ filename: "mine.txt", contentBase64: btoa("mine"), sessionId: id }),
		});
		expect(owned.status).toBe(200);
		const channel = (await harness.stub("IRIS_CHANNEL", id)) as unknown as { saveAttachment(name: string, bytes: Uint8Array): Promise<{ path?: string; error?: string }> };
		expect((await channel.saveAttachment("mine.txt", new Uint8Array([1]))).path).not.toBe("/workspace/attachments/mine.txt"); // the first save took that name
		const missing = await harness.callRoute("/sessions/upload", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ filename: "x.txt", contentBase64: btoa("x"), sessionId: "no-such-session" }),
		});
		expect(missing.status).toBe(404);
	});
});
