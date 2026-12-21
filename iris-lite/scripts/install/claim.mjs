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
 * The token is part of the URL, so it never goes into an error message.
 */
export async function checkBotToken(botToken, fetchImpl = fetch) {
	let response;
	try {
		response = await fetchImpl(`https://api.telegram.org/bot${botToken}/getMe`);
	} catch (error) {
		throw new Error(`could not reach Telegram to check the bot token (${error.message}). Nothing was changed.`);
	}
	const body = await response.json().catch(() => ({}));
	if (!response.ok || body.ok !== true) {
		throw new Error(`Telegram rejected this bot token (${body.description ?? response.status}). Nothing was changed - check it with @BotFather and run the installer again.`);
	}
	return { username: body.result?.username };
}

/** `POST /telegram/claim` on the deployed Worker itself (not Cloudflare's API) - returns `{ link }`. */
export async function claimBot(workerUrl, apiToken, fetchImpl = fetch, retryOptions = {}) {
	const { response, body } = await fetchJson(
		`${workerUrl}/telegram/claim`,
		{ method: "POST", headers: { Authorization: `Bearer ${apiToken}` } },
		{ fetchImpl, ...retryOptions },
	);
	if (!response.ok) throw new Error(body.error?.message ?? `telegram claim failed (${response.status})`);
	return body;
}

/** `GET /setup/status` on the deployed Worker. */
export async function getSetupStatus(workerUrl, apiToken, fetchImpl = fetch, retryOptions = {}) {
	const { response, body } = await fetchJson(`${workerUrl}/setup/status`, { headers: { Authorization: `Bearer ${apiToken}` } }, { fetchImpl, ...retryOptions });
	if (!response.ok) throw new Error(body.error?.message ?? `setup status failed (${response.status})`);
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
