// End-to-end test: real Chrome + Open Browser extension + MCP servers over stdio.
// Usage: node test/e2e.mjs [deviceScaleFactor]   (needs google-chrome on PATH)
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sdk = join(root, "server/node_modules/@modelcontextprotocol/sdk/dist/esm/client");
const { Client } = await import(join(sdk, "index.js"));
const { StdioClientTransport } = await import(join(sdk, "stdio.js"));
const { WebSocket } = await import(join(root, "server/node_modules/ws/wrapper.mjs"));
const EXT_ID = "pnpmecenmjgaodgdkadlcjfagpacgkcj";

const scale = process.argv[2] || "1";
const CDP_PORT = 9333;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? "PASS" : "FAIL"}  ${msg}`); if (!cond) failures++; };

// ---------- test site ----------
const page1 = `<!doctype html><title>Page One</title>
<style>body{margin:0;font:16px sans-serif;height:2600px}
#red{position:fixed;left:100px;top:100px;width:50px;height:50px;background:#f00}
#big{position:fixed;left:300px;top:200px;width:120px;height:60px;background:#0a0;color:#fff;border:0}
#drag{position:fixed;left:500px;top:300px;width:200px;height:40px;background:#ddd}
#hov{position:fixed;left:750px;top:100px;width:80px;height:40px;background:#ccc}
#drop{position:fixed;left:750px;top:200px;width:150px;height:80px;background:#eef}</style>
<main><article><h1>Welcome article</h1><p>Organic mango juice is fresh today.</p></article></main>
<form id="f" onsubmit="event.preventDefault();document.getElementById('sub').textContent='submitted:'+document.getElementById('name').value">
<label>Name <input id="name" placeholder="Your name"></label>
<input id="pw" type="password" value="secret123" aria-label="Password">
<label><input type="checkbox" id="agree"> I agree</label>
<select id="color" aria-label="Color"><option value="r">Red</option><option value="g">Green</option><option value="b">Blue</option></select>
<button type="submit">Send</button>
<button type="button" id="greet" onclick="document.getElementById('out').textContent='Hello, '+document.getElementById('name').value">Greet</button>
<input type="file" id="file1" aria-label="Upload document">
<input type="file" id="file2" aria-label="Upload picture" style="display:none">
</form>
<p id="out"></p><p id="sub"></p>
<a href="/page2">Go to page two</a>
<div id="red"></div>
<button id="big" onclick="window.count=(window.count||0)+1" ondblclick="window.dbl=(window.dbl||0)+1" oncontextmenu="event.preventDefault();window.ctx=(window.ctx||0)+1">Big</button>
<div id="drag" onmousedown="window.dragStart=event.clientX" onmouseup="window.dragEnd=event.clientX"></div>
<div id="hov" onmouseenter="window.hovered=(window.hovered||0)+1">Hover me</div>
<div id="drop" ondragover="event.preventDefault()" ondrop="event.preventDefault();const f=event.dataTransfer.files[0];window.dropped=f?f.type+':'+f.size:'none'">Drop here</div>
<p style="position:absolute;top:2400px">Bottom text</p>
<script>console.log('page-one-loaded');console.error('page-one-error-sample');</script>`;
const site = http.createServer((req, res) => {
  if (req.url === "/api/data") { res.setHeader("content-type", "application/json"); return res.end('{"ok":true}'); }
  res.setHeader("content-type", "text/html");
  res.end(req.url === "/page2" ? "<!doctype html><title>Page Two</title><h1>Second page</h1>" : page1);
}).listen(0, "0.0.0.0");
await new Promise((r) => site.once("listening", r));
const PORT = site.address().port;
const base = `http://127.0.0.1:${PORT}`;

// ---------- chrome ----------
const profile = mkdtempSync(join(tmpdir(), "ob-profile-"));
const home = mkdtempSync(join(tmpdir(), "ob-home-"));
const ext = join(root, "extension");
const chrome = spawn("google-chrome", [
  "--headless=new", "--no-sandbox", "--no-first-run", "--disable-gpu", `--remote-debugging-port=${CDP_PORT}`,
  `--user-data-dir=${profile}`, `--load-extension=${ext}`, `--disable-extensions-except=${ext}`,
  `--force-device-scale-factor=${scale}`, "--window-size=1280,800", "about:blank",
], { stdio: "ignore" });

// ---------- raw CDP helpers for acting as the user ----------
const targets = async () => (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
async function cdpSession(url) {
  const sock = new WebSocket(url);
  await new Promise((r, j) => { sock.once("open", r); sock.once("error", j); });
  let n = 0;
  const pending = new Map();
  sock.on("message", (d) => { const m = JSON.parse(d); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
  return {
    send: (method, params = {}) => new Promise((r) => { const i = ++n; pending.set(i, r); sock.send(JSON.stringify({ id: i, method, params })); }),
    close: () => sock.close(),
  };
}
async function answerApproval(answer, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const t = (await targets()).find((x) => x.url.includes("approve.html"));
    if (t) {
      await sleep(400);
      const s = await cdpSession(t.webSocketDebuggerUrl);
      const r = await s.send("Runtime.evaluate", { expression: `(()=>{const h=document.getElementById('host').textContent;document.getElementById(${JSON.stringify(answer)}).click();return h})()`, returnByValue: true });
      s.close();
      return r.result && r.result.result && r.result.result.value;
    }
    await sleep(200);
  }
  return null;
}
async function pageSession(urlPart) {
  const t = (await targets()).find((x) => x.type === "page" && x.url.includes(urlPart));
  return t ? cdpSession(t.webSocketDebuggerUrl) : null;
}

// ---------- MCP clients ----------
async function startClient(label) {
  const transport = new StdioClientTransport({
    command: "node", args: [join(root, "server/dist/open-browser-mcp.mjs")],
    env: { ...process.env, OPEN_BROWSER_HOME: home, OPEN_BROWSER_SESSION_LABEL: label }, stderr: "pipe",
  });
  const client = new Client({ name: label, version: "1" });
  await client.connect(transport);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 200000 });
    const text = (r.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
    return { isError: !!r.isError, text, images: (r.content || []).filter((c) => c.type === "image") };
  };
  return { client, call };
}

const A = await startClient("alpha");
const call = A.call;

try {
  const { tools } = await A.client.listTools();
  const names = tools.map((t) => t.name).sort();
  const want = ["browser_batch", "computer", "file_upload", "find", "form_input", "get_page_text", "gif_creator", "javascript_tool",
    "list_connected_browsers", "navigate", "read_console_messages", "read_network_requests", "read_page", "resize_window",
    "select_browser", "tabs_close_mcp", "tabs_context_mcp", "tabs_create_mcp", "upload_image"];
  ok(JSON.stringify(names) === JSON.stringify(want), `19 Claude-compatible tools (${names.length})`);

  const refused = await new Promise((resolve) => {
    const w = new WebSocket("ws://127.0.0.1:47821/open-browser", { origin: "https://evil.example" });
    w.on("open", () => { w.close(); resolve("open"); });
    w.on("unexpected-response", (_q, res) => resolve(res.statusCode));
    w.on("error", () => resolve("error"));
  });
  ok(refused === 401, `web page origin refused (${refused})`);
  const peerRefused = await new Promise((resolve) => {
    const w = new WebSocket("ws://127.0.0.1:47821/peer", { headers: { "x-open-browser-token": "wrong" } });
    w.on("open", () => { w.close(); resolve("open"); });
    w.on("unexpected-response", (_q, res) => resolve(res.statusCode));
    w.on("error", () => resolve("error"));
  });
  ok(peerRefused === 401, `peer with wrong token refused (${peerRefused})`);

  let ctx;
  for (let i = 0; i < 20; i++) { ctx = await call("tabs_context_mcp", { createIfEmpty: true }); if (!ctx.isError) break; await sleep(1000); }
  ok(!ctx.isError && /tabId \d+/.test(ctx.text) && ctx.text.includes("Open Browser · alpha"), "tabs_context_mcp creates the session tab group");
  const tabId = Number(/tabId (\d+)/.exec(ctx.text)[1]);

  // permissions: deny localhost, allow 127.0.0.1 for this session
  let p = call("navigate", { url: `http://localhost:${PORT}/`, tabId });
  const deniedHost = await answerApproval("deny");
  let r = await p;
  ok(deniedHost === "localhost" && r.isError && /declined/.test(r.text), `asks before a new site; deny is respected (${deniedHost})`);
  p = call("navigate", { url: base + "/", tabId });
  const allowedHost = await answerApproval("once");
  r = await p;
  ok(allowedHost === "127.0.0.1" && !r.isError && /Page One/.test(r.text), "allow for this session, then the page loads");

  // reading
  const inter = await call("read_page", { tabId, filter: "interactive" });
  const ref = (re) => (new RegExp(`${re}[^\\n]*?\\[(ref_\\d+)\\]`).exec(inter.text) || [])[1];
  const nameRef = ref('textbox "Name'), greetRef = ref('button "Greet"'), agreeRef = ref('checkbox "I agree"');
  const colorRef = ref('combobox "Color"'), linkRef = ref('link "Go to page two"'), file1Ref = ref('button "Upload document"');
  ok(nameRef && greetRef && agreeRef && colorRef && linkRef && file1Ref, "read_page interactive lists fields, buttons and links with refs");
  ok(inter.text.includes("value=<hidden>") && !inter.text.includes("secret123"), "password values are never shown");
  const all = await call("read_page", { tabId });
  ok(/heading "Welcome article"[^\n]*level=1/.test(all.text) && all.text.includes('text "Organic mango juice'), "read_page all includes headings and text");
  const again = await call("read_page", { tabId, filter: "interactive" });
  ok(again.text.includes(`[${nameRef}]`), "refs stay stable across reads");
  const small = await call("read_page", { tabId, max_chars: 200 });
  ok(/Truncated/.test(small.text), "max_chars truncates with a note");
  const f1 = await call("find", { query: "name field", tabId });
  ok(f1.text.includes(`[${nameRef}]`), "find 'name field'");
  const f2 = await call("find", { query: "Greet button", tabId });
  ok(f2.text.split("\n")[0].includes(`[${greetRef}]`), "find 'Greet button' ranks it first");
  const text = await call("get_page_text", { tabId });
  ok(text.text.includes("Organic mango juice") && !text.text.includes("Bottom text"), "get_page_text prefers the article");

  // forms and input
  await call("form_input", { ref: nameRef, value: "Murtaza", tabId });
  await call("form_input", { ref: agreeRef, value: true, tabId });
  await call("form_input", { ref: colorRef, value: "Blue", tabId });
  let js = await call("javascript_tool", { action: "javascript_exec", text: "[document.getElementById('name').value, agree.checked, color.value].join('|')", tabId });
  ok(js.text === "Murtaza|true|b", `form_input sets text, checkbox, select (${js.text})`);
  await call("computer", { action: "left_click", ref: greetRef, tabId });
  js = await call("javascript_tool", { action: "javascript_exec", text: "out.textContent", tabId });
  ok(js.text === "Hello, Murtaza", "computer left_click by ref");
  await call("computer", { action: "left_click", ref: nameRef, tabId });
  await call("computer", { action: "key", text: "ctrl+a Backspace", tabId });
  await call("computer", { action: "type", text: "Ali", tabId });
  await call("computer", { action: "key", text: "Enter", tabId });
  js = await call("javascript_tool", { action: "javascript_exec", text: "sub.textContent", tabId });
  ok(js.text === "submitted:Ali", `key + type + Enter (${js.text})`);

  // coordinates
  const shot = await call("computer", { action: "screenshot", tabId });
  const imageId = (/Screenshot (img_\S+)/.exec(shot.text) || [])[1];
  ok(shot.images.length === 1 && imageId && /Viewport \d+x\d+/.test(shot.text), `screenshot returns an image and id (${shot.text.slice(0, 60)})`);
  writeFileSync(`/tmp/ob2-shot-${scale}.jpg`, Buffer.from(shot.images[0].data, "base64"));
  const half = await call("computer", { action: "screenshot", tabId, scale: 0.5 });
  ok(/image scaled to/.test(half.text), "screenshot scale shrinks the image");
  await call("computer", { action: "left_click", coordinate: [360, 230], tabId });
  await call("computer", { action: "double_click", coordinate: [360, 230], tabId });
  await call("computer", { action: "right_click", coordinate: [360, 230], tabId });
  await call("computer", { action: "hover", coordinate: [790, 120], tabId });
  await call("computer", { action: "left_click_drag", start_coordinate: [520, 320], coordinate: [680, 320], tabId });
  js = await call("javascript_tool", { action: "javascript_exec", text: "JSON.stringify({c:window.count,d:window.dbl,x:window.ctx,h:window.hovered,ds:window.dragStart,de:window.dragEnd})", tabId });
  const st = JSON.parse(js.text);
  ok(st.c === 3 && st.d === 1 && st.x === 1 && st.h === 1 && st.ds === 520 && st.de === 680, `clicks, double, right, hover, drag land correctly (${js.text})`);
  const zoom = await call("computer", { action: "zoom", region: [100, 100, 150, 150], tabId });
  ok(zoom.images.length === 1 && /shown at 200x200/.test(zoom.text), `zoom returns a magnified region (${zoom.text.slice(-30)})`);
  const sc = await call("computer", { action: "scroll", coordinate: [640, 400], scroll_direction: "down", scroll_amount: 5, tabId });
  ok(/Page scroll: [1-9]\d* of/.test(sc.text), `scroll wheel (${sc.text.slice(-30)})`);
  await call("computer", { action: "scroll_to", ref: nameRef, tabId });
  js = await call("javascript_tool", { action: "javascript_exec", text: "await new Promise(r => setTimeout(r, 50)); scrollY", tabId });
  ok(Number(js.text) < 50, `scroll_to brings the ref into view (scrollY ${js.text})`);
  const zoomKey = await call("computer", { action: "key", text: "ctrl+=", tabId });
  ok(zoomKey.isError && /zoom/.test(zoomKey.text), "page zoom shortcuts are refused");

  // javascript_tool
  js = await call("javascript_tool", { action: "javascript_exec", text: "const r = await fetch('/api/data').then(x => x.json()); ({ fromApi: r.ok, n: 2 })", tabId });
  ok(/"fromApi": true/.test(js.text), "javascript_tool: top-level await and object results");
  js = await call("javascript_tool", { action: "javascript_exec", text: "throw new Error('boom')", tabId });
  ok(js.isError && js.text.includes("boom"), "javascript_tool reports errors");

  // console and network
  const con = await call("read_console_messages", { tabId, pattern: "page-one" });
  ok(con.text.includes("page-one-loaded") && con.text.includes("[error] page-one-error-sample"), "read_console_messages captures load-time logs");
  const errs = await call("read_console_messages", { tabId, onlyErrors: true });
  ok(errs.text.includes("page-one-error-sample") && !errs.text.includes("page-one-loaded"), "onlyErrors filter");
  const net = await call("read_network_requests", { tabId, urlPattern: "/api/" });
  ok(/GET 200 Fetch .*\/api\/data/.test(net.text), `read_network_requests (${net.text.split("\n")[0]})`);

  // uploads
  const tmpFile = join(home, "note.txt");
  writeFileSync(tmpFile, "hello upload");
  r = await call("file_upload", { paths: [tmpFile], ref: file1Ref, tabId, origin: base });
  js = await call("javascript_tool", { action: "javascript_exec", text: "await file1.files[0].text()", tabId });
  ok(!r.isError && js.text === "hello upload", "file_upload attaches a local file");
  r = await call("file_upload", { paths: [tmpFile], ref: file1Ref, tabId, origin: "https://other.example" });
  ok(r.isError && /refused/.test(r.text), "file_upload refuses the wrong origin");
  const allRefs = await call("read_page", { tabId });
  const file2Ref = (/"Upload picture"[^\n]*?\[(ref_\d+)\]/.exec(allRefs.text) || /\[(ref_\d+)\][^\n]*?"Upload picture"/.exec(allRefs.text) || [])[1]
    || (/button "Upload picture" \[(ref_\d+)\]/.exec(allRefs.text) || [])[1];
  r = await call("upload_image", { imageId, ref: file2Ref, tabId });
  js = await call("javascript_tool", { action: "javascript_exec", text: "file2.files[0].type + ':' + (file2.files[0].size > 1000)", tabId });
  ok(!r.isError && js.text === "image/png:true", `upload_image to a hidden file input (${js.text})`);
  r = await call("upload_image", { imageId, coordinate: [820, 240], tabId, filename: "shot.jpg" });
  js = await call("javascript_tool", { action: "javascript_exec", text: "window.dropped", tabId });
  ok(!r.isError && /^image\/jpeg:\d{4,}/.test(js.text), `upload_image drag and drop at a coordinate (${js.text})`);

  // gif
  await call("gif_creator", { action: "start_recording", tabId });
  await call("computer", { action: "screenshot", tabId, scale: 0.3 });
  await call("computer", { action: "left_click", coordinate: [360, 230], tabId });
  await call("computer", { action: "scroll", scroll_direction: "down", tabId });
  await call("gif_creator", { action: "stop_recording", tabId });
  const gif = await call("gif_creator", { action: "export", tabId, download: true, filename: "e2e.gif" });
  const gifPath = (/ to (.+\.gif)$/.exec(gif.text) || [])[1];
  ok(!gif.isError && gifPath && existsSync(gifPath) && readFileSync(gifPath).subarray(0, 6).toString() === "GIF89a", `gif_creator exports a GIF (${gif.text})`);

  // navigation, history, tabs
  await call("computer", { action: "left_click", ref: linkRef, tabId });
  await sleep(800);
  ctx = await call("tabs_context_mcp");
  ok(ctx.text.includes("Page Two"), "clicking a link navigates");
  const stale = await call("computer", { action: "left_click", ref: greetRef, tabId });
  ok(stale.isError && /stale/.test(stale.text), "old refs are refused after navigation");
  r = await call("navigate", { url: "back", tabId });
  ok(/Page One/.test(r.text), "navigate back");
  r = await call("browser_batch", { actions: [
    { name: "navigate", input: { url: base + "/page2", tabId } },
    { name: "find", input: { query: "Second page heading", tabId } },
    { name: "computer", input: { action: "screenshot", tabId, scale: 0.3 } },
  ] });
  ok(!r.isError && /\[1\] navigate: Tab/.test(r.text) && /\[2\] find: - heading "Second page"/.test(r.text) && r.images.length === 1, "browser_batch runs steps in order");
  r = await call("browser_batch", { actions: [
    { name: "computer", input: { action: "left_click", ref: "ref_99999", tabId } },
    { name: "computer", input: { action: "screenshot", tabId } },
  ] });
  ok(r.isError && /Stopped after action 1 of 2/.test(r.text) && r.images.length === 0, "browser_batch stops at the first error");
  r = await call("resize_window", { width: 700, height: 480, tabId });
  ok(!r.isError && /700x480/.test(r.text), `resize_window (${r.text})`);
  r = await call("tabs_create_mcp", {});
  const tab2 = Number((/Created tab (\d+)/.exec(r.text) || [])[1]);
  ctx = await call("tabs_context_mcp");
  ok(tab2 && ctx.text.includes(`tabId ${tab2}`), "tabs_create_mcp adds a tab to the group");
  r = await call("tabs_close_mcp", { tabId: tab2 });
  ok(!r.isError && !r.text.includes(`tabId ${tab2}`), "tabs_close_mcp");
  r = await call("computer", { action: "screenshot", tabId: 999999 });
  ok(r.isError && /does not exist/.test(r.text), "unknown tab IDs are refused");

  // Stop button in the page
  await call("navigate", { url: base + "/", tabId });
  await call("computer", { action: "hover", coordinate: [10, 10], tabId });
  const ps = await pageSession("127.0.0.1");
  const doc = await ps.send("DOM.getDocument", { depth: -1, pierce: true });
  let btn = null;
  const walk = (n, inIndicator) => {
    const here = inIndicator || (n.attributes || []).includes("__open_browser_indicator__");
    if (here && n.nodeName === "BUTTON") btn = n;
    for (const c of [...(n.shadowRoots || []), ...(n.children || [])]) walk(c, here);
  };
  walk(doc.result.root, false);
  ok(!!btn, "the working indicator with a Stop button is on the page");
  if (btn) {
    const obj = await ps.send("DOM.resolveNode", { backendNodeId: btn.backendNodeId });
    await ps.send("Runtime.callFunctionOn", { objectId: obj.result.object.objectId, functionDeclaration: "function(){this.click()}" });
    await sleep(500);
    r = await call("computer", { action: "screenshot", tabId });
    ok(r.isError && /pressed Stop/.test(r.text), "Stop blocks the session's next action");
  }
  ps && ps.close();

  // second session (another OpenWork workspace) joins the hub
  const B = await startClient("beta");
  ctx = await B.call("tabs_context_mcp", { createIfEmpty: true });
  ok(!ctx.isError && ctx.text.includes("Open Browser · beta"), "second session gets its own tab group");
  const tabB = Number(/tabId (\d+)/.exec(ctx.text)[1]);
  r = await B.call("computer", { action: "screenshot", tabId });
  ok(r.isError && /not in this session/.test(r.text), "a session cannot use another session's tabs");
  p = B.call("navigate", { url: base + "/", tabId: tabB });
  const hostB = await answerApproval("always");
  r = await p;
  ok(hostB === "127.0.0.1" && !r.isError, "per-session approval; Always allow");
  const br = await B.call("list_connected_browsers");
  const dev = (/deviceId ([\w-]+)/.exec(br.text) || [])[1];
  ok(dev && /in use/.test(br.text), `list_connected_browsers (${br.text})`);
  r = await B.call("select_browser", { deviceId: dev });
  ok(!r.isError, "select_browser");

  // popup settings: act without asking, and a blocked site
  const bt = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json()).webSocketDebuggerUrl;
  const bs = await cdpSession(bt);
  await bs.send("Target.createTarget", { url: `chrome-extension://${EXT_ID}/popup.html` });
  bs.close();
  await sleep(1000);
  const pop = await pageSession("popup.html");
  await pop.send("Runtime.evaluate", { expression: "document.querySelector('input[value=allow_all]').click(); document.getElementById('blockInput').value='localhost'; document.getElementById('blockAdd').click();" });
  await sleep(500);
  const popText = (await pop.send("Runtime.evaluate", { expression: "document.body.innerText", returnByValue: true })).result.result.value;
  pop.close();
  ok(/beta/.test(popText) && /127\.0\.0\.1/.test(popText), "popup lists sessions and always-allowed sites");
  r = await B.call("navigate", { url: `http://127.0.0.2:${PORT}/page2`, tabId: tabB });
  ok(!r.isError && /Page Two/.test(r.text) && !(await targets()).some((x) => x.url.includes("approve.html")), "act without asking skips the prompt");
  r = await B.call("navigate", { url: `http://localhost:${PORT}/`, tabId: tabB });
  ok(r.isError && /blocked/.test(r.text), "blocked sites are refused");

  // hub failover: the first session (the hub) exits
  await A.client.close();
  await sleep(500);
  let after;
  for (let i = 0; i < 25; i++) { after = await B.call("tabs_context_mcp"); if (!after.isError) break; await sleep(1000); }
  ok(!after.isError && after.text.includes(`tabId ${tabB}`), "the other session takes over as hub and keeps its tabs");
  r = await B.call("get_page_text", { tabId: tabB });
  ok(!r.isError && /Second page/.test(r.text), "tools keep working after the hub moves");
  await B.client.close();
} catch (e) {
  console.error(e);
  failures++;
}

chrome.kill();
site.close();
await sleep(500);
try { rmSync(profile, { recursive: true, force: true }); } catch {}
console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
process.exit(failures ? 1 : 0);
