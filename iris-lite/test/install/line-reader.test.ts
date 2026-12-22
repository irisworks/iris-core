import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { LineReader } from "../../scripts/install.mjs";

/** A minimal fake stdin: an EventEmitter with the one method/no-op LineReader actually uses. */
function fakeInput() {
	const input = new EventEmitter() as EventEmitter & { setEncoding: () => void };
	input.setEncoding = () => {};
	return input as unknown as NodeJS.ReadStream & { fd: 0 };
}

function fakeOutput() {
	const written: string[] = [];
	return { write: (chunk: string) => written.push(chunk), written } as unknown as NodeJS.WriteStream & { fd: 1 } & { written: string[] };
}

describe("LineReader", () => {
	it("resolves two sequential question() calls, the exact scenario node:readline fails at over piped stdin", async () => {
		const input = fakeInput();
		const reader = new LineReader(input, fakeOutput());

		const first = reader.question("Q1: ");
		input.emit("data", "foo\n");
		expect(await first).toBe("foo");

		const second = reader.question("Q2: ");
		input.emit("data", "bar\n");
		expect(await second).toBe("bar");
	});

	it("handles a line arriving split across two chunks", async () => {
		const input = fakeInput();
		const reader = new LineReader(input, fakeOutput());
		const pending = reader.question("Q: ");
		input.emit("data", "fo");
		input.emit("data", "o\n");
		expect(await pending).toBe("foo");
	});

	it("handles two lines arriving in a single chunk, resolving each question in order", async () => {
		const input = fakeInput();
		const reader = new LineReader(input, fakeOutput());
		const first = reader.question("Q1: ");
		const second = reader.question("Q2: ");
		input.emit("data", "foo\nbar\n");
		expect(await first).toBe("foo");
		expect(await second).toBe("bar");
	});

	it("strips a trailing \\r, for input piped from a CRLF source", async () => {
		const input = fakeInput();
		const reader = new LineReader(input, fakeOutput());
		const pending = reader.question("Q: ");
		input.emit("data", "foo\r\n");
		expect(await pending).toBe("foo");
	});

	it("writes the prompt to the given output before awaiting a line", () => {
		const input = fakeInput();
		const output = fakeOutput();
		const reader = new LineReader(input, output);
		reader.question("Account id: ");
		expect(output.written).toEqual(["Account id: "]);
	});

	it("resolves a pending question with an empty string when stdin ends, so an unattended run does not hang", async () => {
		const input = fakeInput();
		const reader = new LineReader(input, fakeOutput());
		const pending = reader.question("Q: ");
		input.emit("end");
		expect(await pending).toBe("");
	});

	it("answers a question asked after stdin already ended with an empty string, after any lines still buffered", async () => {
		const input = fakeInput();
		const reader = new LineReader(input, fakeOutput());
		input.emit("data", "foo\n");
		input.emit("end");
		expect(await reader.question("Q1: ")).toBe("foo");
		expect(await reader.question("Q2: ")).toBe("");
	});
});
