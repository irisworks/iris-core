import type { ToolRegistration } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { capError, DEFAULT_LIMITS, fileTools, fullnessNote, safeFileName, storeAttachment } from "../../src/tools/files";
import { nodeWorkspace } from "../node-workspace";

// Small caps so the tests need no 100 MB files.
const limits = { file: 100, total: 200 };

function setup() {
	const workspace = nodeWorkspace();
	const tools = new Map(fileTools(workspace, limits).map((tool) => [tool.name, tool]));
	// Runs a tool the way the harness does (it only needs the call id from the api).
	const run = async (name: string, args: object) => {
		const result = await (tools.get(name) as ToolRegistration).execute(args as never, { callId: "1" } as never, {} as never);
		const output = (result as { output: { text: string }[] }).output.map((block) => block.text).join("\n");
		return { output, isError: Boolean((result as { isError?: boolean }).isError) };
	};
	return { workspace, tools, run };
}

describe("file tools", () => {
	it("offers exactly read, ls, grep, write, edit and delete, replay-safe only when read-only", () => {
		const { tools } = setup();
		expect([...tools.keys()].sort()).toEqual(["delete", "edit", "grep", "ls", "read", "write"]);
		for (const [name, tool] of tools) expect(tool.replay).toBe(["read", "ls", "grep"].includes(name) ? "safe" : "unsafe");
	});

	it("writes, edits, reads, searches and deletes a file", async () => {
		const { run } = setup();
		expect((await run("write", { path: "/workspace/a.txt", content: "hello world" })).isError).toBe(false);
		expect((await run("edit", { path: "/workspace/a.txt", edits: [{ oldText: "world", newText: "there" }] })).isError).toBe(false);
		expect((await run("read", { path: "/workspace/a.txt" })).output).toBe("hello there");
		expect((await run("grep", { query: "there", path: "/workspace" })).output).toContain("a.txt");
		expect((await run("delete", { path: "/workspace/a.txt" })).isError).toBe(false);
		expect((await run("read", { path: "/workspace/a.txt" })).isError).toBe(true);
	});

	it("refuses a write over the per-file cap and changes nothing", async () => {
		const { run } = setup();
		const result = await run("write", { path: "/workspace/big.txt", content: "x".repeat(101) });
		expect(result.isError).toBe(true);
		expect(result.output).toContain("one file can be at most");
		expect((await run("read", { path: "/workspace/big.txt" })).isError).toBe(true);
	});

	it("refuses a write that would pass the total cap, and delete makes room again", async () => {
		const { run } = setup();
		await run("write", { path: "/workspace/a", content: "x".repeat(100) });
		await run("write", { path: "/workspace/b", content: "x".repeat(90) });
		const refused = await run("write", { path: "/workspace/c", content: "x".repeat(20) });
		expect(refused.isError).toBe(true);
		expect(refused.output).toContain("Delete files");
		expect((await run("read", { path: "/workspace/c" })).isError).toBe(true);

		await run("delete", { path: "/workspace/a" });
		expect((await run("write", { path: "/workspace/c", content: "x".repeat(20) })).isError).toBe(false);
	});

	it("lets a file be rewritten at full size: the old copy does not count twice", async () => {
		const { run } = setup();
		await run("write", { path: "/workspace/a", content: "x".repeat(100) });
		await run("write", { path: "/workspace/b", content: "x".repeat(90) });
		expect((await run("write", { path: "/workspace/a", content: "y".repeat(100) })).isError).toBe(false);
	});

	it("refuses an edit that would grow past the total cap", async () => {
		const { run } = setup();
		await run("write", { path: "/workspace/a", content: "x".repeat(100) });
		await run("write", { path: "/workspace/b", content: "x".repeat(90) });
		const result = await run("edit", { path: "/workspace/a", edits: [{ oldText: "x", newText: "y".repeat(50) }] });
		expect(result.isError).toBe(true);
		expect((await run("read", { path: "/workspace/a" })).output).toBe("x".repeat(100));
	});

	it("lets an edit that does not grow the file through when the workspace is full", async () => {
		const { run } = setup();
		await run("write", { path: "/workspace/a", content: `AB${"x".repeat(98)}` });
		await run("write", { path: "/workspace/b", content: "x".repeat(100) });
		expect((await run("edit", { path: "/workspace/a", edits: [{ oldText: "AB", newText: "CD" }] })).isError).toBe(false);
		expect((await run("edit", { path: "/workspace/a", edits: [{ oldText: "CD", newText: "E" }] })).isError).toBe(false);
	});

	it("refuses edits that grow a file past the per-file cap", async () => {
		const { run } = setup();
		await run("write", { path: "/workspace/a", content: "x".repeat(90) });
		const result = await run("edit", { path: "/workspace/a", edits: [{ oldText: "x", newText: "y".repeat(30) }] });
		expect(result.isError).toBe(true);
		expect(result.output).toContain("one file can be at most");
	});

	it("keeps two writes at once from passing the total cap together", async () => {
		const { run } = setup();
		await run("write", { path: "/workspace/a", content: "x".repeat(100) });
		await run("write", { path: "/workspace/b", content: "x".repeat(60) });
		const [one, two] = await Promise.all([
			run("write", { path: "/workspace/c", content: "x".repeat(30) }),
			run("write", { path: "/workspace/d", content: "x".repeat(30) }),
		]);
		expect([one.isError, two.isError].sort()).toEqual([false, true]);
	});

	it("warns in the tool result once the workspace is over 80% full", async () => {
		const { run } = setup();
		expect((await run("write", { path: "/workspace/a", content: "x".repeat(100) })).output).not.toContain("full");
		expect((await run("write", { path: "/workspace/b", content: "x".repeat(70) })).output).toContain("% full");
	});
});

describe("storeAttachment", () => {
	it("stores a file under /workspace/attachments, readable by the tools", async () => {
		const { workspace, run } = setup();
		const stored = await storeAttachment(workspace, "notes.txt", new TextEncoder().encode("hi"), limits);
		expect(stored).toEqual({ path: "/workspace/attachments/notes.txt" });
		expect((await run("read", { path: "/workspace/attachments/notes.txt" })).output).toBe("hi");
	});

	it("keeps only the file name, and never overwrites an earlier upload", async () => {
		const { workspace } = setup();
		const bytes = new Uint8Array(1);
		expect(await storeAttachment(workspace, "../../etc/passwd", bytes, limits)).toEqual({ path: "/workspace/attachments/passwd" });
		expect(await storeAttachment(workspace, "a/b/report.pdf", bytes, limits)).toEqual({ path: "/workspace/attachments/report.pdf" });
		expect(await storeAttachment(workspace, "report.pdf", bytes, limits)).toEqual({ path: "/workspace/attachments/report-1.pdf" });
	});

	it("refuses an upload over a cap", async () => {
		const { workspace } = setup();
		expect(await storeAttachment(workspace, "big", new Uint8Array(101), limits)).toHaveProperty("error");
		await storeAttachment(workspace, "a", new Uint8Array(100), limits);
		await storeAttachment(workspace, "b", new Uint8Array(90), limits);
		expect(await storeAttachment(workspace, "c", new Uint8Array(20), limits)).toHaveProperty("error");
	});
});

describe("limits and names", () => {
	it("uses core's 25 MB upload cap and a 100 MB total", () => {
		expect(DEFAULT_LIMITS).toEqual({ file: 25 * 1024 * 1024, total: 100 * 1024 * 1024 });
	});

	it("only warns from 80%", () => {
		expect(fullnessNote(79, { file: 100, total: 100 })).toBeUndefined();
		expect(fullnessNote(80, { file: 100, total: 100 })).toContain("80% full");
		expect(capError(0, 0, 10, { file: 100, total: 100 })).toBeUndefined();
	});

	it("sanitises names", () => {
		expect(safeFileName("..\\..\\x.txt")).toBe("x.txt");
		expect(safeFileName("/")).toBe("file");
		expect(safeFileName(".env")).toBe("env");
		expect(safeFileName("a\u0000b\nc.txt")).toBe("abc.txt");
		expect(safeFileName("x".repeat(500))).toHaveLength(120);
	});
});
