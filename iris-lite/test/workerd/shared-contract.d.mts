/** A known difference on one side: the step fails there with a problem starting with `is`. */
export interface Gap {
	is: string;
	why: string;
}

export interface Step {
	name: string;
	method: string;
	path: string;
	auth?: boolean;
	headers?: Record<string, string>;
	body?: unknown;
	raw?: string;
	status: number;
	fields?: Record<string, unknown>;
	sse?: boolean;
	capture?: string;
	gaps?: { core?: Gap; lite?: Gap };
}

export const steps: Step[];

/** Runs every step against `base`; returns the failures, empty when the side matches the contract and its gaps. */
export function runContract(options: {
	base: string;
	token: string;
	side: "core" | "lite";
	fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
}): Promise<string[]>;
