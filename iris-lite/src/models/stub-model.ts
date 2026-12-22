import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	type FauxResponseFactory,
	type MutableModels,
} from "@earendil-works/pi-ai";
import type { PiModel } from "agents/harness/pi";

/**
 * Scripted model: proves a turn runs with no provider key, on every turn. M1.9 swaps
 * this for the real gateway/Workers AI wiring.
 */
export function stubModels(): { models: MutableModels; model: PiModel } {
	const faux = fauxProvider();
	// The faux provider consumes one queued response per call and then errors, so this step
	// queues itself again: every turn gets an answer, not only the first.
	const answer: FauxResponseFactory = (context) => {
		faux.appendResponses([answer]);
		// "echo: <text>" is answered with <text>, so a test can make the model repeat a value (a secret) back.
		// "empty-answer" is answered with no text at all, so a test can reproduce IRIS-347's symptom (a "done"
		// operation whose final assistant message has no text) without needing a real, flaky model for it.
		const last = context.messages.filter((m) => m.role === "user").at(-1)?.content;
		const asked = typeof last === "string" ? last : last?.find((c) => c.type === "text")?.text;
		if (asked === "empty-answer") return fauxAssistantMessage("");
		// "describe-system" echoes the leading system message's "model" section (where the
		// limited-model note lives, see iris-extension.ts), so a test can check whether a
		// conversation's effective provider - not just liveModels(env)'s deploy-time snapshot -
		// actually drove it, without a real model reading and deciding to mention it.
		if (asked === "describe-system") {
			const system = context.messages.find((m) => m.role === "system");
			return fauxAssistantMessage(system && "sections" in system ? (system.sections?.model ?? "(no model section)") : "(no system message)");
		}
		return fauxAssistantMessage(asked?.startsWith("echo: ") ? asked.slice(6) : "Hello from the Iris Lite stub model.");
	};
	faux.setResponses([answer]);

	const models = createModels();
	models.setProvider(faux.provider);

	const stubModel = faux.getModel();
	return { models, model: { provider: stubModel.provider, id: stubModel.id } };
}
