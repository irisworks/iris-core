import { afterEach, describe, it } from "vitest";
import { checkSessionsContract } from "./contract";
import { createHarness, type Harness } from "./harness";

describe("sessions API contract (status codes, error shape, request id echo)", () => {
	let harness: Harness;
	afterEach(() => harness?.dispose());

	it("holds for iris-lite", async () => {
		harness = await createHarness();
		await checkSessionsContract((path, init) => harness.callRoute(path, init));
	});
});
