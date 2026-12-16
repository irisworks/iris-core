// Runs the shared control-plane contract (../../../contract/contract.mjs) against Lite's real Worker.
// The same file runs against core in iris-runtime/test/contract.test.mjs.
import { afterEach, describe, expect, it } from "vitest";
import { runContract } from "../../../contract/contract.mjs";
import { createHarness, type Harness } from "./harness";

const TOKEN = "test-token"; // the harness's bearer token

describe("control-plane contract", () => {
	let harness: Harness;
	afterEach(() => harness?.dispose());

	const run = (fetchImpl: (url: string, init?: RequestInit) => Promise<Response>): Promise<string[]> =>
		runContract({ base: "http://localhost", token: TOKEN, side: "lite", fetchImpl });
	const through = (rewrite: (path: string) => string) => (url: string, init?: RequestInit) => {
		const { pathname, search } = new URL(url);
		return harness.dispatch(rewrite(pathname) + search, init);
	};

	it("matches the contract, apart from the listed gaps", async () => {
		harness = await createHarness();
		expect(await run(through((path) => path))).toEqual([]);
	});

	it("fails when a route changes", async () => {
		harness = await createHarness();
		// /stop moves to /halt, as if a PR renamed the route on Lite.
		const failures = await run(through((path) => path.replace("/stop", "/halt")));
		expect(failures).toEqual(["stop: status 404, want 200"]);
	});

	it("does not let a listed gap hide a different failure", async () => {
		harness = await createHarness();
		// Lite's attachments answer 201 (a listed gap). A 500 there is a new difference, not that gap.
		const broken = (url: string, init?: RequestInit) =>
			url.endsWith("/attachments") ? Promise.resolve(new Response("{}", { status: 500 })) : through((path) => path)(url, init);
		expect(await run(broken)).toEqual([
			'attachments: fails differently from its lite gap ("Lite answers 201 { path }, core answers 200 { local }"): status 500, want 200',
			"attachments, no X-Filename: status 500, want 400",
		]);
	});
});
