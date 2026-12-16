// Proves sessions create/attach/delete round-trips through real Durable
// Objects - the one thing the plain-Node fakes in session-delete.test.ts
// can't prove: that a real IrisWorkspace -> IrisChannel RPC call, including
// the real ctx.storage.deleteAll(), actually completes without error.
// Ported from the old test/workerd/run-sessions.mjs script (M1.10).
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness";

describe("sessions, in real Durable Objects", () => {
	let harness: Harness;
	afterEach(() => harness?.dispose());

	it("boots, creates a session, stores a real attachment, and a delete leaves nothing behind", async () => {
		harness = await createHarness();

		// The migration applies and the Worker actually boots.
		const health = await harness.callRoute("/health");
		expect(health.status).toBe(200);
		expect(await health.json()).toEqual({ ok: true, configured: true });

		// Create a session (a real IrisWorkspace row).
		const { id } = await harness.createSession();

		// A real file in the conversation's own IrisChannel SQLite storage.
		const firstUpload = await harness.callRoute(`/sessions/${id}/attachments`, {
			method: "POST",
			headers: { "X-Filename": "marker.txt" },
			body: "hello",
		});
		expect(firstUpload.status).toBe(201);
		expect(await firstUpload.json()).toEqual({ path: "/workspace/attachments/marker.txt" });

		// Delete: a real cross-object RPC call (IrisWorkspace -> IrisChannel.deleteConversation())
		// that genuinely runs ctx.storage.deleteAll() on the conversation's own object.
		const deleted = await harness.callRoute(`/sessions/${id}`, { method: "DELETE" });
		expect(deleted.status).toBe(200);

		const afterDelete = await harness.callRoute(`/sessions/${id}`);
		expect(afterDelete.status).toBe(404);
	});
});
