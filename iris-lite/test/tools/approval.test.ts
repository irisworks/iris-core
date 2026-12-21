import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, defineTool, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { describe, expect, it, vi } from "vitest";
import { approvalDecision, commandApprovalHook, CommandApproval, type ApprovalRequest } from "../../src/tools/approval";

/** One model tool call per command, answered in order by `answers`. `fail` makes the backend refuse to ask. `canAsk` false simulates a conversation where approval is never possible, such as a group or the API (IRIS-348). */
async function run(commands: string[], answers: boolean[] = [], fail?: Error, canAsk = true) {
	const faux = fauxProvider();
	faux.setResponses([
		...commands.map((command) => fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" })),
		fauxAssistantMessage("done"),
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	const requests: ApprovalRequest[] = [];
	const executed: string[] = [];
	let requestCalls = 0;
	const registry = createRegistry();
	registry.install(
		defineExtension({
			name: "approval-test",
			tools: [
				defineTool({
					name: "bash",
					description: "run a shell command",
					parameters: obj({ command: str() }),
					execute: async ({ command: input }) => {
						executed.push(input);
						return { output: [{ type: "text", text: "ran" }] };
					},
				}),
			],
			hooks: [
				commandApprovalHook({
					request: async (request) => {
						requestCalls++;
						if (fail) throw fail;
						requests.push(request);
					},
					close: async () => undefined,
					canAsk: async () => canAsk,
				}),
			],
		}),
	);
	const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
	const root = await harness.root(ctx, { agent: { model: { provider: model.provider, modelId: model.id } } });
	const submission = await root.submit({ type: "input", content: "run the command" }, ctx);
	for (const [i, approved] of answers.entries()) {
		await vi.waitFor(() => expect(requests.length).toBeGreaterThan(i));
		expect(await harness.signal(requests[i].taskId, CommandApproval, requests[i].key, { approved }, ctx)).toBe("delivered");
	}
	const status = (await submission.wait(ctx)).status;
	await harness.close(ctx);
	return { status, requests, executed, requestCalls };
}

const runCommand = (command: string, answer?: boolean) => run([command], answer === undefined ? [] : [answer]);

describe("command approval", () => {
	it("accepts only a standalone yes/approve or no/deny", () => {
		expect(approvalDecision("yes")).toBe(true);
		expect(approvalDecision("approve.")).toBe(true);
		expect(approvalDecision("no")).toBe(false);
		expect(approvalDecision("deny!")).toBe(false);
		expect(approvalDecision("yes, but don't run it")).toBeUndefined();
		expect(approvalDecision("not now")).toBeUndefined();
	});

	it("parks a confirmation-required command until the user approves it", async () => {
		const result = await runCommand("terraform destroy", true);
		expect(result.status).toBe("done");
		expect(result.requests[0].command).toBe("terraform destroy");
		expect(result.executed).toEqual(["terraform destroy"]);
	});

	it("does not execute a command the user denies", async () => {
		const result = await runCommand("terraform destroy", false);
		expect(result.status).toBe("done");
		expect(result.requests).toHaveLength(1);
		expect(result.executed).toEqual([]);
	});

	it("never asks for or runs a hard-denied command", async () => {
		const result = await runCommand("cat .env");
		expect(result.status).toBe("done");
		expect(result.requests).toEqual([]);
		expect(result.executed).toEqual([]);
	});

	it("asks again for each command: one approval never covers a later call", async () => {
		const result = await run(["terraform destroy", "mkfs.ext4 /dev/sdb"], [true, false]);
		expect(result.status).toBe("done");
		expect(result.requests.map((r) => r.command)).toEqual(["terraform destroy", "mkfs.ext4 /dev/sdb"]);
		expect(result.requests[0].key).not.toBe(result.requests[1].key);
		expect(result.executed).toEqual(["terraform destroy"]);
	});

	it("blocks the command, instead of throwing, when the approval request cannot be sent", async () => {
		const result = await run(["terraform destroy"], [], new Error("Command approval is available only in Telegram conversations."));
		expect(result.status).toBe("done");
		expect(result.executed).toEqual([]);
	});

	// IRIS-348: a risky command once ran with no approval prompt and no refusal, in a conversation where approval
	// should never have been possible (a Telegram group). canAsk() is now checked before request() is ever
	// called, every single time, so a backend that says no blocks the command outright and never even attempts
	// to ask - closing the gap regardless of what caused that one case to slip through.
	it("blocks a confirm-class command and never calls request() when canAsk() says no", async () => {
		const result = await run(["terraform destroy"], [], undefined, false);
		expect(result.status).toBe("done");
		expect(result.requestCalls).toBe(0);
		expect(result.requests).toEqual([]);
		expect(result.executed).toEqual([]);
	});
});
