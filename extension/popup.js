const $ = (id) => document.getElementById(id);

function list(el, items, empty, onRemove) {
  el.replaceChildren();
  if (!items.length) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = empty;
    el.append(li);
    return;
  }
  for (const item of items) {
    const li = document.createElement("li");
    const span = document.createElement("span");
    span.textContent = item;
    li.append(span);
    if (onRemove) {
      const b = document.createElement("button");
      b.textContent = "×";
      b.title = "Remove";
      b.addEventListener("click", () => onRemove(item));
      li.append(b);
    }
    el.append(li);
  }
}

async function removeFrom(key, item) {
  const cur = (await chrome.storage.local.get(key))[key] || [];
  await chrome.storage.local.set({ [key]: cur.filter((x) => x !== item) });
  refresh();
}

let filled = false;
async function refresh() {
  const s = await chrome.runtime.sendMessage({ type: "status" });
  $("version").textContent = `v${s.version}`;
  $("status").classList.toggle("on", s.connected);
  $("label").textContent = s.connected ? "Connected" : "Not connected";
  $("hint").textContent = s.connected
    ? `Local hub on 127.0.0.1:${s.port}`
    : "Start OpenCode or OpenWork with the open-browser MCP server. The extension keeps retrying.";
  list($("sessions"), (s.sessions || []).map((x) => x.label), "No agent sessions connected.");
  list($("allowed"), s.allowedSites, "None yet.", (h) => removeFrom("allowedSites", h));
  list($("blocked"), s.blockedSites, "None.", (h) => removeFrom("blockedSites", h));
  for (const r of document.querySelectorAll("input[name=mode]")) r.checked = r.value === s.permissionMode;
  if (!filled) {
    $("name").value = s.browserName || "";
    $("name").placeholder = s.name;
    $("port").value = s.port;
    filled = true;
  }
}

for (const r of document.querySelectorAll("input[name=mode]")) {
  r.addEventListener("change", () => chrome.storage.local.set({ permissionMode: r.value }));
}

$("blockAdd").addEventListener("click", async () => {
  const v = $("blockInput").value.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!v) return;
  const cur = (await chrome.storage.local.get("blockedSites")).blockedSites || [];
  if (!cur.includes(v)) await chrome.storage.local.set({ blockedSites: [...cur, v] });
  $("blockInput").value = "";
  refresh();
});

$("nameSave").addEventListener("click", () => chrome.storage.local.set({ browserName: $("name").value.trim() }));
$("portSave").addEventListener("click", async () => {
  const port = Number($("port").value);
  if (port >= 1024 && port <= 65535) await chrome.storage.local.set({ port });
  setTimeout(refresh, 800);
});

refresh();
setInterval(refresh, 1500);
