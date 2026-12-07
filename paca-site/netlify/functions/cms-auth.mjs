/* Backup CMS login through GitHub, for when DecapBridge is down.
 *
 * Open  https://paca1505.org/admin/?login=github  and log in with a GitHub
 * account that has write access to danpacatech/pacasite.
 *
 * Needs a GitHub OAuth App whose callback URL is
 *   https://paca1505.org/api/cms-auth
 * and two Netlify environment variables: GITHUB_OAUTH_ID, GITHUB_OAUTH_SECRET.
 *
 * Step 1: Decap opens this in a popup, and we send the editor to GitHub.
 * Step 2: GitHub sends them back here with a code, we swap it for a token
 *         and hand the token to the CMS window that opened the popup. */

const COOKIE = "paca_cms_oauth_state";

const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Only these pages may receive a login token: the live site, and this
// Netlify site's own addresses (including staging--… branch deploys).
function allowedOrigins(url, context) {
  const hosts = ["paca1505\\.org", "www\\.paca1505\\.org", escRe(url.host)];
  const site = context && context.site && context.site.name;
  if (site) hosts.push("([a-z0-9-]+--)?" + escRe(site) + "\\.netlify\\.app");
  return "^https://(" + hosts.join("|") + ")$";
}

// The page shown in the popup. It does Decap's handshake: announce itself to
// the CMS window, wait for that window to answer, then pass the result only
// to an approved address.
function popup(status, payload, url, context, clearCookie) {
  const msg = "authorization:github:" + status + ":" + JSON.stringify(payload);
  const safe = (v) => JSON.stringify(v).replace(/</g, "\\u003c");
  const note = status === "success"
    ? "Logged in. This window should close on its own."
    : "Login failed: " + String(payload.message || "unknown error").replace(/[<>&]/g, "");
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>PACA CMS login</title></head>
<body style="font-family:sans-serif;padding:24px">
<p>${note}</p>
<script>
(function () {
  var msg = ${safe(msg)};
  var allowed = new RegExp(${safe(allowedOrigins(url, context))});
  if (!window.opener) { return; }
  function answer(e) {
    if (!allowed.test(e.origin)) { return; }
    window.removeEventListener("message", answer);
    window.opener.postMessage(msg, e.origin);
  }
  window.addEventListener("message", answer);
  window.opener.postMessage("authorizing:github", "*");
})();
</script>
</body></html>`;
  const headers = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" };
  if (clearCookie) headers["set-cookie"] = `${COOKIE}=; Path=/api/cms-auth; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
  return new Response(html, { status: 200, headers });
}

const fail = (message, url, context) => popup("error", { message }, url, context, true);

export default async (req, context) => {
  const url = new URL(req.url);
  const id = process.env.GITHUB_OAUTH_ID || "";
  const secret = process.env.GITHUB_OAUTH_SECRET || "";
  const redirectUri = url.origin + url.pathname;

  if (!id || !secret) {
    return fail("Backup login is not set up: add GITHUB_OAUTH_ID and GITHUB_OAUTH_SECRET in Netlify.", url, context);
  }

  // GitHub sent the editor back with an error (for example, they pressed Cancel)
  if (url.searchParams.get("error")) {
    return fail(url.searchParams.get("error_description") || url.searchParams.get("error"), url, context);
  }

  const code = url.searchParams.get("code");

  // Step 1: send the editor to GitHub
  if (!code) {
    const scope = url.searchParams.get("scope") === "public_repo" ? "public_repo" : "repo";
    const state = crypto.randomUUID();
    const gh = new URL("https://github.com/login/oauth/authorize");
    gh.searchParams.set("client_id", id);
    gh.searchParams.set("redirect_uri", redirectUri);
    gh.searchParams.set("scope", scope);
    gh.searchParams.set("state", state);
    return new Response(null, {
      status: 302,
      headers: {
        location: gh.toString(),
        "cache-control": "no-store",
        "set-cookie": `${COOKIE}=${state}; Path=/api/cms-auth; Max-Age=600; HttpOnly; Secure; SameSite=Lax`
      }
    });
  }

  // Step 2: check this is the same login we started, then swap the code for a token
  const cookies = Object.fromEntries(
    (req.headers.get("cookie") || "").split(/;\s*/).filter(Boolean).map((c) => {
      const i = c.indexOf("=");
      return [c.slice(0, i), c.slice(i + 1)];
    })
  );
  const state = url.searchParams.get("state") || "";
  if (!state || cookies[COOKIE] !== state) {
    return fail("This login link expired. Close this window and press Login again.", url, context);
  }

  let data = {};
  try {
    const res = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ client_id: id, client_secret: secret, code, redirect_uri: redirectUri })
    });
    data = await res.json();
  } catch (e) {
    return fail("Could not reach GitHub. Try again in a minute.", url, context);
  }
  if (!data.access_token) {
    return fail(data.error_description || data.error || "GitHub did not return a login token.", url, context);
  }

  return popup("success", { token: data.access_token, provider: "github" }, url, context, true);
};

export const config = { path: "/api/cms-auth" };
