#!/usr/bin/env node
// Open Browser MCP server for OpenCode and OpenWork. Tool names and inputs
// follow the Claude in Chrome browser tools, so prompts and skills written for
// those tools work here too.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { Bridge, STATE_DIR } from "./hub.mjs";

const VERSION = "0.2.0";
const PORT = Number(process.env.OPEN_BROWSER_PORT) || 47821;
const EXTENSION_ID = process.env.OPEN_BROWSER_EXTENSION_ID || "pnpmecenmjgaodgdkadlcjfagpacgkcj";
const LABEL = process.env.OPEN_BROWSER_SESSION_LABEL || basename(process.cwd()) || "OpenCode";

const log = (...a) => console.error("[open-browser]", ...a);

const bridge = new Bridge({
  port: PORT, extensionId: EXTENSION_ID, log,
  session: { id: randomUUID(), label: LABEL, selected: null },
});

const server = new McpServer({ name: "open-browser", version: VERSION });
const handlers = new Map();

function toContent(r) {
  const content = [];
  if (r && r.image) content.push({ type: "image", data: r.image, mimeType: r.mime || "image/jpeg" });
  if (r && r.text != null) content.push({ type: "text", text: String(r.text) });
  return content.length ? content : [{ type: "text", text: JSON.stringify(r ?? null) }];
}

function register(name, description, shape, handler) {
  const run = async (args) => {
    try {
      const r = await handler(args || {});
      return Array.isArray(r) ? { content: r } : r;
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: e.message }] };
    }
  };
  handlers.set(name, run);
  server.registerTool(name, { description, inputSchema: shape }, run);
}

const browserTool = (name, description, shape, before) =>
  register(name, description, shape, async (args) => {
    if (before) args = await before(args);
    return toContent(await bridge.call(name, args));
  });

// ---------- shared schema pieces ----------

const tabId = z.number().int().describe("Tab ID from tabs_context_mcp. Must be a tab in this session's group.");
const coord = z.array(z.number()).length(2);
const summary = z.string().optional().describe("A few words on what this action does on the page, e.g. 'Opens the Filters menu'.");

// ---------- tabs ----------

browserTool("tabs_context_mcp",
  "List the tabs in this session's Open Browser tab group. Call this first. Each conversation should work in its own tabs (tabs_create_mcp) unless the user asks to use an existing tab; the user can drag a tab into the group to share it.",
  { createIfEmpty: z.boolean().optional().describe("Create the group with one empty tab if it does not exist yet.") });

browserTool("tabs_create_mcp",
  "Open a new empty tab in this session's tab group and return its ID. Close tabs you no longer need with tabs_close_mcp before you finish, unless the user wants them kept.",
  { url: z.string().optional().describe("Optional URL to open in the new tab.") });

browserTool("tabs_close_mcp", "Close a tab in this session's tab group.", { tabId });

browserTool("navigate",
  "Go to a URL, or 'back' / 'forward' in history, and wait for the page to load. Without tabId, the first tab in this session's group is used (the group is created if needed). If a site cannot be reached or the user declines it, tell the user and do not try another way.",
  {
    url: z.string().describe("URL (https:// is added if missing), or 'back' / 'forward'."),
    tabId: tabId.optional(),
  });

browserTool("resize_window", "Resize the browser window that holds the tab.", {
  width: z.number().describe("Window width in pixels."),
  height: z.number().describe("Window height in pixels."),
  tabId,
});

// ---------- computer ----------

register("computer",
  "Use the mouse and keyboard in a tab and take screenshots. Take a screenshot to find coordinates before clicking, and click the center of elements. Coordinates are viewport pixels as shown in the screenshot (always in the full-size frame, even when scale is used). Actions: left_click, right_click, double_click, triple_click, hover, left_click_drag, type, key, scroll, scroll_to, screenshot, zoom, wait.",
  {
    action: z.enum(["left_click", "right_click", "type", "screenshot", "wait", "scroll", "key", "left_click_drag", "double_click", "triple_click", "zoom", "scroll_to", "hover"]),
    tabId,
    coordinate: coord.optional().describe("(x, y) in viewport pixels. For left_click_drag, the end point."),
    start_coordinate: coord.optional().describe("(x, y) start point for left_click_drag."),
    ref: z.string().optional().describe("Element ref from read_page or find (e.g. ref_12); an alternative to coordinate for clicks and hover, required for scroll_to."),
    text: z.string().optional().describe("Text to type, or keys to press for key: space-separated, with combinations like ctrl+a, shift+Tab, Enter, Backspace, PageDown."),
    modifiers: z.string().optional().describe("Modifier keys for clicks: ctrl, shift, alt, cmd/meta, combined with + (e.g. ctrl+shift)."),
    repeat: z.number().int().min(1).max(100).optional().describe("Times to repeat the key sequence."),
    scroll_direction: z.enum(["up", "down", "left", "right"]).optional(),
    scroll_amount: z.number().min(1).max(10).optional().describe("Scroll wheel ticks. Default 3."),
    region: z.array(z.number()).length(4).optional().describe("(x0, y0, x1, y1) viewport rectangle for zoom."),
    duration: z.number().min(0).max(10).optional().describe("Seconds to wait (wait action)."),
    scale: z.number().min(0.1).max(1).optional().describe("Shrink the returned screenshot/zoom image; coordinates stay in the full-size frame."),
    save_to_disk: z.boolean().optional().describe("Save the screenshot/zoom image to a file and return its path."),
    action_summary: summary,
  },
  async (args) => {
    const r = await bridge.call("computer", args);
    const content = toContent(r);
    if (args.save_to_disk && r && r.image) {
      const dir = join(STATE_DIR, "screenshots");
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${r.imageId || Date.now()}.jpg`);
      writeFileSync(file, Buffer.from(r.image, "base64"));
      content.push({ type: "text", text: `Saved to ${file}` });
    }
    return content;
  });

// ---------- reading the page ----------

browserTool("read_page",
  "Get an accessibility-tree view of the page with refs (ref_1, ref_2...) for click, form_input and scroll_to. Refs stay the same while the page is open. filter 'interactive' lists only visible buttons, links and fields.",
  {
    tabId,
    filter: z.enum(["interactive", "all"]).optional().describe("Default: all elements."),
    depth: z.number().optional().describe("Maximum tree depth. Default 15."),
    ref_id: z.string().optional().describe("Read only this element and its children."),
    max_chars: z.number().optional().describe("Output limit. Default 50000."),
  });

browserTool("find",
  "Find elements by what they are or what they say (e.g. 'search box', 'Sign in button', 'price of the blue mug'). Matches names, labels, placeholders and text, and returns up to 20 elements with refs.",
  { query: z.string().describe("What to look for."), tabId });

browserTool("get_page_text",
  "Get the page's text, preferring the main article content. Good for reading articles and long pages.",
  { tabId });

browserTool("form_input",
  "Set a form field by ref: true/false for checkboxes and radios, option value or visible text for selects, text or numbers for other fields.",
  {
    ref: z.string().describe("Element ref from read_page or find."),
    value: z.union([z.string(), z.boolean(), z.number()]),
    tabId,
    action_summary: summary,
  });

browserTool("javascript_tool",
  "Run JavaScript in the page and return the value of the last expression. Top-level await works.",
  {
    action: z.string().describe("Must be 'javascript_exec'."),
    text: z.string().describe("The code to run."),
    tabId,
  });

browserTool("read_console_messages",
  "Read console messages (log, warn, error, exceptions) from a tab since Open Browser started watching it. Pass a pattern to filter.",
  {
    tabId,
    pattern: z.string().optional().describe("Regular expression to filter messages."),
    onlyErrors: z.boolean().optional(),
    clear: z.boolean().optional().describe("Clear stored messages after reading."),
    limit: z.number().optional().describe("Default 100."),
  });

browserTool("read_network_requests",
  "Read HTTP requests made by a tab (documents, XHR, fetch, images...). The list resets when the tab moves to another site.",
  {
    tabId,
    urlPattern: z.string().optional().describe("Only requests whose URL contains this text."),
    clear: z.boolean().optional(),
    limit: z.number().optional().describe("Default 100."),
  });

// ---------- uploads and recording ----------

browserTool("file_upload",
  "Attach files from this computer to a file input (found with read_page or find). Do not click file inputs: that opens a system dialog the agent cannot use.",
  {
    paths: z.array(z.string()).min(1).describe("Absolute paths of files on this computer."),
    ref: z.string().describe("Ref of the file input."),
    tabId,
    origin: z.string().optional().describe("Expected page origin, e.g. https://example.com. The upload is refused if the tab is elsewhere."),
  },
  async (args) => {
    let total = 0;
    const paths = args.paths.map((p) => (isAbsolute(p) ? p : resolve(process.cwd(), p)));
    for (const p of paths) {
      let st;
      try { st = statSync(p); } catch { throw new Error(`File not found: ${p}`); }
      if (!st.isFile()) throw new Error(`Not a file: ${p}`);
      total += st.size;
    }
    if (total > 200 * 1024 * 1024) throw new Error("Files total more than 200 MB.");
    return { ...args, paths };
  });

browserTool("upload_image",
  "Upload a recent screenshot (its imageId from the computer tool) to a file input by ref, or drop it onto the page at a coordinate.",
  {
    imageId: z.string(),
    tabId,
    ref: z.string().optional(),
    coordinate: coord.optional(),
    filename: z.string().optional().describe("Default image.png."),
  });

browserTool("gif_creator",
  "Record the session's browser actions and export them as an animated GIF. Take a screenshot right after start_recording and right before stop_recording. export saves the GIF to the Downloads folder (or drops it on the page at coordinate).",
  {
    action: z.enum(["start_recording", "stop_recording", "export", "clear"]),
    tabId,
    download: z.boolean().optional(),
    filename: z.string().optional(),
    coordinate: coord.optional(),
    options: z.object({
      showClickIndicators: z.boolean().optional(),
      showDragPaths: z.boolean().optional(),
      showActionLabels: z.boolean().optional(),
      showProgressBar: z.boolean().optional(),
      showWatermark: z.boolean().optional(),
      quality: z.number().optional(),
    }).optional(),
  });

// ---------- browsers ----------

register("list_connected_browsers",
  "List the browsers with Open Browser connected (deviceId, name, platform, inUse). If several are connected and none is selected, ask the user which one to use, then call select_browser.",
  {},
  async () => {
    const list = await bridge.browsers();
    if (!list.length) return [{ type: "text", text: "No browsers are connected." }];
    return [{ type: "text", text: list.map((b) => `- ${b.name} (deviceId ${b.deviceId}, ${b.platform}${b.inUse ? ", in use" : ""})`).join("\n") }];
  });

register("select_browser",
  "Use a specific connected browser for this session.",
  { deviceId: z.string() },
  async ({ deviceId }) => {
    const r = await bridge.select(deviceId);
    return [{ type: "text", text: `This session now uses ${r.name}.` }];
  });

// ---------- batch ----------

register("browser_batch",
  "Run several browser tool calls in one round trip, in order, stopping at the first error. Each item is {name, input} exactly as for the tool on its own. Use it when you can predict the next steps, e.g. click a field, type, press Enter, screenshot. Coordinates refer to the screenshot taken before the batch.",
  {
    actions: z.array(z.object({ name: z.string(), input: z.record(z.string(), z.any()) })).min(1),
  },
  async ({ actions }) => {
    const out = [];
    let failed = false;
    for (let i = 0; i < actions.length; i++) {
      const { name, input } = actions[i];
      const h = handlers.get(name);
      if (!h || name === "browser_batch") {
        out.push({ type: "text", text: `[${i + 1}] ${name}: not available in a batch. Stopped.` });
        failed = true;
        break;
      }
      const r = await h(input || {});
      for (const c of r.content) out.push(c.type === "text" ? { ...c, text: `[${i + 1}] ${name}: ${c.text}` } : c);
      if (r.isError) {
        out.push({ type: "text", text: `Stopped after action ${i + 1} of ${actions.length}.` });
        failed = true;
        break;
      }
    }
    return { content: out, isError: failed };
  });

await bridge.start();
await server.connect(new StdioServerTransport());
log(`MCP server ${VERSION} ready (session "${LABEL}")`);

// Exit with the client so the hub port is released.
process.stdin.on("close", () => process.exit(0));
