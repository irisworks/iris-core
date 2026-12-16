// Proves SecretStore genuinely round-trips a secret through a real IrisWorkspace
// Durable Object in actual workerd (Miniflare), not just the node:sqlite
// simulation secret-store.test.ts uses. Ported from the old test/workerd/
// run-secrets.mjs script (M1.10).
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness";
import type { SecretMeta } from "../../src/secrets/secret-store";

describe("SecretStore, in a real Durable Object", () => {
	let harness: Harness;
	afterEach(() => harness?.dispose());

	it("round-trips a secret, and list() never leaks the value, iv or ciphertext", async () => {
		harness = await createHarness();
		const workspace = (await harness.stub("IRIS_WORKSPACE", "test-workspace")) as unknown as {
			setSecret(name: string, value: string, options?: { proxyOnly?: boolean }): Promise<void>;
			getSecret(name: string): Promise<string | undefined>;
			listSecrets(): Promise<(SecretMeta & { name: string; decryptable: boolean })[]>;
		};

		await workspace.setSecret("github-token", "ghp_abc123", { proxyOnly: true });
		const value = await workspace.getSecret("github-token");
		const list = await workspace.listSecrets();

		expect(value).toBe("ghp_abc123");
		expect(list).toHaveLength(1);
		const [meta] = list;
		expect(meta.name).toBe("github-token");
		expect(meta.proxyOnly).toBe(true);
		expect(meta.decryptable).toBe(true);
		for (const key of ["value", "iv", "ciphertext"]) expect(meta).not.toHaveProperty(key);
	});
});
