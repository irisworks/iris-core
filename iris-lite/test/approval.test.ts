import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, defineTool, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { approvalDecision, commandApprovalHook, CommandApproval, type ApprovalRequest } from "../src/approval";

async function runCommand(command: string, answer?: boolean) {
	const faux = fauxProvider();
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	const requests: ApprovalRequest[] = [];
	let resolveRequest!: (request: ApprovalRequest) => void;
	const requested = new Promise<ApprovalRequest>((resolve) => (resolveRequest = resolve));
	const executed: string[] = [];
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
						requests.push(request);
						resolveRequest(request);
					},
					close: async () => undefined,
				}),
			],
		}),
	);
	const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
	const root = await harness.root(ctx, { agent: { model: { provider: model.provider, modelId: model.id } } });
	const submission = await root.submit({ type: "input", content: "run the command" }, ctx);
	if (answer !== undefined) {
		const request = await requested;
		expect(await harness.signal(request.taskId, CommandApproval, request.key, { approved: answer }, ctx)).toBe("delivered");
	}
	const status = (await submission.wait(ctx)).status;
	await harness.close(ctx);
	return { status, requests, executed };
}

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
});
