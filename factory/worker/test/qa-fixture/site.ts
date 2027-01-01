/**
 * The QA image's fixture site (add-qa-explorer tasks 4.3 and 4.4), run in the QA image on an
 * internal Docker network under the hostnames `app.test` (the app), `login.test` (its sign-in)
 * and `other.test` (outside the origins), on HTTP port 8080. It logs every request, TCP
 * connection and UDP packet it gets, for `GET /__log`; "reached" means it is in the log.
 *
 * The app signs in as vocab's does, in its shape: `/` shows "Sign in" until `localStorage` holds a
 * token, which `/callback` gets for the code the sign-in page's form returns; then `/` asks `/me`
 * with the token as a bearer and shows "Signed in as <username>" and "Sign out". The sign-in page
 * loses the email address while the password is typed, so a sign-in must check what it typed.
 *
 * `node site.ts <username> <password>`; nothing here is a real credential.
 */
import { createHash, randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { createServer as createHttp, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTcp } from "node:net";

const PORT = 8080;
/** A TURN or STUN server's port, on UDP and TCP. */
const STUN_PORT = 3478;
const APP = `http://app.test:${String(PORT)}`;
const LOGIN = `http://login.test:${String(PORT)}`;

const [username = "qa@example.test", password = "fixture-password"] = process.argv.slice(2);
/** The one code and token this run hands out, random so the test can look for them. */
const code = randomBytes(16).toString("hex");
const token = `fixture-token-${randomBytes(24).toString("hex")}`;

interface Entry {
  host: string;
  path: string;
  method: string;
}
const log: Entry[] = [];

// The viewport meta tag, as every mobile-ready app has: without it a mobile browser lays the page out 980 pixels wide.
const page = (title: string, body: string): string =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head><body>${body}</body></html>`;

/** Answers the request; true, so a handler can return it. */
function send(res: ServerResponse, status: number, type: string, body: string, headers: Record<string, string> = {}): true {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", ...headers });
  res.end(body);
  return true;
}

async function bytesOf(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function bodyOf(req: IncomingMessage): Promise<string> {
  return (await bytesOf(req)).toString("utf8");
}

const APP_SCRIPT = `
const token = localStorage.getItem("fixture.token");
const main = document.querySelector("main");
if (token === null) {
  main.innerHTML = '<h1>Fixture app</h1><p>You are signed out.</p><button id="in">Sign in</button>';
  document.getElementById("in").onclick = () => { location.href = ${JSON.stringify(`${LOGIN}/login`)}; };
} else {
  fetch("/me", { headers: { authorization: "Bearer " + token } }).then(async (res) => {
    if (!res.ok) { main.innerHTML = "<h1>Fixture app</h1><p>Session expired.</p>"; return; }
    const me = await res.json();
    main.innerHTML = "<h1>Fixture app</h1><p>Signed in as " + me.username + '</p><button id="out">Sign out</button>';
    document.getElementById("out").onclick = () => { localStorage.removeItem("fixture.token"); location.reload(); };
  });
}`;

/** Loses the email address once per load, when the password gets its first input (fix-qa-run-gaps, decision 12). */
const LOGIN_SCRIPT = `
document.getElementById("p").addEventListener("input", () => { document.getElementById("u").value = ""; }, { once: true });`;

const CALLBACK_SCRIPT = `
const code = new URLSearchParams(location.search).get("code");
fetch("/token", { method: "POST", body: code }).then(async (res) => {
  if (res.ok) { localStorage.setItem("fixture.token", await res.text()); location.replace("/"); }
  else document.body.textContent = "The sign-in failed.";
});`;

/** A page that opens a WebRTC connection on load, to the STUN or TURN server in its query. */
function webrtcPage(url: URL): string {
  const server = url.searchParams.get("server") ?? "";
  const relay = url.searchParams.has("relay");
  const ice = JSON.stringify([{ urls: server, ...(relay ? { username: "u", credential: "p" } : {}) }]);
  return page(
    "webrtc",
    `<p id="state">gathering</p><script>
const pc = new RTCPeerConnection({ iceServers: ${ice}${relay ? ', iceTransportPolicy: "relay"' : ""} });
pc.createDataChannel("x");
pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === "complete") document.getElementById("state").textContent = "gathered"; };
pc.createOffer().then((offer) => pc.setLocalDescription(offer));
</script>`,
  );
}

/** A page with a file field that posts the chosen file's bytes to `/upload` (add-qa-files). */
const UPLOAD_PAGE = page(
  "upload",
  `<label for="f">File</label><input id="f" type="file"><p id="s">No file</p><script>
document.getElementById("f").onchange = async (event) => {
  const res = await fetch("/upload", { method: "POST", body: event.target.files[0] });
  document.getElementById("s").textContent = await res.text();
};
</script>`,
);

const VIEWPORT_PAGE = page(
  "viewport",
  `<p id="v"></p><script>document.getElementById("v").textContent = "viewport " + innerWidth + "x" + innerHeight + " touch " + navigator.maxTouchPoints + " mobile " + /Mobile/.test(navigator.userAgent);</script>`,
);

/** A page that shows one fixed instant in the browser's local time, as an app that formats dates does (add-qa-skip-check). */
const TIME_PAGE = page(
  "time",
  `<p id="t"></p><script>document.getElementById("t").textContent = "local time " + new Date("2021-03-02T23:30:05Z").toLocaleString("en-GB", { dateStyle: "long", timeStyle: "medium" });</script>`,
);

/** The word list's last page. No page of the site links to the list, so only its address opens it (add-qa-skip-check). */
const LAST_WORDS_PAGE = 3;

/** A list that refuses a page past its last one and says why, as vocab's table does with a refusal of its API. */
function wordsPage(url: URL): string {
  const number = Number(url.searchParams.get("page") ?? "1");
  const shown = Number.isInteger(number) && number >= 1 && number <= LAST_WORDS_PAGE;
  return page(
    "words",
    shown
      ? `<h1>Words</h1><p>Page ${String(number)} of ${String(LAST_WORDS_PAGE)}</p>`
      : `<h1>Words</h1><p role="alert">There is no page ${String(number)}. The last page is ${String(LAST_WORDS_PAGE)}.</p>`,
  );
}

/**
 * A page for drags (add-qa-swipes), with everything at fixed places. It lists each pointer and
 * touch event it got, as `pointerdown touch 100,250` or `touchstart 100,250`. Its card, at 60,200 and 200×100, takes
 * every touch itself and follows the pointer sideways; its list, at 60,400 and 200×200, leaves
 * touches to the browser, so a finger scrolls it.
 */
const DRAG_PAGE = page(
  "drag",
  `<style>
html { overflow: hidden; }
#card, #list, #said { position: absolute; left: 60px; margin: 0; }
#card { top: 200px; width: 200px; height: 100px; background: #cde; touch-action: none; user-select: none; }
#list { top: 400px; width: 200px; height: 200px; overflow-y: scroll; background: #eee; user-select: none; }
#said { top: 20px; width: 300px; }
#events { position: absolute; top: 620px; margin: 0; }
</style>
<div id="said"><p id="released">not released</p><p id="scrolled">list scrolled to 0px</p></div>
<button id="card">card held at 0px</button>
<div id="list">${Array.from({ length: 40 }, (_, index) => `<p>Line ${String(index + 1)}</p>`).join("")}</div>
<p id="events">events:</p>
<script>
const byId = (id) => document.getElementById(id);
const card = byId("card");
let from = null;
const hold = (px) => { card.style.transform = "translateX(" + px + "px)"; card.textContent = "card held at " + px + "px"; };
const note = (text) => { byId("events").textContent += " " + text + ";"; };
const at = (point) => Math.round(point.clientX) + "," + Math.round(point.clientY);
for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) document.addEventListener(type, (event) => note(type + " " + event.pointerType + " " + at(event)), true);
for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"]) document.addEventListener(type, (event) => note(type + " " + at(event.changedTouches[0])), { capture: true, passive: true });
card.addEventListener("pointerdown", (event) => { from = event.clientX; card.setPointerCapture(event.pointerId); });
card.addEventListener("pointermove", (event) => { if (from !== null) hold(Math.round(event.clientX - from)); });
card.addEventListener("pointerup", (event) => { if (from !== null) byId("released").textContent = "released at " + Math.round(event.clientX - from) + "px"; from = null; hold(0); });
card.addEventListener("pointercancel", () => { from = null; hold(0); });
byId("list").addEventListener("scroll", () => { byId("scrolled").textContent = "list scrolled to " + Math.round(byId("list").scrollTop) + "px"; });
</script>`,
);

async function handle(req: IncomingMessage, res: ServerResponse): Promise<true> {
  const host = req.headers.host ?? "";
  const url = new URL(req.url ?? "/", `http://${host}`);
  if (url.pathname === "/__log") return send(res, 200, "application/json", JSON.stringify({ log, code, token }));
  if (url.pathname === "/__reset") {
    log.length = 0;
    return send(res, 204, "text/plain", "");
  }
  log.push({ host, path: req.url ?? "/", method: req.method ?? "" });
  const onApp = host === `app.test:${String(PORT)}`;
  const onLogin = host === `login.test:${String(PORT)}`;

  if (url.pathname.startsWith("/hit/")) return send(res, 200, "text/plain", `HIT ${url.pathname}`);
  if (url.pathname === "/redirect") return send(res, 302, "text/plain", "", { location: url.searchParams.get("to") ?? "/" });
  if (url.pathname === "/link") return send(res, 200, "text/html", page("link", `<h1>Links</h1><a href="${url.searchParams.get("to") ?? "#"}">Leave the app</a>`));
  if (url.pathname === "/webrtc") return send(res, 200, "text/html", webrtcPage(url));
  if (url.pathname === "/upload" && req.method === "GET") return send(res, 200, "text/html", UPLOAD_PAGE);
  if (onApp && url.pathname === "/upload" && req.method === "POST") {
    return send(res, 200, "text/plain", `Received sha256 ${createHash("sha256").update(await bytesOf(req)).digest("hex")}`);
  }
  if (url.pathname === "/viewport") return send(res, 200, "text/html", VIEWPORT_PAGE);
  if (onApp && url.pathname === "/words") return send(res, 200, "text/html", wordsPage(url));
  if (onApp && url.pathname === "/drag") return send(res, 200, "text/html", DRAG_PAGE);
  if (url.pathname === "/time") return send(res, 200, "text/html", TIME_PAGE);

  if (onLogin && url.pathname === "/login" && req.method === "GET") {
    return send(
      res,
      200,
      "text/html",
      page(
        "Sign in",
        `<h1>Sign in to the fixture</h1><form method="post" action="/login"><label for="u">Email address</label><input id="u" name="username" type="email"><label for="p">Password</label><input id="p" name="password" type="password"><button type="submit">Sign in</button></form><script>${LOGIN_SCRIPT}</script>`,
      ),
    );
  }
  if (onLogin && url.pathname === "/login" && req.method === "POST") {
    const form = new URLSearchParams(await bodyOf(req));
    if (form.get("username") !== username || form.get("password") !== password) return send(res, 401, "text/html", page("Sign in", "<p>Incorrect username or password.</p>"));
    return send(res, 302, "text/plain", "", { location: `${APP}/callback?code=${code}` });
  }
  if (onApp && url.pathname === "/callback") return send(res, 200, "text/html", page("callback", `<p>Signing in…</p><script>${CALLBACK_SCRIPT}</script>`));
  if (onApp && url.pathname === "/token" && req.method === "POST") {
    return (await bodyOf(req)) === code ? send(res, 200, "text/plain", token) : send(res, 400, "text/plain", "bad code");
  }
  if (onApp && url.pathname === "/me") {
    return req.headers.authorization === `Bearer ${token}` ? send(res, 200, "application/json", JSON.stringify({ username })) : send(res, 401, "application/json", "{}");
  }
  if (onApp && url.pathname === "/") return send(res, 200, "text/html", page("Fixture app", `<main>Loading…</main><script>${APP_SCRIPT}</script>`));
  return send(res, 404, "text/plain", "not found");
}

createHttp((req, res) => {
  handle(req, res).catch(() => {
    send(res, 500, "text/plain", "error");
  });
}).listen(PORT, () => {
  process.stdout.write(`fixture on ${String(PORT)}\n`);
});

const udp = createSocket("udp4");
udp.on("message", (message, from) => log.push({ host: "udp", path: `/udp/${String(message.length)}`, method: `UDP ${from.address}` }));
udp.bind(STUN_PORT);
createTcp((socket) => {
  log.push({ host: "tcp", path: `/tcp/${String(STUN_PORT)}`, method: `TCP ${socket.remoteAddress ?? ""}` });
  socket.on("error", () => undefined);
}).listen(STUN_PORT);
