/* playlist.js — getting the songs you just heard out of the game.

   Three routes, because a page served off GitHub Pages has no server of its own:

     * a search link per song into either app, which needs nothing at all;
     * a plain list, to copy or download, which every playlist importer eats;
     * a real Spotify playlist, if you have put a client id in
       playlist-config.js. That uses the authorisation-code flow with PKCE,
       which is the one Spotify blesses for a page with no back end — no
       client secret is involved, and nothing is stored anywhere but this tab.

   YouTube Music has no equivalent to the third: creating a playlist there
   needs the YouTube Data API behind a Google OAuth client, and its own
   project setup. So that one stays a link per song.

   Loaded only when somebody presses Export, so the game itself carries none
   of this weight. */

const API = "https://api.spotify.com/v1";
const AUTH = "https://accounts.spotify.com";
const SCOPES = "playlist-modify-private playlist-modify-public";

/* ─────────────────────── the plain list ─────────────────────── */
export const lines = songs => songs.map(s => `${s.title} — ${s.artist}`).join("\n");

export function csv(songs) {
  const q = v => `"${String(v == null ? "" : v).replace(/"/g, '""')}"`;
  return ["Title,Artist,Year,Album"]
    .concat(songs.map(s => [s.title, s.artist, s.year, s.album || ""].map(q).join(",")))
    .join("\r\n");
}

export function download(filename, text, type = "text/plain") {
  const blob = new Blob([text], { type: `${type};charset=utf-8` });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

const term = s => `${s.title} ${s.artist}`;
export const ytmSearch = s => "https://music.youtube.com/search?q=" + encodeURIComponent(term(s));
export const spotifySearch = s => "https://open.spotify.com/search/" + encodeURIComponent(term(s));

/* ─────────────────────── Spotify, properly ─────────────────────── */
let clientId = null, cfgTried = false;

async function cfg() {
  if (cfgTried) return clientId;
  cfgTried = true;
  try {
    const m = await import("./playlist-config.js");
    clientId = (m.spotifyClientId || m.default || "").trim() || null;
    if (clientId && /PASTE|YOUR_/i.test(clientId)) clientId = null;
  } catch (_) { clientId = null; }
  return clientId;
}

// Read once at import so the button can be labelled without waiting.
const ready = cfg();
export const spotifyReady = () => !!clientId;
export const spotifyConfigured = () => ready.then(id => !!id);

const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf)))
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function randomString(n = 64) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return b64url(a).slice(0, n);
}

export const redirectUri = () =>
  location.href.replace(/[^/]*(\?.*)?(#.*)?$/, "") + "spotify-callback.html";

/** Opens Spotify's sign-in in a pop-up and resolves with the code it sends
 *  back, so the game in this tab is never navigated away from. */
function authorize(id) {
  return new Promise(async (resolve, reject) => {
    const verifier = randomString(64);
    const challenge = b64url(await crypto.subtle.digest(
      "SHA-256", new TextEncoder().encode(verifier)));
    const state = randomString(16);
    const url = `${AUTH}/authorize?` + new URLSearchParams({
      client_id: id, response_type: "code", redirect_uri: redirectUri(),
      code_challenge_method: "S256", code_challenge: challenge,
      state, scope: SCOPES,
    });
    const win = window.open(url, "spotify-auth", "width=520,height=720");
    if (!win) return reject(new Error("the sign-in window was blocked — allow pop-ups and try again"));

    let done = false;
    const finish = fn => { if (done) return; done = true; clearInterval(watch);
                           window.removeEventListener("message", onMsg); fn(); };
    const onMsg = ev => {
      if (ev.origin !== location.origin) return;
      const d = ev.data;
      if (!d || d.source !== "timeline-spotify") return;
      if (d.state && d.state !== state) return;
      finish(() => d.code ? resolve({ code: d.code, verifier })
                          : reject(new Error(d.error || "sign-in was cancelled")));
    };
    window.addEventListener("message", onMsg);
    const watch = setInterval(() => {
      if (win.closed) finish(() => reject(new Error("the sign-in window was closed")));
    }, 700);
  });
}

async function token(id, code, verifier) {
  const r = await fetch(`${AUTH}/api/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: id, grant_type: "authorization_code", code,
      redirect_uri: redirectUri(), code_verifier: verifier,
    }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error_description || d.error || "could not finish signing in");
  return d.access_token;
}

async function call(tok, path, init) {
  const r = await fetch(path.startsWith("http") ? path : API + path,
    Object.assign({}, init, { headers: Object.assign(
      { Authorization: "Bearer " + tok, "Content-Type": "application/json" },
      (init || {}).headers) }));
  if (r.status === 429) {                       // rate limited: wait it out once
    await new Promise(r2 => setTimeout(r2, (parseInt(r.headers.get("Retry-After"), 10) || 2) * 1000));
    return call(tok, path, init);
  }
  const d = r.status === 204 ? {} : await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((d.error && (d.error.message || d.error)) || `HTTP ${r.status}`);
  return d;
}

/** Find the track Spotify has for one of our cards. Tries the fielded search
 *  first, then a plain one, since field matching is strict about punctuation. */
async function findTrack(tok, s) {
  const tries = [
    `track:${s.title} artist:${s.artist}`,
    `${s.title} ${s.artist}`,
  ];
  for (const q of tries) {
    const d = await call(tok, "/search?" + new URLSearchParams(
      { q, type: "track", limit: "1" }));
    const hit = d.tracks && d.tracks.items && d.tracks.items[0];
    if (hit) return hit.uri;
  }
  return null;
}

/** Sign in, search for every card, make the playlist. Resolves with its URL. */
export async function toSpotify(songs, name, onProgress = () => {}) {
  const id = await cfg();
  if (!id) throw new Error("no Spotify client id is configured");
  onProgress("Waiting for the Spotify sign-in window…");
  const { code, verifier } = await authorize(id);
  onProgress("Signing in…");
  const tok = await token(id, code, verifier);
  const me = await call(tok, "/me");

  const uris = [];
  const missing = [];
  for (let i = 0; i < songs.length; i++) {
    onProgress(`Looking up song ${i + 1} of ${songs.length}…`);
    let uri = null;
    try { uri = await findTrack(tok, songs[i]); } catch (_) {}
    if (uri) uris.push(uri); else missing.push(songs[i]);
  }
  if (!uris.length) throw new Error("none of these songs turned up on Spotify");

  onProgress("Making the playlist…");
  const pl = await call(tok, `/users/${encodeURIComponent(me.id)}/playlists`, {
    method: "POST",
    body: JSON.stringify({
      name: name || "Timeline",
      public: false,
      description: `${songs.length} songs from a game of Timeline`
        + (missing.length ? ` (${missing.length} could not be found)` : ""),
    }),
  });
  for (let i = 0; i < uris.length; i += 100) {
    onProgress(`Adding songs ${i + 1}–${Math.min(uris.length, i + 100)}…`);
    await call(tok, `/playlists/${pl.id}/tracks`, {
      method: "POST", body: JSON.stringify({ uris: uris.slice(i, i + 100) }),
    });
  }
  return (pl.external_urls && pl.external_urls.spotify)
      || `https://open.spotify.com/playlist/${pl.id}`;
}
