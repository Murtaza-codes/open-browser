const id = new URLSearchParams(location.search).get("id");

chrome.runtime.sendMessage({ type: "approval_info", id }).then((info) => {
  if (!info) { window.close(); return; }
  document.getElementById("host").textContent = info.host;
  document.getElementById("session").textContent = `The OpenCode session "${info.session}"`;
});

for (const answer of ["once", "always", "deny"]) {
  document.getElementById(answer).addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "approval_answer", id, answer });
  });
}
