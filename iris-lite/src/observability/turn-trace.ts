import { MAX_REPLY_CHARS, toChatMessage, type ChatMessage, type LangfuseClient, type LangfuseTrace, type RunUsage } from "./langfuse";

export interface TurnInfo {
	sessionId: string;
	transportId: string;
	userId?: string;
}

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** A message's usage with every number present (a partial or aborted message may lack some, or all of `cost`). */
function usageOf(usage: any): RunUsage | undefined {
	if (!usage) return undefined;
	const cost = usage.cost ?? {};
	return {
		input: num(usage.input),
		output: num(usage.output),
		cacheRead: num(usage.cacheRead),
		cacheWrite: num(usage.cacheWrite),
		cost: { input: num(cost.input), output: num(cost.output), cacheRead: num(cost.cacheRead), cacheWrite: num(cost.cacheWrite), total: num(cost.total) },
	};
}

/**
 * The Langfuse trace for one finished turn, built from the turn's messages (pi-ai user, assistant and tool
 * result messages, oldest first). Pi's telemetry carries only ids and timings, never message or tool
 * content, so the transcript is the source: it also has each model call's tokens and cost, and the
 * `timestamp` and `durationMs` of every model call and tool run. Same shape as core's trace.
 * `undefined` when the turn has no model reply to trace.
 */
export function traceTurn(client: LangfuseClient, messages: readonly unknown[], info: TurnInfo): LangfuseTrace | undefined {
	const turn = (messages as any[]).filter((m) => m?.role === "user" || m?.role === "assistant" || m?.role === "toolResult");
	const first = turn.find((m) => m.role === "assistant");
	if (!first) return undefined;
	const user = turn.find((m) => m.role === "user");

	const trace = client.startTrace({
		sessionId: info.sessionId,
		channelId: info.sessionId,
		name: "iris-turn",
		userId: info.userId,
		input: user && toChatMessage(user, MAX_REPLY_CHARS)?.content,
		model: first.model,
		provider: first.provider,
		transportId: info.transportId,
	});

	const history: ChatMessage[] = []; // what the next model call was sent, as chat messages
	const toolArgs = new Map<string, unknown>(); // tool call id -> the arguments the model gave
	const total: RunUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	let last: any;

	for (const m of turn) {
		if (m.role === "assistant") {
			const usage = usageOf(m.usage);
			trace.recordGeneration({
				model: m.model,
				startTime: m.timestamp,
				endTime: m.timestamp + (m.durationMs ?? 0),
				messages: history.slice(),
				output: toChatMessage(m, MAX_REPLY_CHARS),
				usage,
				errorMessage: m.errorMessage,
			});
			for (const part of Array.isArray(m.content) ? m.content : []) if (part?.type === "toolCall") toolArgs.set(part.id, part.arguments);
			if (usage) {
				for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) total[key] += usage[key];
				for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) total.cost[key] += usage.cost[key];
			}
			last = m;
		} else if (m.role === "toolResult") {
			trace.recordTool({
				name: m.toolName,
				startTime: m.timestamp - (m.durationMs ?? 0),
				endTime: m.timestamp,
				input: toolArgs.get(m.toolCallId),
				output: toChatMessage(m, MAX_REPLY_CHARS)?.content,
				isError: m.isError,
			});
		}
		const chat = toChatMessage(m);
		if (chat) history.push(chat);
	}

	trace.end({ output: last && toChatMessage(last, MAX_REPLY_CHARS)?.content, stopReason: last?.stopReason, errorMessage: last?.errorMessage, usage: total });
	return trace;
}
