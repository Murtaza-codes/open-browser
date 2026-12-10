// Open Browser page helpers. Injected into the extension's isolated world of a
// page; installs globalThis.__ob once per document. Refs stay stable for the
// life of the document.
(() => {
  if (globalThis.__ob && globalThis.__ob.version === 2) return;

  const INDICATOR_ID = "__open_browser_indicator__";
  const refToEl = new Map();
  const elToRef = new WeakMap();
  let counter = 0;

  function refFor(el) {
    let r = elToRef.get(el);
    if (!r) {
      r = "ref_" + ++counter;
      elToRef.set(el, r);
      refToEl.set(r, new WeakRef(el));
    }
    return r;
  }

  function elFor(ref) {
    const w = refToEl.get(ref);
    const el = w && w.deref();
    return el && el.isConnected ? el : null;
  }

  const stale = (ref) => ({ error: `Unknown or stale ref ${ref}. Call read_page or find again.` });
  const clean = (s, n = 100) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);
  const quote = (s) => s.replace(/"/g, "'");

  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "META", "LINK", "HEAD", "BASE"]);
  const INPUT_ROLES = {
    button: "button", submit: "button", reset: "button", image: "button", file: "button", color: "button",
    checkbox: "checkbox", radio: "radio", range: "slider", number: "spinbutton", search: "searchbox",
  };
  const INTERACTIVE = new Set([
    "link", "button", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "option",
    "slider", "spinbutton", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "treeitem",
  ]);
  // Roles named by their content; their text is not repeated as child lines.
  const LEAF = new Set([
    "link", "button", "heading", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "switch",
    "treeitem", "legend", "textbox", "searchbox", "spinbutton", "slider", "checkbox", "radio", "img",
  ]);
  const NAME_FROM_CONTENT = new Set([
    "link", "button", "heading", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "switch",
    "treeitem", "legend", "checkbox", "radio",
  ]);

  function roleOf(el) {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.trim().split(/\s+/)[0];
    const tag = el.tagName;
    switch (tag) {
      case "A": return el.hasAttribute("href") ? "link" : "generic";
      case "BUTTON": case "SUMMARY": return "button";
      case "INPUT": {
        const t = (el.type || "text").toLowerCase();
        return t === "hidden" ? "none" : INPUT_ROLES[t] || "textbox";
      }
      case "TEXTAREA": return "textbox";
      case "SELECT": return el.multiple || el.size > 1 ? "listbox" : "combobox";
      case "OPTION": return "option";
      case "IMG": return el.getAttribute("alt") === "" ? "presentation" : "img";
      case "H1": case "H2": case "H3": case "H4": case "H5": case "H6": return "heading";
      case "NAV": return "navigation";
      case "MAIN": return "main";
      case "HEADER": return "banner";
      case "FOOTER": return "contentinfo";
      case "ASIDE": return "complementary";
      case "FORM": return "form";
      case "SECTION": return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? "region" : "generic";
      case "ARTICLE": return "article";
      case "DIALOG": return "dialog";
      case "UL": case "OL": return "list";
      case "LI": return "listitem";
      case "TABLE": return "table";
      case "TR": return "row";
      case "TD": return "cell";
      case "TH": return "columnheader";
      case "P": return "paragraph";
      case "LABEL": return "label";
      case "IFRAME": return "iframe";
      case "VIDEO": return "video";
      case "AUDIO": return "audio";
      case "DETAILS": case "FIELDSET": return "group";
      case "LEGEND": return "legend";
    }
    if (tag.toLowerCase() === "svg") {
      return el.getAttribute("aria-label") || el.querySelector("title") ? "img" : "none";
    }
    if (el.isContentEditable && el.hasAttribute("contenteditable")) return "textbox";
    return "generic";
  }

  function isInteractive(el, role) {
    return INTERACTIVE.has(role) || el.hasAttribute("onclick") ||
      (el.hasAttribute("tabindex") && el.tabIndex >= 0 && role !== "generic" && role !== "dialog") ||
      (el.isContentEditable && el.hasAttribute("contenteditable"));
  }

  function isVisible(el) {
    if (typeof el.checkVisibility === "function" &&
        !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 1 && r.height >= 1;
  }

  function nameOf(el, role) {
    const doc = el.ownerDocument;
    const lb = el.getAttribute("aria-labelledby");
    if (lb) {
      const t = clean(lb.split(/\s+/).map((id) => (doc.getElementById(id) || {}).textContent || "").join(" "));
      if (t) return t;
    }
    const al = el.getAttribute("aria-label");
    if (al && al.trim()) return clean(al);
    if (el.labels && el.labels.length) {
      const t = clean(el.labels[0].innerText || el.labels[0].textContent);
      if (t) return t;
    }
    const tag = el.tagName;
    if (tag === "IMG" || (tag === "INPUT" && el.type === "image")) {
      const a = el.getAttribute("alt");
      if (a) return clean(a);
    }
    const field = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    if (!field && NAME_FROM_CONTENT.has(role)) {
      const t = clean(el.innerText || el.textContent);
      if (t) return t;
    }
    if (tag === "INPUT" && ["submit", "button", "reset"].includes(el.type) && el.value) return clean(el.value);
    const other = el.getAttribute("placeholder") || el.getAttribute("title") ||
      (tag.toLowerCase() === "svg" ? (el.querySelector("title") || {}).textContent : "");
    if (other) return clean(other);
    if (field && el.getAttribute("name")) return clean(el.getAttribute("name"));
    return "";
  }

  function attrs(el, role) {
    const out = [];
    const tag = el.tagName;
    if (role === "link") {
      const h = el.getAttribute("href");
      if (h) out.push(`href="${quote(clean(h, 120))}"`);
    }
    if (role === "heading") {
      const lv = el.getAttribute("aria-level") || (/^H(\d)$/.exec(tag) || [])[1];
      if (lv) out.push(`level=${lv}`);
    }
    if (tag === "INPUT" || tag === "TEXTAREA") {
      if (tag === "INPUT" && el.type && el.type !== "text") out.push(`type=${el.type}`);
      if (el.type === "password") { if (el.value) out.push("value=<hidden>"); }
      else if (el.value && el.type !== "checkbox" && el.type !== "radio") out.push(`value="${quote(clean(el.value, 60))}"`);
      const ph = el.getAttribute("placeholder");
      if (ph) out.push(`placeholder="${quote(clean(ph, 60))}"`);
    }
    if (tag === "SELECT" && el.selectedOptions && el.selectedOptions[0]) {
      out.push(`selected="${quote(clean(el.selectedOptions[0].textContent, 60))}"`);
    }
    if (el.checked || el.getAttribute("aria-checked") === "true") out.push("checked");
    if (el.disabled || el.getAttribute("aria-disabled") === "true") out.push("disabled");
    const ex = el.getAttribute("aria-expanded");
    if (ex) out.push(`expanded=${ex}`);
    if (el.getAttribute("aria-selected") === "true") out.push("selected");
    if (el.required) out.push("required");
    return out.length ? " " + out.join(" ") : "";
  }

  function frameOffset(el) {
    let x = 0, y = 0;
    let win = el.ownerDocument.defaultView;
    while (win && win !== window && win.frameElement) {
      const f = win.frameElement;
      const r = f.getBoundingClientRect();
      x += r.left + f.clientLeft;
      y += r.top + f.clientTop;
      win = win.parent;
    }
    return { x, y };
  }

  function childNodesOf(el) {
    const out = [];
    if (el.shadowRoot) out.push(...el.shadowRoot.childNodes);
    out.push(...el.childNodes);
    return out;
  }

  // ---------- read_page ----------

  function readPage(filter, maxDepth, refId, maxChars) {
    const root = refId ? elFor(refId) : document.body || document.documentElement;
    if (!root) return stale(refId);
    const interactiveOnly = filter === "interactive";
    const lines = [];
    let size = 0, total = 0, truncated = false;
    const push = (line) => {
      total += line.length + 1;
      if (truncated) return;
      if (size + line.length + 1 > maxChars) { truncated = true; return; }
      lines.push(line);
      size += line.length + 1;
    };
    const pad = (d) => (interactiveOnly ? "" : "  ".repeat(d));

    function visitChildren(el, depth) {
      if (el.tagName === "IFRAME") {
        let doc = null;
        try { doc = el.contentDocument; } catch {}
        if (doc && doc.body) visit(doc.body, depth);
        else push(`${pad(depth)}- (cross-origin frame) src="${quote(clean(el.src, 120))}"`);
        return;
      }
      for (const c of childNodesOf(el)) visit(c, depth);
    }

    function visit(node, depth) {
      if (depth > maxDepth) return;
      if (node.nodeType === 3) {
        if (interactiveOnly) return;
        const t = clean(node.textContent, 200);
        if (t) push(`${pad(depth)}- text "${quote(t)}"`);
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node;
      if (SKIP.has(el.tagName) || el.id === INDICATOR_ID) return;
      const role = roleOf(el);
      if (role === "none" || role === "presentation") { visitChildren(el, depth); return; }
      const inter = isInteractive(el, role);

      if (interactiveOnly) {
        if (inter && isVisible(el)) {
          const name = nameOf(el, role);
          push(`- ${role}${name ? ` "${quote(name)}"` : ""} [${refFor(el)}]${attrs(el, role)}`);
          if (LEAF.has(role) || el.tagName === "SELECT") return;
        }
        visitChildren(el, depth);
        return;
      }

      if (role === "generic" && !inter) { visitChildren(el, depth); return; }
      const name = nameOf(el, role);
      push(`${pad(depth)}- ${role}${name ? ` "${quote(name)}"` : ""} [${refFor(el)}]${attrs(el, role)}`);
      if (el.tagName === "SELECT") {
        [...el.options].slice(0, 50).forEach((o) =>
          push(`${pad(depth + 1)}- option "${quote(clean(o.textContent, 80))}"${o.value !== clean(o.textContent, 80) ? ` value="${quote(clean(o.value, 60))}"` : ""}${o.selected ? " selected" : ""}`));
        return;
      }
      if (LEAF.has(role)) return;
      visitChildren(el, depth + 1);
    }

    visit(root, 0);
    let text = lines.join("\n");
    if (truncated) {
      text += `\n[Truncated: the full output is about ${total} characters and the limit is ${maxChars}. Pass a larger max_chars, or use depth or ref_id to read part of the page.]`;
    }
    return { title: document.title, url: location.href, text: text || "(no elements)" };
  }

  // ---------- find ----------

  const STOP = new Set(["the", "a", "an", "of", "for", "to", "in", "on", "with", "and", "or", "that", "which", "is", "containing", "contains", "called", "named", "labeled", "labelled", "this", "page", "element"]);
  const SYN = [
    ["button", ["button"]], ["btn", ["button"]], ["link", ["link"]], ["search", ["searchbox", "textbox", "combobox"]],
    ["input", ["textbox", "searchbox", "combobox", "spinbutton"]], ["field", ["textbox", "searchbox", "combobox", "spinbutton"]],
    ["box", ["textbox", "searchbox", "checkbox", "combobox"]], ["textbox", ["textbox", "searchbox"]], ["textarea", ["textbox"]],
    ["checkbox", ["checkbox"]], ["radio", ["radio"]], ["dropdown", ["combobox", "listbox", "button"]],
    ["select", ["combobox", "listbox"]], ["menu", ["menu", "menuitem", "button"]], ["tab", ["tab"]],
    ["image", ["img"]], ["icon", ["img", "button"]], ["picture", ["img"]], ["photo", ["img"]], ["logo", ["img", "link"]],
    ["heading", ["heading"]], ["title", ["heading"]], ["header", ["banner", "heading"]], ["nav", ["navigation", "link"]],
    ["navigation", ["navigation"]], ["form", ["form"]], ["dialog", ["dialog"]], ["modal", ["dialog"]],
    ["slider", ["slider"]], ["toggle", ["switch", "checkbox", "button"]], ["switch", ["switch"]], ["option", ["option"]],
    ["list", ["list"]], ["table", ["table"]], ["row", ["row"]], ["cell", ["cell"]], ["paragraph", ["paragraph"]],
  ];
  const SYN_WORDS = new Set(SYN.map(([w]) => w));

  function find(query) {
    const q = String(query || "").toLowerCase();
    const tokens = q.split(/[^\p{L}\p{N}]+/u).filter((t) => t && !STOP.has(t));
    const roleHints = new Set();
    for (const [w, roles] of SYN) if (tokens.includes(w)) roles.forEach((r) => roleHints.add(r));
    const textTokens = tokens.filter((t) => !SYN_WORDS.has(t));
    if (!textTokens.length && !roleHints.size) return { error: "Describe what to find, for example 'search box' or 'Sign in button'." };

    const vw = innerWidth, vh = innerHeight;
    const results = [];
    const walk = (node) => {
      if (node.nodeType !== 1) return;
      const el = node;
      if (SKIP.has(el.tagName) || el.id === INDICATOR_ID) return;
      const role = roleOf(el);
      const inter = isInteractive(el, role);
      let own = "";
      if (role === "generic" && !inter) {
        for (const c of el.childNodes) if (c.nodeType === 3) own += c.textContent;
        own = clean(own, 150);
      }
      if ((role !== "generic" && role !== "none" && role !== "presentation") || inter || own) {
        if (isVisible(el)) {
          const name = nameOf(el, role) || own || (["paragraph", "listitem", "cell", "label"].includes(role) ? clean(el.innerText, 150) : "");
          const hay = [
            el.getAttribute("placeholder"), el.getAttribute("title"), el.getAttribute("aria-label"), el.id,
            el.getAttribute("name"), typeof el.className === "string" ? el.className : "", el.getAttribute("href"),
            el.getAttribute("alt"), el.type !== "password" ? el.value : "",
          ].filter(Boolean).join(" ").toLowerCase();
          const lname = name.toLowerCase();
          let score = 0, matched = 0;
          for (const t of textTokens) {
            if (lname.includes(t)) { matched++; score += new RegExp(`(^|[^\\p{L}\\p{N}])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\p{L}\\p{N}]|$)`, "u").test(lname) ? 4 : 3; }
            else if (hay.includes(t)) { matched++; score += 1.5; }
          }
          const roleHit = roleHints.has(role);
          if (roleHit) score += 3;
          const ok = textTokens.length ? matched >= Math.ceil(textTokens.length / 2) : roleHit;
          if (ok) {
            const r = el.getBoundingClientRect();
            if (r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw) score += 0.5;
            if (inter) score += 0.5;
            results.push({ el, role, name, score });
          }
        }
      }
      if (el.tagName === "IFRAME") {
        let doc = null;
        try { doc = el.contentDocument; } catch {}
        if (doc && doc.body) walk(doc.body);
        return;
      }
      for (const c of childNodesOf(el)) walk(c);
    };
    walk(document.body || document.documentElement);
    results.sort((a, b) => b.score - a.score);
    const top = results.slice(0, 20);
    const lines = top.map((m) => `- ${m.role}${m.name ? ` "${quote(clean(m.name, 100))}"` : ""} [${refFor(m.el)}]${attrs(m.el, m.role)}`);
    let text = lines.length ? lines.join("\n") : `No elements matched "${query}".`;
    if (results.length > 20) text += `\n[${results.length} matches; showing the best 20. Use a more specific query.]`;
    return { title: document.title, url: location.href, text };
  }

  // ---------- form_input ----------

  function formInput(ref, value) {
    const el = elFor(ref);
    if (!el) return stale(ref);
    const tag = el.tagName;
    const type = (el.type || "").toLowerCase();
    const role = roleOf(el);
    const view = el.ownerDocument.defaultView;
    const fire = (t) => el.dispatchEvent(new view.Event(t, { bubbles: true }));
    el.scrollIntoView({ block: "center", behavior: "instant" });

    if (type === "checkbox" || type === "radio" || role === "checkbox" || role === "radio" || role === "switch") {
      const want = typeof value === "boolean" ? value : !/^(false|0|no|off|)$/i.test(String(value).trim());
      const current = () => (tag === "INPUT" ? el.checked : el.getAttribute("aria-checked") === "true");
      if (want !== current()) el.click();
      return { text: `${ref} is now ${current() ? "checked" : "unchecked"}.` };
    }
    if (tag === "SELECT") {
      const v = clean(String(value), 500);
      const opts = [...el.options];
      const lower = v.toLowerCase();
      const opt = opts.find((o) => o.value === String(value)) || opts.find((o) => clean(o.textContent, 500) === v) ||
        opts.find((o) => clean(o.textContent, 500).toLowerCase() === lower) ||
        opts.find((o) => clean(o.textContent, 500).toLowerCase().includes(lower));
      if (!opt) return { error: `No option matches "${v}". Options: ${opts.slice(0, 30).map((o) => clean(o.textContent, 40)).join(" | ")}` };
      el.value = opt.value;
      opt.selected = true;
      fire("input");
      fire("change");
      return { text: `${ref} set to "${clean(opt.textContent)}".` };
    }
    if (tag === "INPUT" || tag === "TEXTAREA") {
      if (type === "file") return { error: "This is a file input. Use file_upload or upload_image instead." };
      const proto = tag === "INPUT" ? view.HTMLInputElement.prototype : view.HTMLTextAreaElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
      el.focus();
      setter.call(el, String(value));
      fire("input");
      fire("change");
      return { text: `${ref} set to ${type === "password" ? "<hidden>" : JSON.stringify(String(value).slice(0, 80))}.` };
    }
    if (el.isContentEditable) {
      el.focus();
      el.textContent = String(value);
      el.dispatchEvent(new view.InputEvent("input", { bubbles: true }));
      return { text: `${ref} set.` };
    }
    return { error: `${ref} (${tag.toLowerCase()}) is not a form field.` };
  }

  // ---------- text, locate, scroll ----------

  function pageText(maxChars) {
    const body = document.body;
    const bodyLen = body ? (body.innerText || "").length : 0;
    let best = null, bestLen = 0;
    for (const c of document.querySelectorAll("article, main, [role=main]")) {
      const l = (c.innerText || "").length;
      if (l > bestLen) { best = c; bestLen = l; }
    }
    const src = best && bestLen > bodyLen * 0.3 ? best : body;
    const text = ((src && src.innerText) || "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    return { title: document.title, url: location.href, text: text.slice(0, maxChars), truncated: text.length > maxChars };
  }

  // A point inside el that is not covered by another element, if there is one.
  function hitPoint(el) {
    const root = el.getRootNode();
    const finder = root && typeof root.elementFromPoint === "function" ? root : el.ownerDocument;
    const r = el.getBoundingClientRect();
    for (const ay of [0.5, 0.3, 0.7]) {
      for (const ax of [0.5, 0.2, 0.8, 0.35, 0.65, 0.08, 0.92]) {
        const x = r.left + r.width * ax, y = r.top + r.height * ay;
        const hit = finder.elementFromPoint(x, y);
        if (hit && (hit === el || el.contains(hit) || hit.control === el || (hit.tagName === "LABEL" && hit.contains(el)))) return { x, y };
      }
    }
    return null;
  }

  function describeTop(el) {
    const r = el.getBoundingClientRect();
    const hit = el.ownerDocument.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!hit) return "another element";
    return hit.tagName.toLowerCase() + (hit.id ? "#" + hit.id : "") + (typeof hit.className === "string" && hit.className ? "." + hit.className.trim().split(/\s+/)[0] : "");
  }

  function locate(ref) {
    const el = elFor(ref);
    if (!el) return stale(ref);
    let r = el.getBoundingClientRect();
    const off = frameOffset(el);
    const vw = innerWidth, vh = innerHeight;
    const cx = off.x + r.left + r.width / 2, cy = off.y + r.top + r.height / 2;
    if (cx < 0 || cy < 0 || cx > vw || cy > vh) {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      r = el.getBoundingClientRect();
    }
    if (r.width < 1 || r.height < 1) return { error: `${ref} is not visible on the page.` };
    const o = frameOffset(el);
    const p = hitPoint(el);
    if (p) return { x: o.x + p.x, y: o.y + p.y };
    return { x: o.x + r.left + r.width / 2, y: o.y + r.top + r.height / 2, covered: describeTop(el) };
  }

  function scrollTo(ref) {
    const el = elFor(ref);
    if (!el) return stale(ref);
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    return { ok: true };
  }

  function scrollInfo() {
    const max = Math.max(0, document.documentElement.scrollHeight - innerHeight);
    return { y: Math.round(scrollY), max };
  }

  // ---------- uploads ----------

  function markUpload(ref, token) {
    const el = elFor(ref);
    if (!el) return stale(ref);
    if (!(el.tagName === "INPUT" && el.type === "file")) return { error: `${ref} is not a file input.` };
    if (el.ownerDocument !== document) return { error: "File inputs inside frames are not supported." };
    el.setAttribute("data-open-browser-upload", token);
    return { ok: true };
  }

  function dropFile(b64, mime, filename, ref, x, y) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const file = new File([bytes], filename, { type: mime });
    const dt = new DataTransfer();
    dt.items.add(file);
    let target;
    if (ref) {
      target = elFor(ref);
      if (!target) return stale(ref);
      if (target.tagName === "INPUT" && target.type === "file") {
        target.files = dt.files;
        target.dispatchEvent(new Event("input", { bubbles: true }));
        target.dispatchEvent(new Event("change", { bubbles: true }));
        return { text: `Attached ${filename} to file input ${ref}.` };
      }
      const r = target.getBoundingClientRect();
      x = r.left + r.width / 2;
      y = r.top + r.height / 2;
    } else {
      target = document.elementFromPoint(x, y);
    }
    if (!target) return { error: "Nothing at that point to drop onto." };
    for (const type of ["dragenter", "dragover", "drop"]) {
      target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: dt }));
    }
    return { text: `Dropped ${filename} onto ${target.tagName.toLowerCase()}.` };
  }

  // ---------- working indicator ----------

  let indicatorRoot = null;
  function indicator(show, label) {
    let host = document.getElementById(INDICATOR_ID);
    if (!show) { if (host) host.remove(); indicatorRoot = null; return { ok: true }; }
    if (!host || !indicatorRoot) {
      if (host) host.remove();
      host = document.createElement("div");
      host.id = INDICATOR_ID;
      host.style.cssText = "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
      indicatorRoot = host.attachShadow({ mode: "closed" });
      indicatorRoot.innerHTML = `<style>
        .glow{position:fixed;inset:0;pointer-events:none;box-shadow:inset 0 0 0 3px rgba(56,189,248,.95),inset 0 0 28px rgba(56,189,248,.45);animation:p 1.8s ease-in-out infinite}
        @keyframes p{50%{box-shadow:inset 0 0 0 3px rgba(56,189,248,.6),inset 0 0 14px rgba(56,189,248,.25)}}
        .pill{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);display:flex;align-items:center;gap:10px;
          padding:7px 8px 7px 14px;border-radius:999px;background:#111827;color:#f9fafb;font:500 13px system-ui,sans-serif;
          box-shadow:0 6px 20px rgba(0,0,0,.3);pointer-events:auto}
        .dot{width:8px;height:8px;border-radius:50%;background:#38bdf8}
        button{all:unset;cursor:pointer;padding:4px 12px;border-radius:999px;background:#ef4444;color:#fff;font:600 12px system-ui,sans-serif}
        button:hover{background:#dc2626}
      </style><div class="glow"></div><div class="pill"><span class="dot"></span><span class="t"></span><button type="button">Stop</button></div>`;
      indicatorRoot.querySelector("button").addEventListener("click", (e) => {
        e.stopPropagation();
        chrome.runtime.sendMessage({ type: "stop_from_page" });
      });
      (document.body || document.documentElement).appendChild(host);
    }
    indicatorRoot.querySelector(".t").textContent = label || "Open Browser is working";
    host.style.display = "";
    return { ok: true };
  }

  function indicatorHidden(hidden) {
    const host = document.getElementById(INDICATOR_ID);
    if (host) host.style.display = hidden ? "none" : "";
    return { ok: true };
  }

  globalThis.__ob = {
    version: 2, readPage, find, formInput, pageText, locate, scrollTo, scrollInfo,
    markUpload, dropFile, indicator, indicatorHidden,
  };
})();
