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
	return new Response(HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

const HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>iris-lite setup</title>
<style>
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
<script>
const form = document.getElementById("f");
const result = document.getElementById("result");

async function api(path, token, init) {
  const res = await fetch(path, { ...init, headers: { ...init?.headers, Authorization: "Bearer " + token } });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error?.message || res.statusText);
  return body;
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const token = document.getElementById("token").value;
  result.innerHTML = "Claiming…";
  try {
    const status = await api("/setup/status", token);
    if (status.telegram.owner === "claimed") {
      result.innerHTML = '<p class="done">Already claimed. This page can be closed.</p>';
      return;
    }
    const { link } = await api("/telegram/claim", token, { method: "POST" });
    result.innerHTML =
      '<p>Open this link in Telegram and send any message to finish:</p>' +
      '<p class="link"><a href="' + link + '" target="_blank" rel="noopener">' + link + '</a></p>' +
      '<p id="poll">Waiting for the claim…</p>';
    const poll = setInterval(async () => {
      try {
        const s = await api("/setup/status", token);
        if (s.telegram.owner === "claimed") {
          clearInterval(poll);
          document.getElementById("poll").innerHTML = '<span class="done">Claimed! This page can be closed.</span>';
        }
      } catch { /* a transient poll failure is not fatal - it just tries again */ }
    }, 3000);
  } catch (err) {
    result.innerHTML = '<p class="error">' + (err instanceof Error ? err.message : String(err)) + '</p>';
  }
});
</script>
</body>
</html>`;
