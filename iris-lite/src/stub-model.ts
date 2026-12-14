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
	const answer: FauxResponseFactory = () => {
		faux.appendResponses([answer]);
		return fauxAssistantMessage("Hello from the Iris Lite stub model.");
	};
	faux.setResponses([answer]);

	const models = createModels();
	models.setProvider(faux.provider);

	const stubModel = faux.getModel();
	return { models, model: { provider: stubModel.provider, id: stubModel.id } };
}
