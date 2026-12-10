// The first Open Browser server process on a computer becomes the hub: it
// listens on 127.0.0.1 for the browser extension(s) and for other server
// processes (one per OpenCode / OpenWork workspace). The others join as peers
// with a private token. If the hub exits, a peer takes over.

import { WebSocketServer, WebSocket } from "ws";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const STATE_DIR = process.env.OPEN_BROWSER_HOME || join(homedir(), ".open-browser");
const HUB_FILE = join(STATE_DIR, "hub.json");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms) {
  const end = Date.now() + ms;
  while (!fn() && Date.now() < end) await sleep(150);
  return fn();
}

export const NOT_CONNECTED =
  "The Open Browser extension is not connected. Open Chrome and check that the extension is installed and enabled (its icon shows ON when connected).";

export class Hub {
  constructor({ port, extensionId, log }) {
    this.port = port;
    this.allowedOrigin = `chrome-extension://${extensionId}`;
    this.log = log;
    this.token = randomBytes(24).toString("hex");
    this.extensions = new Map();
    this.sessions = new Map();
    this.pending = new Map();
    this.nextId = 1;
  }

  start() {
    return new Promise((resolve) => {
      const wss = new WebSocketServer({
        host: "127.0.0.1",
        port: this.port,
        maxPayload: 128 * 1024 * 1024,
        verifyClient: (info, cb) => this.verify(info, cb),
      });
      wss.once("listening", () => {
        this.wss = wss;
        try {
          mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
          writeFileSync(HUB_FILE, JSON.stringify({ port: this.port, token: this.token, pid: process.pid }), { mode: 0o600 });
        } catch (e) {
          this.log(`could not write ${HUB_FILE}: ${e.message}`);
        }
        resolve(true);
      });
      wss.once("error", (e) => {
        if (e.code !== "EADDRINUSE") this.log(`hub error: ${e.message}`);
        resolve(false);
      });
      wss.on("connection", (sock, req) => {
        if ((req.url || "").startsWith("/peer")) this.onPeer(sock);
        else this.onExtension(sock);
      });
    });
  }

  verify(info, cb) {
    const url = info.req.url || "";
    if (url === "/open-browser" || url.startsWith("/open-browser?")) return cb(info.origin === this.allowedOrigin, 401);
    if (url === "/peer") {
      // Browsers always send an Origin header; local server processes do not.
      return cb(!info.origin && info.req.headers["x-open-browser-token"] === this.token, 401);
    }
    cb(false, 404);
  }

  onExtension(sock) {
    let deviceId = null;
    sock.on("message", (data) => {
      let m;
      try { m = JSON.parse(data); } catch { return; }
      if (m.type === "ping") return sock.send('{"type":"pong"}');
      if (m.type === "hello") {
        deviceId = m.deviceId || randomUUID();
        const old = this.extensions.get(deviceId);
        if (old && old.sock !== sock) try { old.sock.close(); } catch {}
        this.extensions.set(deviceId, {
          sock, info: { deviceId, name: m.name || "Chrome", platform: m.platform || "", version: m.version || "" },
        });
        this.log(`browser connected: ${m.name} (${deviceId.slice(0, 8)})`);
        this.pushSessions();
        return;
      }
      if (m.type === "result") this.settle(m);
    });
    sock.on("close", () => {
      if (!deviceId || !this.extensions.get(deviceId) || this.extensions.get(deviceId).sock !== sock) return;
      this.extensions.delete(deviceId);
      this.log("browser disconnected");
      for (const [id, p] of this.pending) {
        if (p.deviceId !== deviceId) continue;
        this.pending.delete(id);
        clearTimeout(p.timer);
        p.reject(new Error("The browser disconnected."));
      }
    });
  }

  onPeer(sock) {
    let session = null;
    sock.on("message", async (data) => {
      let m;
      try { m = JSON.parse(data); } catch { return; }
      if (m.type === "hello") {
        session = { id: m.session.id, label: m.session.label, selected: m.session.selected || null };
        this.sessions.set(session.id, session);
        this.pushSessions();
        sock.send(JSON.stringify({ type: "welcome" }));
        return;
      }
      if (!session) return;
      const reply = (ok, payload) => {
        if (sock.readyState !== WebSocket.OPEN) return;
        sock.send(JSON.stringify(ok ? { type: "result", id: m.id, ok, result: payload } : { type: "result", id: m.id, ok, error: payload }));
      };
      try {
        if (m.type === "call") reply(true, await this.route(session, m.tool, m.args, m.timeout));
        else if (m.type === "browsers") reply(true, this.browsers(session));
        else if (m.type === "select") reply(true, this.select(session, m.deviceId));
      } catch (e) {
        reply(false, e.message);
      }
    });
    sock.on("close", () => {
      if (!session) return;
      this.sessions.delete(session.id);
      this.pushSessions();
    });
  }

  addLocalSession(session) {
    this.sessions.set(session.id, session);
    this.pushSessions();
  }

  pushSessions() {
    const sessions = [...this.sessions.values()].map((s) => ({ id: s.id, label: s.label }));
    const msg = JSON.stringify({ type: "sessions", sessions });
    for (const { sock } of this.extensions.values()) if (sock.readyState === WebSocket.OPEN) sock.send(msg);
  }

  pickBrowser(session) {
    if (session.selected) {
      const e = this.extensions.get(session.selected);
      if (e) return e;
      throw new Error("The selected browser is not connected any more. Call list_connected_browsers.");
    }
    const all = [...this.extensions.values()];
    if (all.length <= 1) return all[0] || null;
    throw new Error(`${all.length} browsers are connected and none is selected for this session. Call list_connected_browsers, ask the user which one to use, then call select_browser.`);
  }

  async route(session, tool, args, timeoutMs = 180000) {
    let ext = this.pickBrowser(session);
    if (!ext) {
      await waitFor(() => this.extensions.size > 0, 6000);
      ext = this.pickBrowser(session);
    }
    if (!ext) throw new Error(NOT_CONNECTED);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${tool} timed out.`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, deviceId: ext.info.deviceId });
      ext.sock.send(JSON.stringify({ type: "call", id, session: { id: session.id, label: session.label }, tool, args }));
    });
  }

  settle(m) {
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    clearTimeout(p.timer);
    m.ok ? p.resolve(m.result) : p.reject(new Error(m.error));
  }

  browsers(session) {
    const n = this.extensions.size;
    return [...this.extensions.values()].map((e) => ({
      ...e.info, inUse: session.selected ? session.selected === e.info.deviceId : n === 1,
    }));
  }

  select(session, deviceId) {
    const e = this.extensions.get(deviceId);
    if (!e) throw new Error(`No connected browser has deviceId ${deviceId}. Call list_connected_browsers.`);
    session.selected = deviceId;
    return { name: e.info.name, deviceId };
  }
}

// Used by each MCP server process: talks to the hub, in-process or as a peer.
export class Bridge {
  constructor({ port, extensionId, session, log }) {
    Object.assign(this, { port, extensionId, session, log });
    this.hub = null;
    this.peer = null;
    this.pending = new Map();
    this.nextId = 1;
    this.electing = null;
  }

  start() {
    return this.elect();
  }

  elect() {
    if (!this.electing) this.electing = this.doElect().finally(() => { this.electing = null; });
    return this.electing;
  }

  async becomeHub() {
    const hub = new Hub({ port: this.port, extensionId: this.extensionId, log: this.log });
    if (!(await hub.start())) return false;
    this.hub = hub;
    this.peer = null;
    hub.addLocalSession(this.session);
    this.log(`hub listening on 127.0.0.1:${this.port}`);
    return true;
  }

  async doElect() {
    for (let attempt = 0; attempt < 40; attempt++) {
      if (await this.becomeHub()) return;
      let info = null;
      try { info = JSON.parse(readFileSync(HUB_FILE, "utf8")); } catch {}
      if (info && info.token && info.port === this.port && (await this.joinAsPeer(info.token))) return;
      await sleep(150 + Math.random() * 350);
    }
    this.log(`could not start or reach the Open Browser hub on port ${this.port}`);
  }

  joinAsPeer(token) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; resolve(v); } };
      const sock = new WebSocket(`ws://127.0.0.1:${this.port}/peer`, { headers: { "x-open-browser-token": token } });
      sock.on("open", () => sock.send(JSON.stringify({ type: "hello", session: this.session })));
      sock.on("message", (data) => {
        let m;
        try { m = JSON.parse(data); } catch { return; }
        if (m.type === "welcome") {
          this.peer = sock;
          this.hub = null;
          this.log("joined the Open Browser hub");
          done(true);
          return;
        }
        if (m.type === "result") {
          const p = this.pending.get(m.id);
          if (!p) return;
          this.pending.delete(m.id);
          clearTimeout(p.timer);
          m.ok ? p.resolve(m.result) : p.reject(new Error(m.error));
        }
      });
      sock.on("unexpected-response", () => done(false));
      sock.on("error", () => done(false));
      sock.on("close", () => {
        done(false);
        if (this.peer !== sock) return;
        this.peer = null;
        for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error("The Open Browser hub restarted. Try the action again.")); }
        this.pending.clear();
        setTimeout(() => this.elect(), 100 + Math.random() * 400);
      });
    });
  }

  request(msg, timeoutMs) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("The Open Browser hub did not answer in time.")); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.peer.send(JSON.stringify({ ...msg, id }));
    });
  }

  async ready() {
    if (!this.hub && !this.peer) {
      this.elect();
      await waitFor(() => this.hub || this.peer, 6000);
    }
    if (!this.hub && !this.peer) throw new Error("Open Browser could not reach its local hub. Try again in a moment.");
  }

  async call(tool, args, timeoutMs = 180000) {
    await this.ready();
    if (this.hub) return this.hub.route(this.session, tool, args, timeoutMs);
    return this.request({ type: "call", tool, args, timeout: timeoutMs }, timeoutMs + 5000);
  }

  async browsers() {
    await this.ready();
    return this.hub ? this.hub.browsers(this.session) : this.request({ type: "browsers" }, 10000);
  }

  async select(deviceId) {
    await this.ready();
    const r = this.hub ? this.hub.select(this.session, deviceId) : await this.request({ type: "select", deviceId }, 10000);
    this.session.selected = deviceId;
    return r;
  }
}
