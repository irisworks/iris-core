import { createRegistry, type Registry } from "@earendil-works/pi-durable";

// Empty for now - M2.1 installs the constitution and channel tools here.
// Called fresh per object; a shared registry would leak state across
// conversations.
export function irisRegistry(): Registry {
	return createRegistry();
}
