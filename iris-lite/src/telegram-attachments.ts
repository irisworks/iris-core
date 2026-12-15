import type { TgMessage } from "@irisworks/iris-runtime/telegram-format";

const MB = 1024 * 1024;
/** Telegram's getFile only serves files up to 20 MB, below the 25 MB upload cap, so this is the limit for a chat. */
export const TELEGRAM_FILE_LIMIT = 20 * MB;

export interface TgAttachment {
	kind: "document" | "photo" | "voice" | "audio" | "video";
	fileId: string;
	name: string;
	mime?: string;
	size?: number; // as Telegram declares it; absent for some files
}

type Declared = { file_id: string; file_name?: string; mime_type?: string; file_size?: number };

/** The file on a message, if any. A photo is the largest of its sizes; names are made up where Telegram gives none. */
export function attachmentOf(message: TgMessage): TgAttachment | undefined {
	const at = (kind: TgAttachment["kind"], file: Declared | undefined, ext: string, mime?: string): TgAttachment | undefined =>
		file && typeof file.file_id === "string"
			? { kind, fileId: file.file_id, name: file.file_name || `${kind}-${message.message_id}.${ext}`, mime: file.mime_type ?? mime, size: file.file_size }
			: undefined;
	const photo = (message.photo as (Declared & { width: number; height: number })[] | undefined)?.reduce<(Declared & { width: number; height: number }) | undefined>(
		(best, p) => (!best || p.width * p.height > best.width * best.height ? p : best),
		undefined,
	);
	return (
		at("document", message.document, "bin") ??
		at("photo", photo, "jpg", "image/jpeg") ??
		at("voice", message.voice, "ogg", "audio/ogg") ??
		at("audio", message.audio, "mp3") ??
		at("video", message.video, "mp4")
	);
}

const size = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < MB ? `${Math.round(bytes / 1024)} KB` : `${(bytes / MB).toFixed(1)} MB`);
const TIMEOUT_MS = 30_000; // a hung Telegram fetch must not hold the conversation
const tooBig = `That file is over Telegram's ${TELEGRAM_FILE_LIMIT / MB} MB limit for bots, so I can't download it. Send a smaller one.`;

/**
 * Downloads the file (getFile, then the file URL) and stores it with `store` (IrisChannel's attachment storage, so the
 * same names and caps apply). Returns the text for the agent, or a short reply for the chat. Never throws; the bot
 * token never appears in a reply or a log line.
 */
export async function receiveAttachment(
	att: TgAttachment,
	caption: string,
	token: string,
	store: (name: string, bytes: Uint8Array) => Promise<{ path: string } | { error: string }>,
	fetchFn: typeof fetch = fetch,
): Promise<{ text: string } | { reply: string }> {
	const failed = { reply: "I couldn't download that file from Telegram. Please try sending it again." };
	if (att.size !== undefined && att.size > TELEGRAM_FILE_LIMIT) return { reply: tooBig };
	try {
		const info = await fetchFn(`https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(att.fileId)}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
		const body = (await info.json().catch(() => undefined)) as { ok?: boolean; description?: string; result?: { file_path?: string } } | undefined;
		if (!body?.ok || !body.result?.file_path) {
			// Telegram answers "file is too big" for anything over its limit when it did not tell us the size up front.
			return /too big/i.test(body?.description ?? "") ? { reply: tooBig } : failed;
		}
		const file = await fetchFn(`https://api.telegram.org/file/bot${token}/${body.result.file_path}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
		if (!file.ok) return failed;
		const bytes = new Uint8Array(await file.arrayBuffer());
		const stored = await store(att.name, bytes);
		if ("error" in stored) return { reply: `I couldn't keep that file. ${stored.error}` };
		const note = `[Telegram ${att.kind} received: ${stored.path.split("/").pop()}, ${att.mime ?? "unknown type"}, ${size(bytes.length)}, saved at ${stored.path}]`;
		return { text: caption ? `${note}\n${caption}` : note };
	} catch (error) {
		console.error("telegram attachment failed", (error as Error)?.name); // not the message: it could carry the file URL, which holds the token
		return failed;
	}
}
