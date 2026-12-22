// One shared way to run iris-lite's real Worker (both Durable Objects, real
// SQLite storage, real cross-object RPC) in Miniflare, for tests that need
// something a plain-Node fake can't prove. Every later feature adds a test
// file here instead of hand-rolling its own esbuild/Miniflare bootstrapping.
//
// IRIS_MODEL_PROVIDER: "stub" (the default binding below) is live-models.ts's
// escape hatch: a conversation gets a scripted answer instead of needing a
// real provider key.
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { Miniflare } from "miniflare";
import type { HistoryEntryWire } from "../../src/agent/messages";

const irisLiteRoot = fileURLToPath(new URL("../../", import.meta.url));
const TOKEN = "test-token";

let cachedScript: string | undefined;

/** Bundles the real Worker entry. Cached, since every harness in a test run bundles the same source - pass `fresh: true` (simulateRedeploy) to force a rebuild. */
async function buildScript(fresh = false): Promise<string> {
	if (cachedScript && !fresh) return cachedScript;
	const built = await esbuild.build({
		entryPoints: [`${irisLiteRoot}src/index.ts`],
		bundle: true,
		write: false,
		format: "esm",
		platform: "browser",
		conditions: ["workerd", "worker"],
		external: ["cloudflare:*", "node:*"],
	});
	cachedScript = built.outputFiles[0].text;
	return cachedScript;
}

export interface SyncMessageResult {
	text?: string;
	sessionId: string;
	status: "done" | "unanswered";
	reason?: string;
	detail?: string;
}

export interface AsyncMessageResult {
	operationId: string;
}

export interface Harness {
	/** The persisted-storage directory backing this harness's Durable Objects - pass to simulateEviction/simulateRedeploy to reuse it. */
	readonly persistPath: string;
	/** The exact bindings this harness was created with (a fresh IRIS_ENCRYPTION_KEY, if none was given) - simulateEviction/simulateRedeploy reuse these, since a changed encryption key would make stored secrets unreadable. */
	readonly bindings: Record<string, string>;
	/** Raw fetch against the Worker, with the bearer token set. Everything else below is built on this. */
	callRoute(path: string, init?: RequestInit): Promise<Response>;
	/** Raw fetch against the Worker with the headers exactly as given - no token added, for tests of the auth check itself. */
	dispatch(path: string, init?: RequestInit): Promise<Response>;
	/** A Durable Object stub by binding and name, for RPC methods with no HTTP route yet (e.g. secrets, before M2.9/M2.6 add one). */
	stub(binding: "IRIS_CHANNEL" | "IRIS_WORKSPACE", name: string): Promise<DurableObjectStub>;
	createSession(body?: { userId?: string; title?: string; metadata?: Record<string, unknown> }): Promise<{ id: string }>;
	/** Sync by default (waits for the answer); pass `{ wait: false }` for async mode (202 + operationId - poll `/sessions/:id/operations/:opId` via callRoute yourself). */
	sendMessage(id: string, text: string, options?: { wait?: true; operationId?: string }): Promise<SyncMessageResult>;
	sendMessage(id: string, text: string, options: { wait: false; operationId?: string }): Promise<AsyncMessageResult>;
	readHistory(id: string): Promise<{ history: HistoryEntryWire[] }>;
	dispose(): Promise<void>;
}

export interface HarnessOptions {
	/** Reuses an existing persist directory (simulateEviction/simulateRedeploy's own mechanism) - a fresh temp dir otherwise. */
	persistPath?: string;
	/** Merged over the defaults (IRIS_API_TOKEN, IRIS_MODEL_PROVIDER: "stub"); set IRIS_MODEL_PROVIDER to override the stub. */
	bindings?: Record<string, string>;
	/** Rebuilds the Worker bundle fresh instead of reusing the cached one - simulateRedeploy's own flag. */
	freshBuild?: boolean;
}

/** A fresh Worker instance: real IRIS_CHANNEL/IRIS_WORKSPACE Durable Objects, real SQLite, a temp persist directory unless one is given. */
export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
	const persistPath = options.persistPath ?? mkdtempSync(join(tmpdir(), "iris-lite-harness-"));
	const script = await buildScript(options.freshBuild);
	const bindings = {
		IRIS_API_TOKEN: TOKEN,
		IRIS_MODEL_PROVIDER: "stub",
		IRIS_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
		...options.bindings,
	};
	const mf = new Miniflare({
		modules: [{ type: "ESModule", path: "index.mjs", contents: script }],
		compatibilityDate: "2026-08-06", // newest date this Miniflare's bundled workerd binary supports
		compatibilityFlags: ["nodejs_compat"],
		durableObjects: {
			IRIS_CHANNEL: { className: "IrisChannel", useSQLite: true },
			IRIS_WORKSPACE: { className: "IrisWorkspace", useSQLite: true },
		},
		durableObjectsPersist: persistPath,
		// Never actually invoked here (IRIS_MODEL_PROVIDER: "stub" bypasses real model calls,
		// and nothing in this suite calls web_fetch/web_search) - just needs to exist, since
		// AI is a required Env field and the webFetchTool/webSearchTool options eagerly
		// validate that a binding or source was given.
		ai: { binding: "AI" },
		bindings,
	});

	function callRoute(path: string, init: RequestInit = {}): Promise<Response> {
		const headers = new Headers(init.headers);
		headers.set("Authorization", `Bearer ${TOKEN}`);
		return mf.dispatchFetch(`http://localhost${path}`, { ...init, headers });
	}

	function dispatch(path: string, init: RequestInit = {}): Promise<Response> {
		return mf.dispatchFetch(`http://localhost${path}`, init);
	}

	async function json(response: Response): Promise<never> {
		throw new Error(`unexpected ${response.status}: ${await response.text()}`);
	}

	return {
		persistPath,
		bindings,
		callRoute,
		dispatch,
		async stub(binding, name) {
			const ns = await mf.getDurableObjectNamespace(binding);
			return ns.get(ns.idFromName(name));
		},
		async createSession(body = {}) {
			const res = await callRoute("/sessions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
			if (res.status !== 201) return json(res);
			return res.json();
		},
		async sendMessage(id: string, text: string, options: { wait?: boolean; operationId?: string } = {}) {
			const headers: Record<string, string> = { "Content-Type": "application/json" };
			if (options.operationId) headers["X-Iris-Request-Id"] = options.operationId;
			const res = await callRoute(`/sessions/${id}/message`, {
				method: "POST",
				headers,
				body: JSON.stringify({ text, wait: options.wait }),
			});
			if (res.status !== 200 && res.status !== 202) return json(res);
			return res.json();
		},
		async readHistory(id) {
			const res = await callRoute(`/sessions/${id}/history`);
			if (res.status !== 200) return json(res);
			return res.json();
		},
		dispose: () => mf.dispose(),
	};
}

/**
 * Drops this harness's Durable Objects (disposes Miniflare) and recreates
 * them from the same persisted storage - proves a transcript survives an
 * eviction, same code, same data.
 */
export async function simulateEviction(harness: Harness): Promise<Harness> {
	await harness.dispose();
	return createHarness({ persistPath: harness.persistPath, bindings: harness.bindings });
}

/**
 * Same storage-survives mechanism as simulateEviction, but also rebuilds the
 * Worker bundle fresh - a redeploy ships new code against the same data,
 * where an eviction is the same code waking back up.
 */
export async function simulateRedeploy(harness: Harness): Promise<Harness> {
	await harness.dispose();
	return createHarness({ persistPath: harness.persistPath, bindings: harness.bindings, freshBuild: true });
}
