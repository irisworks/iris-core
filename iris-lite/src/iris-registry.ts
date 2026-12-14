import { createRegistry, type Registry } from "@earendil-works/pi-durable";
import { irisExtension, type IrisExtensionOptions } from "./iris-extension";

// Called fresh per object; a shared registry would leak state across conversations.
export function irisRegistry(options: IrisExtensionOptions): Registry {
	const registry = createRegistry();
	registry.install(irisExtension(options));
	return registry;
}
