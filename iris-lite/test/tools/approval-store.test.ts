import { registerSecretValue, redactKnownSecrets } from "@irisworks/iris-runtime/redact";
import { describe, expect, it, vi } from "vitest";
import type { ApprovalRequest } from "../../src/tools/approval";
import { ApprovalStore, type ApprovalDelivery } from "../../src/tools/approval-store";
import { nodeSql } from "../node-sql";

const request = (taskId: string, command = "terraform destroy"): ApprovalRequest =>
	({ taskId, key: taskId, command, reason: "terraform destroy", expiresAt: Date.now() + 60_000 }) as unknown as ApprovalRequest;

function setup(signalResult = "delivered") {
	const signals: { taskId: unknown; key: string; approved: boolean }[] = [];
	const sent: string[] = [];
	let nextId = 100;
	const store = new ApprovalStore(nodeSql(), async (taskId, key, approved) => {
		signals.push({ taskId, key, approved });
		return signalResult;
	});
	const delivery = (overrides: Partial<ApprovalDelivery> = {}): ApprovalDelivery => ({
		chatId: 42,
		ownerChatId: 42,
		redact: redactKnownSecrets,
		send: async (text) => (sent.push(text), nextId++),
		...overrides,
	});
	return { store, signals, sent, delivery };
}

describe("ApprovalStore.request", () => {
	it("sends the prompt once and redacts stored secrets from the command", async () => {
		registerSecretValue("sekrit-value-12345");
		const t = setup();
		await t.store.request(request("t1", "curl -H sekrit-value-12345 x"), t.delivery());
		await t.store.request(request("t1", "curl -H sekrit-value-12345 x"), t.delivery()); // a rerun does not resend
		expect(t.sent).toHaveLength(1);
		expect(t.sent[0]).not.toContain("sekrit-value-12345");
		expect(t.sent[0]).toContain("[Stored secret values are redacted.]");
	});

	it("words the prompt for a browser action differently from a shell command", async () => {
		const t = setup();
		await t.store.request({ ...request("t1", "document.querySelector('#otp').value = x"), kind: "browser action" }, t.delivery());
		await t.store.request(request("t2"), t.delivery()).catch(() => undefined); // second one waits behind the first: only the wording of the first matters
		expect(t.sent[0]).toContain("Iris needs your OK for a browser step");
		expect(t.sent[0]).toContain("no description given");
		const other = setup();
		await other.store.request(request("t3"), other.delivery());
		expect(other.sent[0]).toContain("Iris needs approval to run this command:");
	});

	it("leads a browser prompt with the step comment and keeps the code collapsed and escaped", async () => {
		const t = setup();
		const code = "async () => {\n  // Step: fill the <signup> form\n  if (a < b) click();\n}";
		await t.store.request({ ...request("t1", code), kind: "browser action" }, t.delivery());
		expect(t.sent[0]).toContain("<b>Iris says:</b> fill the &lt;signup&gt; form");
		expect(t.sent[0]).toContain("<blockquote expandable>");
		expect(t.sent[0]).toContain("if (a &lt; b) click();");
	});

	it("says browser action, not command, in the refusals for a browser step", async () => {
		const t = setup();
		const browser = (id: string, command = "x") => ({ ...request(id, command), kind: "browser action" as const });
		await expect(t.store.request(browser("t1", "x".repeat(3001)), t.delivery())).rejects.toThrow("The browser action is too long");
		await t.store.request(browser("t2"), t.delivery());
		await expect(t.store.request(browser("t3"), t.delivery())).rejects.toThrow("Another browser action is already waiting");
		const shell = setup();
		await shell.store.request(request("t4"), shell.delivery());
		await expect(shell.store.request(request("t5"), shell.delivery())).rejects.toThrow("Another command is already waiting");
	});

	it("reports a pending approval until it is closed or expires, so the run watchdog leaves that run alone", async () => {
		const t = setup();
		expect(t.store.hasPending()).toBe(false);
		await t.store.request(request("t1"), t.delivery());
		expect(t.store.hasPending()).toBe(true);
		t.store.close("t1");
		expect(t.store.hasPending()).toBe(false);
		await t.store.request({ ...request("t2"), expiresAt: Date.now() - 1 }, t.delivery());
		expect(t.store.hasPending()).toBe(false);
	});

	it("forgets every pending request on clear, so a stopped conversation can ask again", async () => {
		const t = setup();
		await t.store.request(request("t1"), t.delivery());
		t.store.clear();
		expect(t.store.hasPending()).toBe(false);
		await t.store.request(request("t2"), t.delivery());
		expect(t.sent).toHaveLength(2);
	});

	it("allows only one pending request, until it is closed", async () => {
		const t = setup();
		await t.store.request(request("t1"), t.delivery());
		await expect(t.store.request(request("t2"), t.delivery())).rejects.toThrow("already waiting");
		t.store.close("t1");
		await t.store.request(request("t2"), t.delivery());
		expect(t.sent).toHaveLength(2);
	});

	it("refuses a group chat, a chat that is not the owner's, and an over-long command", async () => {
		const t = setup();
		await expect(t.store.request(request("t1"), t.delivery({ chatId: -42, ownerChatId: -42 }))).rejects.toThrow("private");
		await expect(t.store.request(request("t1"), t.delivery({ ownerChatId: 7 }))).rejects.toThrow("private");
		await expect(t.store.request(request("t1"), t.delivery({ ownerChatId: undefined }))).rejects.toThrow("private");
		await expect(t.store.request(request("t1", "x".repeat(3001)), t.delivery())).rejects.toThrow("too long");
		expect(t.sent).toEqual([]);
	});

	it("frees the slot and throws when delivery fails", async () => {
		const t = setup();
		await expect(t.store.request(request("t1"), t.delivery({ send: async () => Promise.reject(new Error("down")) }))).rejects.toThrow("Could not deliver");
		await t.store.request(request("t2"), t.delivery());
		expect(t.sent).toHaveLength(1);
	});
});

describe("ApprovalStore.respond", () => {
	it("signals only a yes/no that replies to the request's own message", async () => {
		const t = setup();
		await t.store.request(request("t1"), t.delivery()); // message id 100
		expect(await t.store.respond("yes", undefined, "u1")).toBe(false);
		expect(await t.store.respond("yes", 5, "u2")).toBe(false);
		expect(await t.store.respond("maybe", 100, "u3")).toBe(false);
		expect(t.signals).toEqual([]);
		expect(await t.store.respond("no", 100, "u4")).toBe(true);
		expect(t.signals).toEqual([{ taskId: "t1", key: "t1", approved: false }]);
	});

	it("handles a retried update once and a second reply finds nothing pending", async () => {
		const t = setup();
		await t.store.request(request("t1"), t.delivery());
		expect(await t.store.respond("yes", 100, "u1")).toBe(true);
		expect(await t.store.respond("yes", 100, "u1")).toBe(true); // Telegram retry: answered, not signalled again
		expect(await t.store.respond("yes", 100, "u2")).toBe(false); // request closed
		expect(t.signals).toHaveLength(1);
	});

	it("answers 200 but keeps the request open on an unrecognised signal result", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const t = setup("rejected");
		await t.store.request(request("t1"), t.delivery());
		expect(await t.store.respond("yes", 100, "u1")).toBe(true);
		await expect(t.store.request(request("t2"), t.delivery())).rejects.toThrow("already waiting");
		expect(error).toHaveBeenCalled();
		error.mockRestore();
	});
});
