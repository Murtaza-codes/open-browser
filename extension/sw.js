// Open Browser service worker. Connects to the local Open Browser hub on
// 127.0.0.1 and runs browser tools for OpenCode / OpenWork sessions.
import { encodeGif, b64ToBytes, bytesToB64 } from "./gif.js";

const DEFAULT_PORT = 47821;
const VERSION = chrome.runtime.getManifest().version;
const COLORS = ["blue", "purple", "cyan", "green", "orange", "pink", "red", "yellow", "grey"];
const STOP_MS = 15000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (s, n) => { s = String(s ?? ""); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const num = (v, d) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Number(v) : d);

function withTimeout(promise, ms, message) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(message)), ms); })])
    .finally(() => clearTimeout(t));
}

// ---------------- settings ----------------

async function settings() {
  const s = await chrome.storage.local.get(["port", "permissionMode", "allowedSites", "blockedSites", "browserName"]);
  return {
    port: Number(s.port) || DEFAULT_PORT,
    permissionMode: s.permissionMode || "ask",
    allowedSites: s.allowedSites || [],
    blockedSites: s.blockedSites || [],
    browserName: s.browserName || "",
  };
}

async function deviceId() {
  let { deviceId } = await chrome.storage.local.get("deviceId");
  if (!deviceId) {
    deviceId = crypto.randomUUID();
    await chrome.storage.local.set({ deviceId });
  }
  return deviceId;
}

let platformCache = null;
async function platform() {
  if (!platformCache) platformCache = await chrome.runtime.getPlatformInfo();
  return platformCache;
}

async function browserName() {
  const s = await settings();
  if (s.browserName) return s.browserName;
  const p = await platform();
  const os = { win: "Windows", mac: "macOS", linux: "Linux", cros: "ChromeOS", android: "Android" }[p.os] || p.os;
  const brands = (self.navigator.userAgentData && self.navigator.userAgentData.brands) || [];
  const b = brands.find((x) => /Edge|Brave|Opera|Chrome/.test(x.brand) && !/Not/.test(x.brand));
  return `${b ? b.brand.replace("Google ", "") : "Chrome"} on ${os}`;
}

// ---------------- connection to the hub ----------------

let ws = null;
let pingTimer = null;
let retryTimer = null;
let hubSessions = [];

function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

async function hello() {
  const p = await platform();
  send({ type: "hello", version: VERSION, deviceId: await deviceId(), name: await browserName(), platform: p.os });
}

async function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  clearTimeout(retryTimer);
  const { port } = await settings();
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  let sock;
  try {
    sock = new WebSocket(`ws://127.0.0.1:${port}/open-browser`);
  } catch {
    retryTimer = setTimeout(connect, 5000);
    return;
  }
  ws = sock;
  sock.onopen = () => {
    chrome.action.setBadgeText({ text: "ON" });
    chrome.action.setBadgeBackgroundColor({ color: "#1a7f37" });
    hello();
    clearInterval(pingTimer);
    pingTimer = setInterval(() => send({ type: "ping" }), 20000);
  };
  sock.onmessage = (ev) => onHubMessage(ev.data);
  sock.onerror = () => {};
  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    hubSessions = [];
    clearInterval(pingTimer);
    chrome.action.setBadgeText({ text: "" });
    retryTimer = setTimeout(connect, 5000);
  };
}

function reconnect() {
  if (ws) try { ws.close(); } catch {}
  setTimeout(connect, 300);
}

async function onHubMessage(raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }
  if (msg.type === "sessions") { hubSessions = msg.sessions || []; return; }
  if (msg.type !== "call") return;
  const { id, session, tool, args } = msg;
  try {
    const result = await runTool(session || { id: "default", label: "OpenCode" }, tool, args || {});
    send({ type: "result", id, ok: true, result });
  } catch (e) {
    send({ type: "result", id, ok: false, error: String((e && e.message) || e) });
  }
}

chrome.alarms.create("open-browser-reconnect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === "open-browser-reconnect") connect(); });
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.port) reconnect();
  else if (changes.browserName) hello();
});

// ---------------- sessions and tab groups ----------------

const sessions = new Map();

async function getSession(info) {
  let s = sessions.get(info.id);
  if (!s) {
    const { groups = {}, once = {} } = await chrome.storage.session.get(["groups", "once"]);
    s = {
      id: info.id, label: info.label || "OpenCode", groupId: groups[info.id] ?? null,
      stoppedUntil: 0, allowedOnce: new Set(once[info.id] || []), gif: null,
    };
    sessions.set(info.id, s);
  } else if (info.label) {
    s.label = info.label;
  }
  return s;
}

async function persistSession(s) {
  const { groups = {}, once = {} } = await chrome.storage.session.get(["groups", "once"]);
  groups[s.id] = s.groupId;
  once[s.id] = [...s.allowedOnce];
  await chrome.storage.session.set({ groups, once });
}

const groupTitle = (s) => clip(`Open Browser · ${s.label}`, 40);
function colorFor(id) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) | 0;
  return COLORS[Math.abs(h) % COLORS.length];
}

async function groupAlive(s) {
  if (s.groupId == null) return false;
  try { await chrome.tabGroups.get(s.groupId); return true; } catch { s.groupId = null; return false; }
}

async function sessionTabs(s) {
  if (!(await groupAlive(s))) return [];
  return chrome.tabs.query({ groupId: s.groupId });
}

async function createSessionTab(s) {
  let windowId = null;
  if (await groupAlive(s)) windowId = (await chrome.tabGroups.get(s.groupId)).windowId;
  else {
    try { windowId = (await chrome.windows.getLastFocused({ windowTypes: ["normal"] })).id; } catch {}
  }
  let tab;
  if (windowId == null) {
    const w = await chrome.windows.create({ url: "about:blank", focused: true });
    tab = w.tabs[0];
    windowId = w.id;
  } else {
    tab = await chrome.tabs.create({ windowId, url: "about:blank", active: true });
  }
  if (s.groupId != null) {
    await chrome.tabs.group({ groupId: s.groupId, tabIds: tab.id });
  } else {
    s.groupId = await chrome.tabs.group({ tabIds: tab.id, createProperties: { windowId } });
    await chrome.tabGroups.update(s.groupId, { title: groupTitle(s), color: colorFor(s.id) });
    await persistSession(s);
  }
  return tab;
}

async function contextText(s) {
  const tabs = await sessionTabs(s);
  if (!tabs.length) return "No tabs in this session's group yet. Call tabs_context_mcp with createIfEmpty: true, or tabs_create_mcp.";
  return `Tab group "${groupTitle(s)}":\n` +
    tabs.map((t) => `- tabId ${t.id}${t.active ? " (active)" : ""}: ${clip(t.title, 80)} | ${clip(t.url || t.pendingUrl, 150)}`).join("\n");
}

async function requireTab(s, tabId) {
  if (!Number.isInteger(tabId)) throw new Error("tabId is required. Call tabs_context_mcp to get your tab IDs.");
  let tab;
  try { tab = await chrome.tabs.get(tabId); } catch {
    throw new Error(`Tab ${tabId} does not exist. Call tabs_context_mcp for current tab IDs.`);
  }
  if (!(await groupAlive(s)) || tab.groupId !== s.groupId) {
    throw new Error(`Tab ${tabId} is not in this session's "${groupTitle(s)}" tab group. Use tabs_context_mcp or tabs_create_mcp, or ask the user to drag the tab into the group.`);
  }
  return tab;
}

// ---------------- permissions ----------------

function hostOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol === "http:" || u.protocol === "https:") return u.hostname.toLowerCase();
    if (u.protocol === "file:") return "local files";
  } catch {}
  return null;
}

function matchSite(host, list) {
  return list.some((p) => {
    p = String(p).toLowerCase().trim().replace(/^\*\./, "");
    return p && (host === p || host.endsWith("." + p));
  });
}

const approvals = new Map();
const approvalByKey = new Map();

async function ensureAllowed(s, url, tool) {
  const host = hostOf(url);
  if (!host) {
    if (!url || url === "about:blank") return;
    throw new Error(`Open Browser cannot work on this page (${clip(url, 80)}). Navigate to an http(s) page first.`);
  }
  const st = await settings();
  if (matchSite(host, st.blockedSites)) {
    throw new Error(`${host} is blocked in Open Browser's settings. Do not try to reach it another way; tell the user.`);
  }
  if (st.permissionMode === "allow_all" || matchSite(host, st.allowedSites) || s.allowedOnce.has(host)) return;
  const key = `${s.id}|${host}`;
  let p = approvalByKey.get(key);
  if (!p) {
    p = askUser(s, host, tool).finally(() => approvalByKey.delete(key));
    approvalByKey.set(key, p);
  }
  const answer = await p;
  if (answer === "once") {
    s.allowedOnce.add(host);
    await persistSession(s);
  } else if (answer === "always") {
    const { allowedSites = [] } = await chrome.storage.local.get("allowedSites");
    if (!allowedSites.includes(host)) await chrome.storage.local.set({ allowedSites: [...allowedSites, host] });
  } else if (answer === "timeout") {
    throw new Error(`The user did not answer the permission request for ${host}. Ask the user before trying again.`);
  } else {
    throw new Error(`The user declined access to ${host}. Do not try to reach it another way; tell the user.`);
  }
}

function askUser(s, host, tool) {
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const entry = { resolve, info: { host, session: s.label, tool }, windowId: null };
    entry.timer = setTimeout(() => finishApproval(id, "timeout"), 120000);
    approvals.set(id, entry);
    chrome.windows.create({
      url: chrome.runtime.getURL(`approve.html?id=${id}`), type: "popup", width: 460, height: 330, focused: true,
    }).then((w) => {
      if (approvals.has(id)) entry.windowId = w.id;
      else chrome.windows.remove(w.id).catch(() => {});
    }, () => finishApproval(id, "deny"));
  });
}

function finishApproval(id, answer) {
  const e = approvals.get(id);
  if (!e) return;
  approvals.delete(id);
  clearTimeout(e.timer);
  if (e.windowId != null) chrome.windows.remove(e.windowId).catch(() => {});
  e.resolve(answer);
}

chrome.windows.onRemoved.addListener((wid) => {
  for (const [id, e] of approvals) if (e.windowId === wid) finishApproval(id, "deny");
});

// ---------------- stop ----------------

function checkStopped(s) {
  if (Date.now() < s.stoppedUntil) {
    throw new Error("The user pressed Stop in the browser. Stop using the browser and ask the user how to continue.");
  }
}

async function stopSessionForTab(tab) {
  if (!tab || tab.groupId == null || tab.groupId < 0) return;
  const { groups = {} } = await chrome.storage.session.get("groups");
  for (const [sid, gid] of Object.entries(groups)) {
    if (gid !== tab.groupId) continue;
    const s = await getSession({ id: sid });
    s.stoppedUntil = Date.now() + STOP_MS;
    for (const t of await sessionTabs(s)) hideIndicatorNow(t.id);
  }
}

// ---------------- page helpers and indicator ----------------

async function callHelper(tabId, name, args = []) {
  const target = { tabId };
  const call = (n, a) => (globalThis.__ob ? globalThis.__ob[n](...a) : { __missing: true });
  let [r] = await chrome.scripting.executeScript({ target, func: call, args: [name, args] });
  if (r && r.result && r.result.__missing) {
    await chrome.scripting.executeScript({ target, files: ["page/helpers.js"] });
    [r] = await chrome.scripting.executeScript({ target, func: call, args: [name, args] });
  }
  return r && r.result;
}

const indicatorTimers = new Map();

async function showIndicator(s, tabId) {
  clearTimeout(indicatorTimers.get(tabId));
  indicatorTimers.delete(tabId);
  await callHelper(tabId, "indicator", [true, `Open Browser · ${s.label}`]).catch(() => {});
}

function scheduleHide(tabId) {
  clearTimeout(indicatorTimers.get(tabId));
  indicatorTimers.set(tabId, setTimeout(() => hideIndicatorNow(tabId), 4000));
}

function hideIndicatorNow(tabId) {
  clearTimeout(indicatorTimers.get(tabId));
  indicatorTimers.delete(tabId);
  callHelper(tabId, "indicator", [false]).catch(() => {});
}

async function withPage(s, tabId, tool, fn, { indicator = true } = {}) {
  const tab = await requireTab(s, tabId);
  await ensureAllowed(s, tab.url || tab.pendingUrl, tool);
  checkStopped(s);
  if (indicator) await showIndicator(s, tab.id);
  try {
    return await fn(tab);
  } finally {
    if (indicator) scheduleHide(tab.id);
  }
}

// ---------------- debugger, console and network ----------------

const attached = new Set();
const consoleLogs = new Map();
const netLogs = new Map();
const tabHosts = new Map();

function cdp(tabId, method, params = {}) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

async function ensureDebugger(tabId) {
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
  } catch (e) {
    if (!/already attached/i.test(String(e && e.message))) throw e;
  }
  attached.add(tabId);
  await Promise.all(["Runtime.enable", "Log.enable", "Network.enable", "Page.enable"].map((m) => cdp(tabId, m).catch(() => {})));
}

function pushConsole(tabId, level, text, url) {
  let a = consoleLogs.get(tabId);
  if (!a) consoleLogs.set(tabId, (a = []));
  a.push({ level, text: clip(text, 4000), url: url || "" });
  if (a.length > 1000) a.splice(0, a.length - 1000);
}

function netFor(tabId) {
  let n = netLogs.get(tabId);
  if (!n) netLogs.set(tabId, (n = new Map()));
  return n;
}

chrome.debugger.onEvent.addListener((src, method, p) => {
  const tabId = src.tabId;
  if (tabId == null) return;
  switch (method) {
    case "Runtime.consoleAPICalled": {
      const text = (p.args || []).map((a) =>
        a.value !== undefined ? (typeof a.value === "string" ? a.value : JSON.stringify(a.value)) : a.unserializableValue || a.description || a.type).join(" ");
      const frame = p.stackTrace && p.stackTrace.callFrames && p.stackTrace.callFrames[0];
      pushConsole(tabId, p.type === "warning" ? "warn" : p.type, text, frame && frame.url);
      break;
    }
    case "Runtime.exceptionThrown": {
      const d = p.exceptionDetails || {};
      pushConsole(tabId, "exception", (d.exception && d.exception.description) || d.text, d.url);
      break;
    }
    case "Log.entryAdded":
      pushConsole(tabId, p.entry.level === "warning" ? "warn" : p.entry.level, p.entry.text, p.entry.url);
      break;
    case "Network.requestWillBeSent": {
      const n = netFor(tabId);
      n.set(p.requestId, { method: p.request.method, url: p.request.url, type: p.type || "", status: null, loaderId: p.loaderId });
      if (n.size > 1000) n.delete(n.keys().next().value);
      break;
    }
    case "Network.responseReceived": {
      const r = netFor(tabId).get(p.requestId);
      if (r) { r.status = p.response.status; r.mime = p.response.mimeType; }
      break;
    }
    case "Network.loadingFailed": {
      const r = netFor(tabId).get(p.requestId);
      if (r) r.failed = p.errorText || "failed";
      break;
    }
    case "Page.frameNavigated": {
      if (p.frame.parentId) break;
      const host = hostOf(p.frame.url);
      const prev = tabHosts.get(tabId);
      if (prev && host !== prev) {
        consoleLogs.delete(tabId);
        const n = netFor(tabId);
        for (const [k, r] of n) if (r.loaderId !== p.frame.loaderId) n.delete(k);
      }
      tabHosts.set(tabId, host);
      break;
    }
  }
});

chrome.debugger.onDetach.addListener(async (src, reason) => {
  attached.delete(src.tabId);
  if (reason === "canceled_by_user") {
    try { await stopSessionForTab(await chrome.tabs.get(src.tabId)); } catch {}
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attached.delete(tabId);
  consoleLogs.delete(tabId);
  netLogs.delete(tabId);
  tabHosts.delete(tabId);
  clearTimeout(indicatorTimers.get(tabId));
  indicatorTimers.delete(tabId);
});

// ---------------- screenshots ----------------

const images = new Map();
let imageCounter = 0;

function storeImage(data, mime) {
  const id = `img_${Date.now().toString(36)}_${++imageCounter}`;
  images.set(id, { data, mime, time: Date.now() });
  for (const [k, v] of images) if (Date.now() - v.time > 5 * 60000) images.delete(k);
  while (images.size > 30) images.delete(images.keys().next().value);
  return id;
}

// scale = output image pixels per CSS pixel.
async function capture(tabId, { scale = 1, region = null, quality = 75 } = {}) {
  await ensureDebugger(tabId);
  const m = await cdp(tabId, "Page.getLayoutMetrics");
  const v = m.cssVisualViewport;
  const dprRes = await cdp(tabId, "Runtime.evaluate", { expression: "devicePixelRatio", returnByValue: true }).catch(() => null);
  const dpr = (dprRes && dprRes.result && dprRes.result.value) || 1;
  let rect = { x: v.pageX, y: v.pageY, width: v.clientWidth, height: v.clientHeight };
  if (region) {
    const [x0, y0, x1, y1] = region;
    rect = { x: v.pageX + Math.min(x0, x1), y: v.pageY + Math.min(y0, y1), width: Math.abs(x1 - x0), height: Math.abs(y1 - y0) };
  }
  await callHelper(tabId, "indicatorHidden", [true]).catch(() => {});
  try {
    const { data } = await withTimeout(
      cdp(tabId, "Page.captureScreenshot", { format: "jpeg", quality, clip: { ...rect, scale: scale / dpr } }),
      8000, "Screenshot timed out.");
    return {
      data, vw: Math.round(v.clientWidth), vh: Math.round(v.clientHeight),
      w: Math.round(rect.width * scale), h: Math.round(rect.height * scale),
    };
  } finally {
    await callHelper(tabId, "indicatorHidden", [false]).catch(() => {});
  }
}

async function captureVisible(tab, opts) {
  try {
    return await capture(tab.id, opts);
  } catch (e) {
    if (tab.active) throw e;
    // Background tabs may not paint; bring the tab forward and retry once.
    await chrome.tabs.update(tab.id, { active: true });
    await sleep(300);
    return capture(tab.id, opts);
  }
}

// ---------------- GIF recording ----------------

async function gifFrame(s, tabId, action) {
  if (!s.gif || !s.gif.recording) return;
  if (s.gif.frames.length >= 150) return;
  try {
    const m = await cdp(tabId, "Page.getLayoutMetrics");
    const scale = Math.min(1, 800 / m.cssVisualViewport.clientWidth);
    const shot = await capture(tabId, { scale, quality: 70 });
    s.gif.frames.push({ data: shot.data, w: shot.w, h: shot.h, scale, action: action || {} });
  } catch {}
}

async function download(url, filename) {
  const id = await chrome.downloads.download({ url, filename, conflictAction: "uniquify", saveAs: false });
  const finished = async () => {
    const [item] = await chrome.downloads.search({ id });
    if (!item) return null;
    if (item.state === "complete") return item.filename || filename;
    if (item.state === "interrupted") throw new Error(`The download was interrupted (${item.error || "unknown"}).`);
    return null;
  };
  for (let i = 0; i < 75; i++) {
    const p = await finished();
    if (p) return p;
    await sleep(200);
  }
  throw new Error("The download did not finish in time.");
}

async function toPng(jpegB64) {
  const bmp = await createImageBitmap(new Blob([b64ToBytes(jpegB64)], { type: "image/jpeg" }));
  const c = new OffscreenCanvas(bmp.width, bmp.height);
  c.getContext("2d").drawImage(bmp, 0, 0);
  bmp.close();
  const blob = await c.convertToBlob({ type: "image/png" });
  return bytesToB64(new Uint8Array(await blob.arrayBuffer()));
}

// ---------------- input ----------------

const MODS = { alt: 1, option: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, win: 4, windows: 4, super: 4, shift: 8 };

function parseModifiers(str) {
  let m = 0;
  for (const p of String(str || "").split("+").map((x) => x.trim().toLowerCase()).filter(Boolean)) {
    if (MODS[p] == null) throw new Error(`Unknown modifier "${p}".`);
    m |= MODS[p];
  }
  return m;
}

async function mouseClick(tabId, x, y, count, button, modifiers) {
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers });
  for (let i = 1; i <= count; i++) {
    await cdp(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: i, modifiers, buttons: button === "right" ? 2 : 1 });
    await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: i, modifiers, buttons: 0 });
  }
}

async function drag(tabId, [x1, y1], [x2, y2], modifiers) {
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: x1, y: y1, modifiers });
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x: x1, y: y1, button: "left", clickCount: 1, buttons: 1, modifiers });
  const steps = 12;
  for (let i = 1; i <= steps; i++) {
    await cdp(tabId, "Input.dispatchMouseEvent", {
      type: "mouseMoved", x: x1 + ((x2 - x1) * i) / steps, y: y1 + ((y2 - y1) * i) / steps, button: "left", buttons: 1, modifiers,
    });
  }
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x: x2, y: y2, button: "left", clickCount: 1, buttons: 0, modifiers });
}

const KEY_ALIASES = {
  enter: "Enter", return: "Enter", tab: "Tab", escape: "Escape", esc: "Escape", backspace: "Backspace",
  delete: "Delete", del: "Delete", space: " ", spacebar: " ", up: "ArrowUp", arrowup: "ArrowUp", down: "ArrowDown",
  arrowdown: "ArrowDown", left: "ArrowLeft", arrowleft: "ArrowLeft", right: "ArrowRight", arrowright: "ArrowRight",
  pageup: "PageUp", page_up: "PageUp", prior: "PageUp", pagedown: "PageDown", page_down: "PageDown", next: "PageDown",
  home: "Home", end: "End", insert: "Insert",
};
const KEY_DEFS = {
  Enter: [13, "Enter", "\r"], Tab: [9, "Tab"], Escape: [27, "Escape"], Backspace: [8, "Backspace"], Delete: [46, "Delete"],
  " ": [32, "Space", " "], ArrowUp: [38, "ArrowUp"], ArrowDown: [40, "ArrowDown"], ArrowLeft: [37, "ArrowLeft"],
  ArrowRight: [39, "ArrowRight"], PageUp: [33, "PageUp"], PageDown: [34, "PageDown"], Home: [36, "Home"], End: [35, "End"],
  Insert: [45, "Insert"],
};
for (let i = 1; i <= 12; i++) { KEY_DEFS["F" + i] = [111 + i, "F" + i]; KEY_ALIASES["f" + i] = "F" + i; }
const MAC_COMMANDS = { a: "selectAll", c: "copy", x: "cut", v: "paste", z: "undo" };

async function pressCombo(tabId, combo) {
  const parts = combo.split("+");
  let keyName = parts.pop();
  if (keyName === "" && parts.length) { parts.pop(); keyName = "+"; }
  const modifiers = parseModifiers(parts.join("+"));
  if ((modifiers & 6) && ["=", "-", "0", "+"].includes(keyName)) {
    throw new Error("Page zoom shortcuts are not supported. Use the zoom action to look closer at a region.");
  }
  const key = KEY_ALIASES[keyName.toLowerCase()] ?? keyName;
  let def = KEY_DEFS[key];
  if (!def) {
    if ([...key].length !== 1) throw new Error(`Unknown key "${keyName}".`);
    const up = key.toUpperCase();
    const code = /[A-Z]/.test(up) ? "Key" + up : /[0-9]/.test(key) ? "Digit" + key : "";
    def = [/[A-Z0-9]/.test(up) ? up.charCodeAt(0) : 0, code, modifiers & 8 ? up : key];
  }
  const [keyCode, code, text] = def;
  const printable = !!text && !(modifiers & 7);
  const base = {
    key: KEY_DEFS[key] ? key : text, code,
    windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers,
  };
  const down = { type: printable ? "keyDown" : "rawKeyDown", ...base };
  if (printable) Object.assign(down, { text, unmodifiedText: text });
  const p = await platform();
  if (p.os === "mac" && (modifiers & 4) && MAC_COMMANDS[key.toLowerCase()]) down.commands = [MAC_COMMANDS[key.toLowerCase()]];
  await cdp(tabId, "Input.dispatchKeyEvent", down);
  await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

function waitForLoad(tabId, timeout = 20000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve();
    };
    const listener = (id, info) => { if (id === tabId && info.status === "complete") finish(); };
    chrome.tabs.onUpdated.addListener(listener);
    const timer = setTimeout(finish, timeout);
  });
}

// ---------------- tools ----------------

async function runTool(info, tool, args) {
  const s = await getSession(info);
  checkStopped(s);
  const fn = TOOLS[tool];
  if (!fn) throw new Error(`Unknown tool: ${tool}`);
  return fn(s, args);
}

const TOOLS = {
  async tabs_context_mcp(s, a) {
    if (a.createIfEmpty && !(await sessionTabs(s)).length) await createSessionTab(s);
    return { text: await contextText(s) };
  },

  async tabs_create_mcp(s, a) {
    const tab = await createSessionTab(s);
    if (a.url) await TOOLS.navigate(s, { url: a.url, tabId: tab.id });
    return { text: `Created tab ${tab.id}.\n\n${await contextText(s)}` };
  },

  async tabs_close_mcp(s, a) {
    const tab = await requireTab(s, a.tabId);
    await chrome.tabs.remove(tab.id);
    return { text: `Closed tab ${tab.id}.\n\n${await contextText(s)}` };
  },

  async navigate(s, a) {
    const url = String(a.url || "").trim();
    if (!url) throw new Error("url is required.");
    const history = url === "back" || url === "forward";
    let tab;
    let standalone = false;
    if (a.tabId == null) {
      if (history) throw new Error("tabId is required for back and forward.");
      let tabs = await sessionTabs(s);
      if (!tabs.length) { await createSessionTab(s); tabs = await sessionTabs(s); }
      tab = tabs[0];
      standalone = true;
    } else {
      tab = await requireTab(s, a.tabId);
    }
    if (history) {
      await ensureAllowed(s, tab.url, "navigate");
      const loaded = waitForLoad(tab.id, 15000);
      await (url === "back" ? chrome.tabs.goBack(tab.id) : chrome.tabs.goForward(tab.id));
      await loaded;
    } else {
      const full = /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : "https://" + url;
      await ensureAllowed(s, full, "navigate");
      checkStopped(s);
      // Watch console and network from the first request of the new page.
      await ensureDebugger(tab.id).catch(() => {});
      const loaded = waitForLoad(tab.id);
      await chrome.tabs.update(tab.id, { url: full });
      await loaded;
    }
    const t = await chrome.tabs.get(tab.id);
    if (hostOf(t.url)) await ensureDebugger(t.id).catch(() => {});
    await gifFrame(s, t.id, { kind: "nav", label: `Go to ${t.url}` });
    return { text: `Tab ${t.id}: ${t.title}\n${t.url}${standalone ? `\n\n${await contextText(s)}` : ""}` };
  },

  async computer(s, a) {
    const action = a.action;
    if (action === "wait") {
      const d = Math.min(10, Math.max(0, num(a.duration, 1)));
      await sleep(d * 1000);
      return { text: `Waited ${d} seconds.` };
    }
    return withPage(s, a.tabId, "computer", async (tab) => {
      const id = tab.id;
      let covered = "";
      const point = async () => {
        if (a.ref) {
          const p = await callHelper(id, "locate", [a.ref]);
          if (p.error) throw new Error(p.error);
          if (p.covered) covered = ` Note: ${a.ref} looks covered by ${p.covered}, so the click may have gone to that element.`;
          return [p.x, p.y];
        }
        if (Array.isArray(a.coordinate) && a.coordinate.length === 2) return a.coordinate.map(Number);
        throw new Error(`${action} needs a coordinate or a ref.`);
      };
      const scale = Math.min(1, Math.max(0.1, num(a.scale, 1)));
      const summary = a.action_summary ? ` (${a.action_summary})` : "";
      switch (action) {
        case "screenshot": {
          const shot = await captureVisible(tab, { scale });
          const imageId = storeImage(shot.data, "image/jpeg");
          await gifFrame(s, id, {});
          return {
            image: shot.data, mime: "image/jpeg", imageId,
            text: `Screenshot ${imageId} of tab ${id}. Viewport ${shot.vw}x${shot.vh}` +
              (scale !== 1 ? `, image scaled to ${shot.w}x${shot.h}` : "") +
              `. Coordinates use the ${shot.vw}x${shot.vh} viewport frame.`,
          };
        }
        case "zoom": {
          if (!Array.isArray(a.region) || a.region.length !== 4) throw new Error("zoom needs region [x0, y0, x1, y1].");
          const [x0, y0, x1, y1] = a.region.map(Number);
          const w = Math.abs(x1 - x0), h = Math.abs(y1 - y0);
          if (w < 1 || h < 1) throw new Error("The zoom region is empty.");
          const shot = await captureVisible(tab, { region: [x0, y0, x1, y1], scale: Math.min(4, Math.max(1, 800 / w)) * scale });
          const imageId = storeImage(shot.data, "image/jpeg");
          return {
            image: shot.data, mime: "image/jpeg", imageId,
            text: `Zoomed view ${imageId} of (${x0}, ${y0})-(${x1}, ${y1}) in tab ${id}, shown at ${shot.w}x${shot.h}.`,
          };
        }
        case "left_click": case "right_click": case "double_click": case "triple_click": {
          const [x, y] = await point();
          await ensureDebugger(id);
          const count = { left_click: 1, right_click: 1, double_click: 2, triple_click: 3 }[action];
          await mouseClick(id, x, y, count, action === "right_click" ? "right" : "left", parseModifiers(a.modifiers));
          await sleep(150);
          const verb = { left_click: "Clicked", right_click: "Right-clicked", double_click: "Double-clicked", triple_click: "Triple-clicked" }[action];
          await gifFrame(s, id, { kind: "click", x, y, label: `${verb}${summary}` });
          return { text: `${verb} at (${Math.round(x)}, ${Math.round(y)})${a.ref ? ` on ${a.ref}` : ""}.${covered}` };
        }
        case "hover": {
          const [x, y] = await point();
          await ensureDebugger(id);
          await cdp(id, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
          await sleep(150);
          return { text: `Moved the mouse to (${Math.round(x)}, ${Math.round(y)}).` };
        }
        case "type": {
          if (a.text == null) throw new Error("type needs text.");
          await ensureDebugger(id);
          await cdp(id, "Input.insertText", { text: String(a.text) });
          await gifFrame(s, id, { kind: "type", label: `Typed "${clip(a.text, 40)}"` });
          return { text: `Typed ${String(a.text).length} characters.` };
        }
        case "key": {
          const seq = String(a.text || "").trim().split(/\s+/).filter(Boolean);
          if (!seq.length) throw new Error("key needs text, such as \"Enter\" or \"ctrl+a\".");
          const repeat = Math.min(100, Math.max(1, Math.floor(num(a.repeat, 1))));
          await ensureDebugger(id);
          for (let r = 0; r < repeat; r++) for (const k of seq) await pressCombo(id, k);
          await gifFrame(s, id, { kind: "key", label: `Pressed ${seq.join(" ")}${repeat > 1 ? ` ×${repeat}` : ""}` });
          return { text: `Pressed ${seq.join(" ")}${repeat > 1 ? ` ${repeat} times` : ""}.` };
        }
        case "scroll": {
          const dir = a.scroll_direction;
          if (!["up", "down", "left", "right"].includes(dir)) throw new Error("scroll needs scroll_direction: up, down, left or right.");
          let x, y;
          if (Array.isArray(a.coordinate) && a.coordinate.length === 2) [x, y] = a.coordinate.map(Number);
          else {
            await ensureDebugger(id);
            const v = (await cdp(id, "Page.getLayoutMetrics")).cssVisualViewport;
            x = v.clientWidth / 2; y = v.clientHeight / 2;
          }
          const ticks = Math.min(10, Math.max(1, Math.round(num(a.scroll_amount, 3))));
          await ensureDebugger(id);
          await cdp(id, "Input.dispatchMouseEvent", {
            type: "mouseWheel", x, y,
            deltaX: dir === "left" ? -100 * ticks : dir === "right" ? 100 * ticks : 0,
            deltaY: dir === "up" ? -100 * ticks : dir === "down" ? 100 * ticks : 0,
          });
          await sleep(250);
          const si = await callHelper(id, "scrollInfo");
          await gifFrame(s, id, { kind: "scroll", label: `Scrolled ${dir}` });
          return { text: `Scrolled ${dir} ${ticks} ticks at (${Math.round(x)}, ${Math.round(y)}). Page scroll: ${si.y} of ${si.max}px.` };
        }
        case "scroll_to": {
          if (!a.ref) throw new Error("scroll_to needs a ref.");
          const r = await callHelper(id, "scrollTo", [a.ref]);
          if (r.error) throw new Error(r.error);
          return { text: `Scrolled ${a.ref} into view.` };
        }
        case "left_click_drag": {
          if (!Array.isArray(a.start_coordinate) || !Array.isArray(a.coordinate)) {
            throw new Error("left_click_drag needs start_coordinate and coordinate.");
          }
          const from = a.start_coordinate.map(Number), to = a.coordinate.map(Number);
          await ensureDebugger(id);
          await drag(id, from, to, parseModifiers(a.modifiers));
          await gifFrame(s, id, { kind: "drag", x: from[0], y: from[1], x2: to[0], y2: to[1], label: `Dragged${summary}` });
          return { text: `Dragged from (${from.join(", ")}) to (${to.join(", ")}).` };
        }
        default:
          throw new Error(`Unknown computer action: ${action}`);
      }
    });
  },

  async read_page(s, a) {
    return withPage(s, a.tabId, "read_page", async (tab) => {
      const r = await callHelper(tab.id, "readPage", [a.filter === "interactive" ? "interactive" : "all", num(a.depth, 15), a.ref_id || null, num(a.max_chars, 50000)]);
      if (r.error) throw new Error(r.error);
      return { text: `Tab ${tab.id}: ${r.title}\n${r.url}\n\n${r.text}` };
    });
  },

  async find(s, a) {
    return withPage(s, a.tabId, "find", async (tab) => {
      const r = await callHelper(tab.id, "find", [a.query]);
      if (r.error) throw new Error(r.error);
      return { text: r.text };
    });
  },

  async form_input(s, a) {
    return withPage(s, a.tabId, "form_input", async (tab) => {
      const r = await callHelper(tab.id, "formInput", [a.ref, a.value]);
      if (r.error) throw new Error(r.error);
      await gifFrame(s, tab.id, { kind: "type", label: a.action_summary || `Set ${a.ref}` });
      return { text: r.text };
    });
  },

  async get_page_text(s, a) {
    return withPage(s, a.tabId, "get_page_text", async (tab) => {
      const r = await callHelper(tab.id, "pageText", [100000]);
      return { text: `Tab ${tab.id}: ${r.title}\n${r.url}\n\n${r.text}${r.truncated ? "\n\n[Truncated at 100000 characters.]" : ""}` };
    });
  },

  async javascript_tool(s, a) {
    if (a.action && a.action !== "javascript_exec") throw new Error("action must be 'javascript_exec'.");
    return withPage(s, a.tabId, "javascript_tool", async (tab) => {
      await ensureDebugger(tab.id);
      const res = await cdp(tab.id, "Runtime.evaluate", {
        expression: String(a.text || ""), replMode: true, awaitPromise: true, returnByValue: true, userGesture: true,
      });
      if (res.exceptionDetails) {
        throw new Error((res.exceptionDetails.exception && res.exceptionDetails.exception.description) || res.exceptionDetails.text || "Evaluation failed.");
      }
      const r = res.result || {};
      let out;
      if (r.subtype === "node" || r.subtype === "error") out = r.description;
      else if ("value" in r) out = typeof r.value === "string" ? r.value : JSON.stringify(r.value, null, 2);
      else out = r.unserializableValue || r.description || r.type;
      out = out === undefined ? "undefined" : String(out);
      return { text: out.length > 50000 ? out.slice(0, 50000) + "\n[Truncated at 50000 characters.]" : out };
    });
  },

  async read_console_messages(s, a) {
    return withPage(s, a.tabId, "read_console_messages", async (tab) => {
      const fresh = !attached.has(tab.id);
      await ensureDebugger(tab.id);
      let list = consoleLogs.get(tab.id) || [];
      if (a.onlyErrors) list = list.filter((m) => m.level === "error" || m.level === "exception");
      if (a.pattern) {
        let re;
        try { re = new RegExp(a.pattern, "i"); } catch (e) { throw new Error(`Invalid pattern: ${e.message}`); }
        list = list.filter((m) => re.test(m.text));
      }
      const out = list.slice(-Math.max(1, num(a.limit, 100)));
      if (a.clear) consoleLogs.set(tab.id, []);
      if (!out.length) {
        return { text: fresh ? "No messages yet. Open Browser started watching this tab's console just now; reload the page or repeat the action to capture messages." : "No console messages matched." };
      }
      return { text: out.map((m) => `[${m.level}] ${m.text}${m.url ? ` (${clip(m.url, 100)})` : ""}`).join("\n") };
    }, { indicator: false });
  },

  async read_network_requests(s, a) {
    return withPage(s, a.tabId, "read_network_requests", async (tab) => {
      const fresh = !attached.has(tab.id);
      await ensureDebugger(tab.id);
      let list = [...netFor(tab.id).values()];
      if (a.urlPattern) list = list.filter((r) => r.url.includes(a.urlPattern));
      const out = list.slice(-Math.max(1, num(a.limit, 100)));
      if (a.clear) netLogs.set(tab.id, new Map());
      if (!out.length) {
        return { text: fresh ? "No requests yet. Open Browser started watching this tab's network just now; reload the page or repeat the action to capture requests." : "No network requests matched." };
      }
      return {
        text: out.map((r) => `${r.method} ${r.failed ? `FAILED (${r.failed})` : r.status ?? "pending"} ${r.type} ${clip(r.url, 300)}`).join("\n"),
      };
    }, { indicator: false });
  },

  async resize_window(s, a) {
    const tab = await requireTab(s, a.tabId);
    const size = { state: "normal", width: Math.round(num(a.width, 1280)), height: Math.round(num(a.height, 800)) };
    let w;
    try {
      w = await chrome.windows.update(tab.windowId, size);
    } catch {
      // Chrome refuses bounds that are mostly off-screen; try from the top-left corner.
      try {
        w = await chrome.windows.update(tab.windowId, { ...size, left: 0, top: 0 });
      } catch {
        throw new Error(`The screen is too small for a ${size.width}x${size.height} window. Try a smaller size.`);
      }
    }
    return { text: `Window ${w.id} is now ${w.width}x${w.height}.` };
  },

  async file_upload(s, a) {
    return withPage(s, a.tabId, "file_upload", async (tab) => {
      if (a.origin) {
        const o = new URL(tab.url).origin;
        if (o !== a.origin) throw new Error(`The tab is on ${o}, not ${a.origin}. Upload refused.`);
      }
      if (!Array.isArray(a.paths) || !a.paths.length) throw new Error("paths must list at least one file.");
      const token = crypto.randomUUID();
      const m = await callHelper(tab.id, "markUpload", [a.ref, token]);
      if (m.error) throw new Error(m.error);
      await ensureDebugger(tab.id);
      const sel = `document.querySelector('[data-open-browser-upload="${token}"]')`;
      const res = await cdp(tab.id, "Runtime.evaluate", { expression: sel });
      const objectId = res.result && res.result.objectId;
      if (!objectId) throw new Error("Could not reach the file input.");
      try {
        await cdp(tab.id, "DOM.setFileInputFiles", { files: a.paths, objectId });
      } finally {
        await cdp(tab.id, "Runtime.evaluate", { expression: `${sel}?.removeAttribute('data-open-browser-upload')` }).catch(() => {});
        await cdp(tab.id, "Runtime.releaseObject", { objectId }).catch(() => {});
      }
      return { text: `Attached ${a.paths.length} file(s) to ${a.ref}.` };
    });
  },

  async upload_image(s, a) {
    return withPage(s, a.tabId, "upload_image", async (tab) => {
      const img = images.get(a.imageId);
      if (!img) throw new Error(`Screenshot ${a.imageId} is unknown or expired. Take a new screenshot first.`);
      const hasCoord = Array.isArray(a.coordinate) && a.coordinate.length === 2;
      if (!!a.ref === hasCoord) throw new Error("Give either ref or coordinate, not both.");
      const filename = String(a.filename || "image.png").replace(/[\\/:*?"<>|]/g, "_");
      let b64 = img.data, mime = img.mime;
      if (/\.png$/i.test(filename)) { b64 = await toPng(img.data); mime = "image/png"; }
      const r = await callHelper(tab.id, "dropFile", [b64, mime, filename, a.ref || null, hasCoord ? a.coordinate[0] : null, hasCoord ? a.coordinate[1] : null]);
      if (r.error) throw new Error(r.error);
      return { text: r.text };
    });
  },

  async gif_creator(s, a) {
    const tab = await requireTab(s, a.tabId);
    switch (a.action) {
      case "start_recording":
        s.gif = { recording: true, frames: [] };
        return { text: "Recording started. Take a screenshot now to capture the first frame." };
      case "stop_recording":
        if (!s.gif) throw new Error("Nothing is being recorded.");
        s.gif.recording = false;
        return { text: `Recording stopped with ${s.gif.frames.length} frames. Use export to save the GIF.` };
      case "clear":
        s.gif = null;
        return { text: "Recorded frames cleared." };
      case "export": {
        const frames = (s.gif && s.gif.frames) || [];
        if (!frames.length) throw new Error("No frames recorded. Start recording, then take screenshots or act on the page.");
        const bytes = await encodeGif(frames, a.options || {});
        const b64 = bytesToB64(bytes);
        const kb = Math.round(bytes.length / 1024);
        const filename = String(a.filename || `recording-${Date.now()}.gif`).replace(/[\\/:*?"<>|]/g, "_");
        if (Array.isArray(a.coordinate) && a.coordinate.length === 2) {
          await ensureAllowed(s, tab.url, "gif_creator");
          const r = await callHelper(tab.id, "dropFile", [b64, "image/gif", filename, null, a.coordinate[0], a.coordinate[1]]);
          if (r.error) throw new Error(r.error);
          return { text: `${r.text} (${frames.length} frames, ${kb} KB)` };
        }
        const path = await download(`data:image/gif;base64,${b64}`, `open-browser/${filename}`);
        return { text: `Saved a ${frames.length}-frame GIF (${kb} KB) to ${path}` };
      }
      default:
        throw new Error("action must be start_recording, stop_recording, export or clear.");
    }
  },
};

// ---------------- messages from the popup, approval window and pages ----------------

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    switch (msg && msg.type) {
      case "status": {
        const st = await settings();
        return {
          connected: !!ws && ws.readyState === WebSocket.OPEN, version: VERSION, sessions: hubSessions,
          name: await browserName(), ...st,
        };
      }
      case "approval_info": {
        const e = approvals.get(msg.id);
        return e ? e.info : null;
      }
      case "approval_answer":
        finishApproval(msg.id, msg.answer);
        return { ok: true };
      case "stop_from_page":
        await stopSessionForTab(sender.tab);
        return { ok: true };
      case "reconnect":
        reconnect();
        return { ok: true };
    }
    return null;
  })().then(reply, (e) => reply({ error: String(e) }));
  return true;
});

connect();
