// A stored secret the model echoes must never leak through any conversation
// surface. Ported from a fix landed in parallel on iris-lite's run-messages.mjs
// (M1.10) - the stub model repeats what it is told to, so a stored secret
// put through PUT /secrets/:name and then echoed back by the model must come
// back masked everywhere: the sync reply, the async operation, history, and
// the live stream.
import { describe, expect, it, afterEach } from "vitest";
import { createHarness, type Harness } from "./harness";

const SECRET = "not-a-real-credential-just-a-test-string";

function assertMasked(what: string, text: string): void {
	expect(text, `${what} must mask the secret`).not.toContain(SECRET);
	expect(text, `${what} must show the redaction marker`).toContain("[REDACTED-SECRET]");
}

describe("a stored secret the model echoes is masked everywhere", () => {
	let harness: Harness;
	afterEach(() => harness?.dispose());

	it("stays out of /message, /operations, /history and /stream", async () => {
		harness = await createHarness();

		const put = await harness.callRoute("/secrets/echo-test", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ value: SECRET }),
		});
		expect(put.status).toBe(201);

		const { id } = await harness.createSession();

		const streamResponse = await harness.callRoute(`/sessions/${id}/stream`);
		const reader = streamResponse.body!.getReader();
		const decoder = new TextDecoder();
		const streamPump = (async () => {
			let out = "";
			for (;;) {
				const { value, done } = await reader.read();
				if (done) return out;
				out += decoder.decode(value, { stream: true });
				if (out.includes("event: final")) return out;
			}
		})();

		const echoed = await harness.sendMessage(id, `echo: ${SECRET}`);
		assertMasked("POST /message", JSON.stringify(echoed));

		const streamText = await Promise.race([
			streamPump,
			new Promise<string>((_, reject) => setTimeout(() => reject(new Error("no final event")), 15_000)),
		]);
		await reader.cancel();
		assertMasked("GET /stream", streamText);

		const asyncResult = await harness.sendMessage(id, `echo: ${SECRET}`, { wait: false });
		let opText = "";
		for (let attempt = 0; attempt < 20; attempt++) {
			opText = JSON.stringify(await (await harness.callRoute(`/sessions/${id}/operations/${asyncResult.operationId}`)).json());
			if (!opText.includes("pending")) break;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		assertMasked("GET /operations", opText);

		const history = await harness.readHistory(id);
		assertMasked("GET /history", JSON.stringify(history));
	});
});
