import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import { LangfuseClient, type OtelSpan } from "../../src/observability/langfuse";
import { irisRegistry } from "../../src/agent/iris-registry";
import { traceTurn } from "../../src/observability/turn-trace";
import { fakeMemory } from "../fake-memory";
import { nodeWorkspace } from "../node-workspace";
import { fileTools } from "../../src/tools/files";

const attr = (span: OtelSpan, key: string) => span.attributes.find((a) => a.key === key)?.value.stringValue;

/** A real Pi harness whose finished turns go to a fake Langfuse. `script` is the model's replies in order. */
async function open(script: ReturnType<typeof fauxAssistantMessage>[], onTurnOverride?: (messages: readonly unknown[]) => void) {
	const posts: OtelSpan[][] = [];
	const client = new LangfuseClient(
		{ baseUrl: "https://lf", publicKey: "pk", secretKey: "sk", timeoutMs: 1000, captureIo: true },
		(async (_url: string, init: RequestInit) => {
			posts.push(JSON.parse(init.body as string).resourceSpans[0].scopeSpans[0].spans);
			return new Response("{}");
		}) as unknown as typeof fetch,
	);
	const turns: Promise<void>[] = [];
	let expected = 0;
	const onTurn =
		onTurnOverride ??
		((messages) => {
			const trace = traceTurn(client, messages, { sessionId: "chat-1", transportId: "telegram", userId: "owner" });
			if (trace) turns.push(trace.flush());
		});

	const faux = fauxProvider();
	faux.setResponses(script);
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	const registry = await irisRegistry(
		{ transportId: () => "telegram", constitutionOverride: async () => undefined, memory: fakeMemory(), fileTools: fileTools(nodeWorkspace()), onTurn },
		{},
	);
	const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
	const root = await harness.root(ctx, { agent: { model: { provider: model.provider, modelId: model.id } } });
	return {
		posts,
		async turn(text: string) {
			const submission = await root.submit({ type: "input", content: text }, ctx);
			const settled = await submission.wait(ctx);
			// The hook runs just after the answer settles, so wait for this turn's trace to be sent.
			expected++;
			await vi.waitFor(() => expect(turns.length).toBeGreaterThanOrEqual(onTurnOverride ? 0 : expected));
			await Promise.all(turns);
			return settled.status;
		},
		close: () => harness.close(ctx),
	};
}

const call = (name: string, args: object) => fauxAssistantMessage(fauxToolCall(name, args as never), { stopReason: "toolUse" });

describe("a finished turn becomes a Langfuse trace", () => {
	it("has the iris-turn root, one generation per model call and one tool observation per tool call", async () => {
		const t = await open([call("write", { path: "/workspace/a.txt", content: "hi" }), fauxAssistantMessage("All done.")]);
		expect(await t.turn("please write a file")).toBe("done");
		const spans = t.posts.flat();
		const [root, ...children] = spans;

		expect(root.name).toBe("iris-turn");
		expect(attr(root, "langfuse.session.id")).toBe("chat-1");
		expect(attr(root, "langfuse.user.id")).toBe("owner");
		expect(attr(root, "langfuse.trace.input")).toBe('"please write a file"');
		expect(attr(root, "langfuse.trace.output")).toBe('"All done."');
		expect(attr(root, "langfuse.trace.metadata.stopReason")).toBe("stop");
		expect(attr(root, "langfuse.trace.metadata.transportId")).toBe("telegram");

		const generations = children.filter((s) => attr(s, "langfuse.observation.type") === "generation");
		const tools = children.filter((s) => attr(s, "langfuse.observation.type") === "tool");
		expect(generations).toHaveLength(2);
		expect(tools).toHaveLength(1);

		// The first call was sent the user's message and answered with the tool call.
		expect(JSON.parse(attr(generations[0], "langfuse.observation.input")!)).toEqual([{ role: "user", content: "please write a file" }]);
		expect(JSON.parse(attr(generations[0], "langfuse.observation.output")!).tool_calls[0].function.name).toBe("write");
		// The second saw the call and its result too, and answered in text.
		const secondInput = JSON.parse(attr(generations[1], "langfuse.observation.input")!);
		expect(secondInput.map((m: { role: string }) => m.role)).toEqual(["user", "assistant", "tool"]);
		expect(JSON.parse(attr(generations[1], "langfuse.observation.output")!)).toEqual({ role: "assistant", content: "All done." });

		// The tool observation has what the model asked and what came back.
		expect(tools[0].name).toBe("write");
		expect(JSON.parse(attr(tools[0], "langfuse.observation.input")!)).toEqual({ path: "/workspace/a.txt", content: "hi" });
		expect(attr(tools[0], "langfuse.observation.output")).toContain("bytesWritten");
		expect(attr(tools[0], "langfuse.observation.level")).toBe("DEFAULT");
		await t.close();
	});

	it("totals tokens across the model calls on the root, so the session totals add up", async () => {
		const t = await open([call("ls", { path: "/workspace" }), fauxAssistantMessage("ok")]);
		await t.turn("list");
		const [root, ...children] = t.posts.flat();
		const sum = (key: string) =>
			children.filter((s) => attr(s, "langfuse.observation.type") === "generation").reduce((n, s) => n + JSON.parse(attr(s, "langfuse.observation.usage_details")!)[key], 0);
		expect(Number(attr(root, "langfuse.trace.metadata.outputTokens"))).toBe(sum("output"));
		expect(Number(attr(root, "langfuse.trace.metadata.inputTokens"))).toBe(sum("input"));
		await t.close();
	});

	it("sends one trace per turn, each with only that turn's messages", async () => {
		const t = await open([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
		await t.turn("one");
		await t.turn("two");
		expect(t.posts).toHaveLength(2);
		expect(attr(t.posts[0][0], "langfuse.trace.input")).toBe('"one"');
		expect(attr(t.posts[1][0], "langfuse.trace.input")).toBe('"two"');
		expect(JSON.parse(attr(t.posts[1][1], "langfuse.observation.input")!)).toEqual([{ role: "user", content: "two" }]);
		await t.close();
	});

	it("does not fail the turn when the tracing code throws", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const t = await open([fauxAssistantMessage("fine")], () => {
			throw new Error("tracing broke");
		});
		expect(await t.turn("hi")).toBe("done");
		await vi.waitFor(() => expect(warn).toHaveBeenCalledWith("could not read the turn for tracing", expect.any(Error)));
		warn.mockRestore();
		await t.close();
	});

	it("still traces a turn whose model reply has no cost, or no usage at all", async () => {
		const posts: OtelSpan[][] = [];
		const client = new LangfuseClient(
			{ baseUrl: "https://lf", publicKey: "a", secretKey: "b", timeoutMs: 1000, captureIo: true },
			(async (_url: string, init: RequestInit) => (posts.push(JSON.parse(init.body as string).resourceSpans[0].scopeSpans[0].spans), new Response("{}"))) as unknown as typeof fetch,
		);
		const turn = [
			{ role: "user", content: "hi" },
			{ role: "assistant", content: "a", model: "m", usage: { input: 3, output: 2 }, timestamp: 1 },
			{ role: "assistant", content: "b", model: "m", timestamp: 2 },
		];
		await traceTurn(client, turn, { sessionId: "s", transportId: "api" })!.flush();
		const [root, ...generations] = posts.flat();
		expect(generations).toHaveLength(2); // neither generation is lost
		expect(attr(root, "langfuse.trace.metadata.inputTokens")).toBe("3");
	});

	it("has nothing to trace without a model reply", () => {
		const client = new LangfuseClient({ baseUrl: "https://lf", publicKey: "a", secretKey: "b", timeoutMs: 1, captureIo: true });
		expect(traceTurn(client, [{ role: "user", content: "hi" }], { sessionId: "s", transportId: "api" })).toBeUndefined();
	});
});
