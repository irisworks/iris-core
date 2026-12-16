import { defineTool } from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { redactKnownSecrets } from "@irisworks/iris-runtime/redact";
import { fetchWithService, type SecretReader } from "./service-fetch";

const MAX_BODY_CHARS = 20_000;
const text = (t: string) => ({ output: [{ type: "text" as const, text: t }] });

async function readResponse(response: Response): Promise<string> {
	return redactKnownSecrets(await response.text()).slice(0, MAX_BODY_CHARS);
}

/** Reads one file already stored in this conversation's workspace, for transcribe_audio. */
export interface AudioReader {
	read(path: string): Promise<Uint8Array>;
}

/** Calls the GitHub REST API with the stored GITHUB-TOKEN. There is no git/filesystem in a Worker, so unlike the self-hosted skill this calls the API directly instead of pushing a local clone. */
export function githubTool(secrets: SecretReader) {
	return defineTool({
		name: "github",
		description:
			"Call the GitHub REST API (api.github.com) with your stored GITHUB-TOKEN. method defaults to GET. path starts with /, e.g. /repos/owner/repo/issues or /repos/owner/repo/issues/1/comments. body, when given, is sent as JSON.",
		parameters: obj({ method: opt(oneOf(["GET", "POST", "PUT", "PATCH", "DELETE"] as const)), path: str(), body: opt(str()) }),
		execute: async ({ method, path, body }) => {
			const response = await fetchWithService(secrets, "github", path, {
				method: method ?? "GET",
				headers: { accept: "application/vnd.github+json", ...(body ? { "content-type": "application/json" } : {}) },
				body,
			});
			return text(`${response.status} ${response.statusText}\n${await readResponse(response)}`);
		},
	});
}

/** Sends an email via Resend with the stored RESEND-API-KEY, exactly as the self-hosted send-email skill does. */
export function sendEmailTool(secrets: SecretReader, from: string) {
	return defineTool({
		name: "send_email",
		description: `Send an email via Resend from ${from}. Use to reach a human outside the chat (escalation, reports, alerts). Needs the RESEND-API-KEY secret.`,
		parameters: obj({ to: str(), subject: str(), body: str(), html: opt(str()) }),
		execute: async ({ to, subject, body, html }) => {
			const payload = JSON.stringify({ from, to: [to], subject, text: body, ...(html ? { html } : {}) });
			const response = await fetchWithService(secrets, "resend", "/emails", { method: "POST", headers: { "content-type": "application/json" }, body: payload });
			const out = await readResponse(response);
			if (!response.ok) throw new Error(`Resend API error ${response.status}: ${out}`);
			return text(`Sent. ${out}`);
		},
	});
}

/** Searches the web via Perplexity (sonar-pro) with the stored PERPLEXITY-API-KEY, exactly as the self-hosted search-web skill does. */
export function searchWebTool(secrets: SecretReader) {
	return defineTool({
		name: "search_web",
		description: "Search the web via Perplexity for sourced, up-to-date information. Returns a summarized answer with citations. Needs the PERPLEXITY-API-KEY secret.",
		parameters: obj({ query: str() }),
		execute: async ({ query }) => {
			const payload = JSON.stringify({
				model: "sonar-pro",
				messages: [
					{ role: "system", content: "Be concise and factual. Include citations when relevant." },
					{ role: "user", content: query },
				],
				max_tokens: 1000,
				temperature: 0.2,
			});
			const response = await fetchWithService(secrets, "perplexity", "/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: payload });
			const bodyText = await response.text();
			if (!response.ok) throw new Error(`Perplexity API error ${response.status}: ${redactKnownSecrets(bodyText).slice(0, MAX_BODY_CHARS)}`);
			let parsed: { choices?: { message?: { content?: string } }[]; citations?: string[] };
			try {
				parsed = JSON.parse(bodyText);
			} catch {
				throw new Error("Perplexity API returned an unparseable response");
			}
			const answer = parsed.choices?.[0]?.message?.content ?? "";
			const sources = parsed.citations?.length ? `\n\nSources:\n${parsed.citations.map((u) => `  • ${u}`).join("\n")}` : "";
			return text(redactKnownSecrets(`${answer}${sources}`).slice(0, MAX_BODY_CHARS));
		},
	});
}

/** Transcribes an audio file already in this conversation's workspace via OpenAI Whisper, exactly as the self-hosted transcribe-audio skill does. Needs the OPENAI-API-KEY secret. */
export function transcribeAudioTool(secrets: SecretReader, audio: AudioReader) {
	return defineTool({
		name: "transcribe_audio",
		description: "Transcribe an audio file (for example an uploaded voice note) to text via OpenAI Whisper. path is the file's path in this conversation's workspace, e.g. /workspace/attachments/voice.ogg. language is an optional ISO-639-1 code. Needs the OPENAI-API-KEY secret.",
		parameters: obj({ path: str(), language: opt(str()) }),
		execute: async ({ path, language }) => {
			const bytes = await audio.read(path);
			const form = new FormData();
			form.set("model", "whisper-1");
			form.set("response_format", "text");
			if (language) form.set("language", language);
			form.set("file", new Blob([bytes]), path.split("/").pop() ?? "audio");
			const response = await fetchWithService(secrets, "openai", "/v1/audio/transcriptions", { method: "POST", body: form });
			const out = await readResponse(response);
			if (!response.ok) throw new Error(`Whisper API error ${response.status}: ${out}`);
			return text(out);
		},
	});
}
