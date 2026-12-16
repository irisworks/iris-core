import type { Workspace } from "@cloudflare/computer";
import { createPiTools } from "@cloudflare/computer/tools/pi-ai";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { DEFAULT_MAX_UPLOAD_BYTES } from "@irisworks/iris-runtime/api-helpers";

const MB = 1024 * 1024;
export interface Limits {
	file: number; // one write or upload
	total: number; // all files in one conversation
}
export const DEFAULT_LIMITS: Limits = { file: DEFAULT_MAX_UPLOAD_BYTES, total: 100 * MB }; // 25 MB as core, 100 MB
const WARN_AT = 0.8;
const ATTACHMENT_DIR = "/workspace/attachments";

const mb = (bytes: number) => (bytes / MB).toFixed(1);

/** Why a write is refused, or `undefined` when it fits. `existing` is what the write replaces. */
export function capError(used: number, existing: number, adding: number, limits = DEFAULT_LIMITS): string | undefined {
	if (adding > limits.file) return `This is ${mb(adding)} MB but one file can be at most ${mb(limits.file)} MB.`;
	const after = used - existing + adding;
	if (after > limits.total) {
		return `The workspace would be ${mb(after)} MB but it holds at most ${mb(limits.total)} MB. Delete files you no longer need with the delete tool (save a summary to memory first if it matters).`;
	}
}

/** A warning for the tool result once the workspace is nearly full. */
export function fullnessNote(used: number, limits = DEFAULT_LIMITS): string | undefined {
	if (used < limits.total * WARN_AT) return undefined;
	return `Note: the workspace is ${Math.round((used / limits.total) * 100)}% full (${mb(used)} of ${mb(limits.total)} MB). Delete files you no longer need.`;
}

/** The file's own name: no directories, no control characters, never hidden or empty. */
export function safeFileName(name: string): string {
	const base = name.split(/[\\/]/).pop() ?? "";
	// eslint-disable-next-line no-control-regex
	const clean = base.replace(/[\u0000-\u001f\u007f]/g, "").trim().replace(/^\.+/, "").slice(0, 120);
	return clean || "file";
}

// Nominal sizes of every file: an upper bound, since the store shares identical content. `vfs_nodes` is
// the package's own table: the cap tests fail if a package update changes it, so bump the pin on purpose.
const usedBytes = (workspace: Workspace) =>
	workspace.db.scalar<number>("SELECT COALESCE(SUM(size), 0) FROM vfs_nodes WHERE type = 'file'") ?? 0;

const sizeOf = async (workspace: Workspace, path: string) => {
	try {
		return (await workspace.fs.stat(path)).size;
	} catch {
		return 0; // not there yet
	}
};

const byteLength = (text: string) => new TextEncoder().encode(text).length;

// The cap check and the write are separate awaits, so two writes at once (parallel tool calls, an
// upload during a write) could both pass the check. One queue per workspace makes each check-and-write whole.
const queues = new WeakMap<Workspace, Promise<unknown>>();
function exclusive<T>(workspace: Workspace, work: () => Promise<T>): Promise<T> {
	const result = (queues.get(workspace) ?? Promise.resolve()).then(work, work);
	queues.set(workspace, result.catch(() => {}));
	return result;
}

const TOOLS = ["read", "write", "edit", "ls", "grep", "delete"];
const READ_ONLY = new Set(["read", "ls", "grep"]); // safe to run again after a crash

/** Checked before write and edit run. An edit's growth is its new text minus the old text it replaces. */
async function guard(workspace: Workspace, name: string, args: any, limits: Limits): Promise<string | undefined> {
	const used = usedBytes(workspace);
	if (name === "write" && typeof args?.path === "string" && typeof args?.content === "string") {
		return capError(used, await sizeOf(workspace, args.path), byteLength(args.content), limits);
	}
	if (name === "edit" && typeof args?.path === "string" && Array.isArray(args?.edits)) {
		const text = (value: unknown) => (typeof value === "string" ? byteLength(value) : 0);
		const growth = args.edits.reduce((sum: number, e: any) => sum + text(e?.newText) - text(e?.oldText), 0);
		if (growth <= 0) return undefined; // an edit that does not grow the file cannot break a cap
		// shortcut: fuzzy matching can replace slightly different text than oldText; this is an estimate. Exact enough for a cap.
		const size = await sizeOf(workspace, args.path);
		return capError(used, size, size + growth, limits);
	}
}

/**
 * The workspace tools as Pi tool registrations. `createPiTools` returns declarations and one
 * `execute`, so each tool is paired with it by name (the reference app's adapter does the same).
 */
export function fileTools(workspace: Workspace, limits = DEFAULT_LIMITS): ToolRegistration[] {
	const { tools, execute } = createPiTools({ workspace, write: { maxBytes: limits.file } });
	return tools
		.filter((tool) => TOOLS.includes(tool.name))
		.map((tool): ToolRegistration => ({
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters,
			...(tool.constrainedSampling ? { constrainedSampling: tool.constrainedSampling } : {}),
			replay: READ_ONLY.has(tool.name) ? "safe" : "unsafe",
			async execute(args, api, context) {
				const run = async () => {
					const refused = await guard(workspace, tool.name, args, limits);
					if (refused) return { output: [{ type: "text" as const, text: refused }], isError: true };
					const { content, isError } = await execute({ id: api.callId, name: tool.name, arguments: args }, { abortSignal: context.abortSignal });
					const note = !isError && (tool.name === "write" || tool.name === "edit") ? fullnessNote(usedBytes(workspace), limits) : undefined;
					return { output: note ? [...content, { type: "text" as const, text: note }] : content, isError };
				};
				return READ_ONLY.has(tool.name) || tool.name === "delete" ? run() : exclusive(workspace, run);
			},
		}));
}

/** Stores an uploaded file under /workspace/attachments and returns its path, or the reason it was refused. */
export function storeAttachment(
	workspace: Workspace,
	name: string,
	bytes: Uint8Array,
	limits = DEFAULT_LIMITS,
): Promise<{ path: string } | { error: string }> {
	return exclusive(workspace, () => store(workspace, name, bytes, limits));
}

/** Reads a file already in the workspace as bytes, for transcribe_audio. `fs.readFile` returns a stream. */
export async function readAttachment(workspace: Workspace, path: string): Promise<Uint8Array> {
	const stream = await workspace.fs.readFile(path);
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function store(workspace: Workspace, name: string, bytes: Uint8Array, limits: Limits): Promise<{ path: string } | { error: string }> {
	const error = capError(usedBytes(workspace), 0, bytes.length, limits);
	if (error) return { error };
	await workspace.fs.mkdir(ATTACHMENT_DIR, { recursive: true });
	const clean = safeFileName(name);
	const dot = clean.lastIndexOf(".");
	const [stem, ext] = dot > 0 ? [clean.slice(0, dot), clean.slice(dot)] : [clean, ""];
	for (let n = 0; n < 1000; n++) {
		const path = `${ATTACHMENT_DIR}/${n === 0 ? clean : `${stem}-${n}${ext}`}`;
		try {
			await workspace.fs.writeFile(path, bytes, { exclusive: true }); // never overwrites an earlier upload
			return { path };
		} catch (e) {
			if ((e as { code?: string }).code !== "EEXIST") throw e;
		}
	}
	return { error: "Too many files with that name." };
}
