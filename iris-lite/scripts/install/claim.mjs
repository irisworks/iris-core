import qrcodeTerminal from "qrcode-terminal";

/**
 * Fetches `url` and parses its body as JSON, retrying with a short backoff if parsing fails -
 * absorbing a known, real, transient delay found running the installer live: right after a
 * brand-new Worker's first `wrangler deploy`, the very next request to it can transiently hit
 * Cloudflare's edge before the deploy has fully propagated, getting back an HTML error page
 * instead of routing to the Worker (reproduced for real - a `<!DOCTYPE ...>` body where JSON
 * was expected, crashing `response.json()`). A second attempt moments later succeeds once the
 * Worker is warm. No officially documented propagation window to size this against (checked);
 * 5 attempts a second apart is a deliberate, generous-but-not-indefinite margin around the real
 * observed delay, not an arbitrary number. Only retries on this one signal - a body that fails
 * to parse as JSON at all - never on a well-formed JSON error response (a real auth failure, a
 * real 4xx from the Worker itself), which retrying would never fix.
 */
async function fetchJson(url, options, { fetchImpl = fetch, attempts = 5, delayMs = 1000, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
	for (let attempt = 1; ; attempt++) {
		const response = await fetchImpl(url, options);
		try {
			const body = await response.json();
			return { response, body };
		} catch (parseError) {
			if (attempt >= attempts) throw new Error(`non-JSON response from ${url} after ${attempts} attempt(s) - likely a post-deploy propagation delay that never resolved: ${parseError.message}`);
			await sleep(delayMs);
		}
	}
}

/**
 * Asks Telegram `getMe` whether the bot token is real, before the installer stores or deploys anything.
 * The token is part of the URL, so it is scrubbed from every error message. Only a refusal from Telegram
 * (a JSON `ok: false`, or 401/404) calls the token wrong; a 429, a 5xx or an HTML error page says to try again.
 */
export async function checkBotToken(botToken, fetchImpl = fetch) {
	const scrub = (text) => String(text).split(botToken).join("<token>");
	let response;
	try {
		response = await fetchImpl(`https://api.telegram.org/bot${botToken}/getMe`, { signal: AbortSignal.timeout(10_000) });
	} catch (error) {
		throw new Error(`could not reach Telegram to check the bot token (${scrub(error.message)}). Nothing was changed.`);
	}
	const body = await response.json().catch(() => undefined);
	if (response.ok && body?.ok === true) return { username: body.result?.username };
	if (body?.ok === false || response.status === 401 || response.status === 404) {
		throw new Error(`Telegram rejected this bot token (${scrub(body?.description ?? response.status)}). Nothing was changed - check it with @BotFather and run the installer again.`);
	}
	throw new Error(`Telegram answered ${response.status} when checking the bot token - try again in a moment. Nothing was changed.`);
}

/** `POST /telegram/claim` on the deployed Worker itself (not Cloudflare's API) - returns `{ link }`. */
export async function claimBot(workerUrl, apiToken, fetchImpl = fetch, retryOptions = {}) {
	const { response, body } = await fetchJson(
		`${workerUrl}/telegram/claim`,
		{ method: "POST", headers: { Authorization: `Bearer ${apiToken}` } },
		{ fetchImpl, ...retryOptions },
	);
	if (!response.ok) throw Object.assign(new Error(body.error?.message ?? `telegram claim failed (${response.status})`), { status: response.status });
	return body;
}

/** `GET /setup/status` on the deployed Worker. */
export async function getSetupStatus(workerUrl, apiToken, fetchImpl = fetch, retryOptions = {}) {
	const { response, body } = await fetchJson(`${workerUrl}/setup/status`, { headers: { Authorization: `Bearer ${apiToken}` } }, { fetchImpl, ...retryOptions });
	if (!response.ok) throw Object.assign(new Error(body.error?.message ?? `setup status failed (${response.status})`), { status: response.status });
	return body;
}

/** Polls GET /setup/status until `telegram.owner` is "claimed", or `timeoutMs` passes. */
export async function pollUntilClaimed(
	workerUrl,
	apiToken,
	{ intervalMs = 2000, timeoutMs = 120_000, fetchImpl = fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {},
) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const status = await getSetupStatus(workerUrl, apiToken, fetchImpl);
		if (status.telegram.owner === "claimed") return status;
		if (Date.now() >= deadline) throw new Error("timed out waiting for the bot to be claimed");
		await sleep(intervalMs);
	}
}

/** Prints `link` as a scannable terminal QR code (same library and version bootstrap.sh already uses for this). */
export function printClaimQr(link, log) {
	return new Promise((resolve) => {
		qrcodeTerminal.generate(link, { small: true }, (qr) => {
			for (const line of qr.split("\n")) log(line);
			resolve();
		});
	});
}
