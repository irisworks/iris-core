import { describe, expect, it } from "vitest";
import { storeAttachment } from "../../../src/tools/files";
import { attachmentOf, receiveAttachment, TELEGRAM_FILE_LIMIT } from "../../../src/transports/telegram/telegram-attachments";
import { nodeWorkspace } from "../../node-workspace";

const msg = (extra: object) => ({ message_id: 7, date: 1, chat: { id: 42, type: "private" }, ...extra });

/** A fake Bot API: getFile answers for known ids, the file URL serves the bytes. Records every URL fetched. */
function fakeTelegram(files: Record<string, Uint8Array>, options: { getFileError?: string; downloadStatus?: number } = {}) {
	const urls: string[] = [];
	const fetchFn = (async (url: string) => {
		urls.push(url);
		if (url.includes("/getFile")) {
			const id = new URL(url).searchParams.get("file_id")!;
			if (options.getFileError) return Response.json({ ok: false, description: options.getFileError });
			return files[id] ? Response.json({ ok: true, result: { file_path: `docs/${id}` } }) : Response.json({ ok: false, description: "wrong file_id" });
		}
		const bytes = files[url.split("/").pop()!];
		return options.downloadStatus ? new Response("x", { status: options.downloadStatus }) : new Response(bytes);
	}) as typeof fetch;
	return { fetchFn, urls };
}

describe("attachmentOf", () => {
	it("detects each kind and names the ones Telegram does not", () => {
		expect(attachmentOf(msg({ document: { file_id: "d", file_name: "a.pdf", mime_type: "application/pdf", file_size: 5 } }) as never)).toEqual({ kind: "document", fileId: "d", name: "a.pdf", mime: "application/pdf", size: 5 });
		expect(attachmentOf(msg({ voice: { file_id: "v" } }) as never)).toMatchObject({ kind: "voice", name: "voice-7.ogg", mime: "audio/ogg" });
		expect(attachmentOf(msg({ audio: { file_id: "a", file_name: "s.mp3" } }) as never)).toMatchObject({ kind: "audio", name: "s.mp3" });
		expect(attachmentOf(msg({ video: { file_id: "m" } }) as never)).toMatchObject({ kind: "video", name: "video-7.mp4" });
		expect(attachmentOf(msg({ text: "hi" }) as never)).toBeUndefined();
	});

	it("takes the largest photo size", () => {
		const photo = [{ file_id: "s", width: 90, height: 90 }, { file_id: "l", width: 1280, height: 960 }, { file_id: "m", width: 320, height: 240 }];
		expect(attachmentOf(msg({ photo }) as never)).toMatchObject({ kind: "photo", fileId: "l", name: "photo-7.jpg" });
	});
});

describe("receiveAttachment", () => {
	const store = (workspace = nodeWorkspace()) => (name: string, bytes: Uint8Array) => storeAttachment(workspace, name, bytes);

	it("stores a document where the agent can read it, and says where, with the caption", async () => {
		const workspace = nodeWorkspace();
		const t = fakeTelegram({ d: new TextEncoder().encode("hello file") });
		const att = attachmentOf(msg({ document: { file_id: "d", file_name: "../notes.txt", mime_type: "text/plain" } }) as never)!;
		const result = await receiveAttachment(att, "please summarise", "TOKEN", store(workspace), t.fetchFn);
		expect(result).toEqual({ text: "[Telegram document received: notes.txt, text/plain, 10 B, saved at /workspace/attachments/notes.txt]\nplease summarise" });
		expect(await workspace.fs.readFile("/workspace/attachments/notes.txt", { encoding: "utf8" })).toBe("hello file");
		expect(t.urls[1]).toBe("https://api.telegram.org/file/botTOKEN/docs/d");
	});

	it("stores a photo and a voice note as files", async () => {
		const workspace = nodeWorkspace();
		const t = fakeTelegram({ p: new Uint8Array([1, 2, 3]), v: new Uint8Array([65, 66]) });
		const photo = await receiveAttachment(attachmentOf(msg({ photo: [{ file_id: "p", width: 1, height: 1 }] }) as never)!, "", "T", store(workspace), t.fetchFn);
		const voice = await receiveAttachment(attachmentOf(msg({ voice: { file_id: "v" } }) as never)!, "", "T", store(workspace), t.fetchFn);
		expect(photo).toMatchObject({ text: expect.stringContaining("saved at /workspace/attachments/photo-7.jpg") });
		expect(voice).toMatchObject({ text: expect.stringContaining("saved at /workspace/attachments/voice-7.ogg") });
		expect(await workspace.fs.readFile("/workspace/attachments/voice-7.ogg", { encoding: "utf8" })).toBe("AB");
	});

	it("replies, without downloading, when Telegram says the file is over 20 MB", async () => {
		const t = fakeTelegram({});
		const att = attachmentOf(msg({ document: { file_id: "big", file_name: "big.zip", file_size: TELEGRAM_FILE_LIMIT + 1 } }) as never)!;
		const result = await receiveAttachment(att, "", "T", store(), t.fetchFn);
		expect(result).toEqual({ reply: expect.stringContaining("20 MB") });
		expect(t.urls).toEqual([]);
	});

	it("replies when getFile itself says the file is too big (no size declared)", async () => {
		const t = fakeTelegram({}, { getFileError: "Bad Request: file is too big" });
		const result = await receiveAttachment({ kind: "video", fileId: "x", name: "v.mp4" }, "", "T", store(), t.fetchFn);
		expect(result).toEqual({ reply: expect.stringContaining("20 MB") });
	});

	it("replies when the workspace cap refuses the file", async () => {
		const t = fakeTelegram({ d: new Uint8Array(10) });
		const result = await receiveAttachment({ kind: "document", fileId: "d", name: "a.bin" }, "", "T", async () => ({ error: "The workspace is full." }), t.fetchFn);
		expect(result).toEqual({ reply: "I couldn't keep that file. The workspace is full." });
	});

	it("replies, never throws, and never leaks the token when the download fails", async () => {
		const log = (await import("vitest")).vi.spyOn(console, "error").mockImplementation(() => {});
		const down = fakeTelegram({ d: new Uint8Array(1) }, { downloadStatus: 500 });
		const throwing = (() => Promise.reject(new TypeError("fetch failed https://api.telegram.org/file/botSECRET/x"))) as typeof fetch;
		const att = { kind: "document", fileId: "d", name: "a.bin" } as const;
		for (const fetchFn of [down.fetchFn, throwing, fakeTelegram({}).fetchFn]) {
			const result = await receiveAttachment(att, "", "SECRET", store(), fetchFn);
			expect(result).toEqual({ reply: expect.stringContaining("couldn't download") });
		}
		expect(JSON.stringify(log.mock.calls)).not.toContain("SECRET");
		log.mockRestore();
	});
});
