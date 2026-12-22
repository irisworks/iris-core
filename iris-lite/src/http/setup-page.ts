// GET /setup: the no-terminal equivalent of scripts/install/claim.mjs - a
// browser page that asks for the API token, then drives the same
// POST /telegram/claim and GET /setup/status routes the terminal installer
// already uses. Open (no bearer gate on the page itself - it's static markup
// with no secrets); every API call the page makes still goes through the
// real bearer gate, with the user pasting their own token into the form.
//
// Rough edge, documented in docs/plans/iris-lite-m3.3-plan.md: shows the
// t.me link as large, clickable, copyable text rather than a rendered QR
// code - a correct, fully-working no-terminal claim, just without the QR
// bitmap this ticket also asked for.
export function setupPage(): Response {
	// A fresh nonce per response: the page's one inline <style nonce="${nonce}"> and <script nonce="${nonce}"> are the only code allowed to run.
	const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
	return new Response(html(nonce), {
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
			"X-Frame-Options": "DENY",
			"X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer",
			"Cache-Control": "no-store",
		},
	});
}

const html = (nonce: string) => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>iris-lite setup</title>
<style nonce="${nonce}">
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 32rem; margin: 3rem auto; padding: 0 1rem; color: #1a1a1a; }
  input { width: 100%; padding: 0.6rem; font-size: 1rem; box-sizing: border-box; margin: 0.5rem 0 1rem; }
  button { padding: 0.6rem 1.2rem; font-size: 1rem; cursor: pointer; }
  .link { word-break: break-all; font-size: 1.1rem; padding: 1rem; background: #f3f3f3; border-radius: 0.4rem; }
  .error { color: #b00020; }
  .done { color: #087f23; }
  #result { margin-top: 1.5rem; }
</style>
</head>
<body>
<h1>Claim your bot</h1>
<p>Paste the <code>IRIS_API_TOKEN</code> you generated at deploy time, then claim the bot.</p>
<form id="f">
  <label for="token">IRIS_API_TOKEN</label>
  <input id="token" type="password" autocomplete="off" required>
  <button type="submit">Claim</button>
</form>
<div id="result"></div>
<script nonce="${nonce}">
const form = document.getElementById("f");
const result = document.getElementById("result");

async function api(path, token, init) {
  const res = await fetch(path, { ...init, headers: { ...init?.headers, Authorization: "Bearer " + token } });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error?.message || res.statusText);
  return body;
}

let poll;
form.addEventListener("submit", async (e) => {
  e.preventDefault();
  clearInterval(poll);
  const token = document.getElementById("token").value;
  result.textContent = "Claiming…";
  const note = (cls, text) => {
    const p = document.createElement("p");
    p.className = cls;
    p.textContent = text;
    result.replaceChildren(p);
  };
  try {
    const status = await api("/setup/status", token);
    if (status.telegram.owner === "claimed") {
      note("done", "Already claimed. This page can be closed.");
      return;
    }
    const { link } = await api("/telegram/claim", token, { method: "POST" });
    const intro = document.createElement("p");
    intro.textContent = "Open this link in Telegram and send any message to finish:";
    const box = document.createElement("p");
    box.className = "link";
    const a = document.createElement("a");
    a.textContent = String(link);
    if (!["https://t.me/", "https://telegram.me/"].some((p) => a.textContent.startsWith(p))) {
      note("error", "Unexpected claim link");
      return;
    }
    a.href = a.textContent;
    a.target = "_blank";
    a.rel = "noopener";
    box.append(a);
    const waiting = document.createElement("p");
    waiting.id = "poll";
    waiting.textContent = "Waiting for the claim…";
    result.replaceChildren(intro, box, waiting);
    poll = setInterval(async () => {
      try {
        const s = await api("/setup/status", token);
        if (s.telegram.owner === "claimed") {
          clearInterval(poll);
          waiting.className = "done";
          waiting.textContent = "Claimed! This page can be closed.";
        }
      } catch { /* a transient poll failure is not fatal - it just tries again */ }
    }, 3000);
  } catch (err) {
    clearInterval(poll);
    note("error", err instanceof Error ? err.message : String(err));
  }
});
</script>
</body>
</html>`;
