import { createModels, fauxAssistantMessage, fauxProvider, type MutableModels } from "@earendil-works/pi-ai";
import type { PiModel } from "agents/harness/pi";

/**
 * Scripted model: proves a turn runs with no provider key. M1.9 swaps
 * this for the real gateway/Workers AI wiring.
 */
export function stubModels(): { models: MutableModels; model: PiModel } {
	const faux = fauxProvider();
	faux.setResponses([fauxAssistantMessage("Hello from the Iris Lite stub model.")]);

	const models = createModels();
	models.setProvider(faux.provider);

	const stubModel = faux.getModel();
	return { models, model: { provider: stubModel.provider, id: stubModel.id } };
}
