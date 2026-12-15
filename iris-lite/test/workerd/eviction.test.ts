// Acceptance criterion (M1.10): "a test proves the transcript survives a
// simulated eviction." simulateEviction drops the Durable Objects (disposes
// Miniflare) and recreates them pointed at the same persisted storage - the
// real thing an idle object's eviction and later wake does.
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, simulateEviction, simulateRedeploy, type Harness } from "./harness";

describe("simulated eviction and redeploy", () => {
	let harness: Harness;
	afterEach(() => harness?.dispose());

	it("a conversation's transcript survives a simulated eviction", async () => {
		harness = await createHarness();
		const { id } = await harness.createSession();
		await harness.sendMessage(id, "hello");

		const before = await harness.readHistory(id);
		expect(before.history.length).toBeGreaterThan(0);

		harness = await simulateEviction(harness);

		const after = await harness.readHistory(id);
		expect(after.history).toEqual(before.history);
	});

	it("a conversation's transcript, and an encrypted secret, survive a simulated redeploy", async () => {
		harness = await createHarness();
		const { id } = await harness.createSession();
		await harness.sendMessage(id, "hello");
		const workspace = (await harness.stub("IRIS_WORKSPACE", "workspace")) as unknown as {
			setSecret(name: string, value: string): Promise<void>;
			getSecret(name: string): Promise<string | undefined>;
		};
		await workspace.setSecret("api-key", "sk-test-123");

		harness = await simulateRedeploy(harness);

		const history = await harness.readHistory(id);
		expect(history.history.length).toBeGreaterThan(0);
		const workspaceAfter = (await harness.stub("IRIS_WORKSPACE", "workspace")) as unknown as {
			getSecret(name: string): Promise<string | undefined>;
		};
		expect(await workspaceAfter.getSecret("api-key")).toBe("sk-test-123");
	});
});
