# Open Browser

A Chrome extension and local MCP server that let [OpenCode](https://opencode.ai) and [OpenWork](https://github.com/different-ai/openwork) use your own Chrome: open tabs, read pages, click, type, fill forms, take screenshots and debug web apps, with the sessions you are already signed in to.

The tool names and inputs match the Claude in Chrome browser tools (`tabs_context_mcp`, `navigate`, `computer`, `read_page`, `find`, `form_input`...), so prompts and skills written for those tools work here too. Everything stays on your computer: the extension talks only to a hub on `127.0.0.1`.

```
OpenCode / OpenWork workspace ─┐
OpenCode / OpenWork workspace ─┼─ open-browser-mcp ⇄ hub on 127.0.0.1 ⇄ Open Browser extension ⇄ Chrome tabs
OpenCode / OpenWork workspace ─┘
```

## Install

1. **Load the extension.** Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose the `extension` folder.
2. **Add the MCP server.** It is a single file, `server/dist/open-browser-mcp.mjs`, and needs Node 20 or newer (no `npm install`).
   - **OpenCode:** in `opencode.json` (project) or `~/.config/opencode/opencode.json` (global):

     ```json
     {
       "$schema": "https://opencode.ai/config.json",
       "mcp": {
         "open-browser": {
           "type": "local",
           "command": ["node", "/path/to/open-browser/server/dist/open-browser-mcp.mjs"],
           "enabled": true
         }
       }
     }
     ```

   - **OpenWork:** open **Settings › Library**, expand **Advanced settings** and click **Add workspace MCP**. Use the App name `open-browser`, the Type **Local process (command)** and the Command `node /path/to/open-browser/server/dist/open-browser-mcp.mjs`. OpenWork splits the command at spaces, so use a path without spaces.
3. **Optional skill.** Copy `skills/open-browser` into your workspace's `.opencode/skills/` (or `~/.config/opencode/skills/`). It tells the agent how to use the tools well.
4. Start OpenCode or OpenWork. The extension icon shows **ON** once connected.

## Tools

| Tool | What it does |
| --- | --- |
| `tabs_context_mcp` | List this session's tabs; `createIfEmpty` makes its tab group |
| `tabs_create_mcp`, `tabs_close_mcp` | Open or close a tab in the session's group |
| `navigate` | Go to a URL, or `back` / `forward` |
| `computer` | Clicks (left, right, double, triple), hover, drag, type, key, scroll, scroll_to, screenshot, zoom, wait |
| `read_page` | Accessibility-tree view with stable refs (`ref_12`); `filter: "interactive"` for controls only |
| `find` | Find elements by what they are or say ("search box", "Sign in button") |
| `get_page_text` | Page text, preferring the main article |
| `form_input` | Set text fields, checkboxes, radios and selects by ref |
| `javascript_tool` | Run JavaScript in the page (top-level `await` works) |
| `read_console_messages`, `read_network_requests` | Console output and HTTP requests of a tab |
| `file_upload`, `upload_image` | Attach local files, or a recent screenshot, to a file input or drop target |
| `gif_creator` | Record actions and export an animated GIF to Downloads |
| `resize_window` | Resize the window |
| `browser_batch` | Run several tool calls in one round trip |
| `list_connected_browsers`, `select_browser` | Choose between several connected browsers or profiles |

## How it behaves

- **Sessions and tab groups.** Each OpenCode/OpenWork session works in its own tab group ("Open Browser · <workspace>") and can only use tabs in that group. Drag a tab into the group to share it.
- **Many workspaces at once.** The first server process becomes the hub; the others join it with a private token kept in `~/.open-browser/hub.json`. If the hub closes, another process takes over.
- **Asks before new sites.** The first time a session acts on a site, a small window asks: *Allow for this session*, *Always allow* or *Deny*. You can switch to *Act without asking*, review always-allowed sites and block sites in the extension popup.
- **Working indicator and Stop.** While the agent acts on a page, the page shows a blue outline and a **Stop** button. Stop (or cancelling Chrome's debugging bar) blocks that session's actions for 15 seconds and tells the agent to ask you before continuing.
- **Privacy.** Password field values are never included in `read_page` or `find` output.

## Security

- The hub listens on `127.0.0.1` only. Browser connections are accepted only from this extension's ID (`pnpmecenmjgaodgdkadlcjfagpacgkcj`, fixed by the `key` in `manifest.json`); web pages cannot connect. Other server processes need the hub's token.
- While a tab is controlled, Chrome shows its "started debugging this browser" bar.
- Only connect agents you trust: within the sites you allow, they act with your signed-in accounts.

## Settings

- **Port:** default `47821`. Set `OPEN_BROWSER_PORT` for the server (for OpenCode: `"environment": { "OPEN_BROWSER_PORT": "48000" }`) and the same port in the extension popup.
- **Session name:** the tab group uses the workspace folder name; set `OPEN_BROWSER_SESSION_LABEL` to change it.
- **Extension ID:** if you change or remove the `key` in the manifest, set `OPEN_BROWSER_EXTENSION_ID` to the new ID.
- **Screenshots saved with `save_to_disk`** go to `~/.open-browser/screenshots`.

## Limits

- Works on `http`, `https` and `file` pages. Chrome's own pages (`chrome://`, the Web Store) cannot be controlled.
- `read_page`, `find` and ref clicks reach same-origin frames; use screenshot coordinates for cross-origin frames.
- Mouse drags use mouse events; HTML drag-and-drop between page elements may not respond to them.

## Development

```sh
cd server
npm install
npm run build              # bundles src/ into dist/open-browser-mcp.mjs
node ../test/e2e.mjs       # end-to-end test with a real Chrome (google-chrome on PATH)
node ../test/e2e.mjs 1.5   # same at 150% screen scaling
```

## License

MIT. Third-party code is listed in `THIRD_PARTY_NOTICES.md`.
