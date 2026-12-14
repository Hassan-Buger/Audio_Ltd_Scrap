function getConfig() {
  return {
    apiKey: document.getElementById("apiKey").value.trim(),
    limit: parseInt(document.getElementById("limit").value || "0", 10),
    includeExtras: document.getElementById("includeExtras").checked
  };
}

function render() {
  chrome.storage.local.get(["apiKey", "limit", "includeExtras", "runtimeState", "progressMap"], (res) => {
    if (res.apiKey && !document.getElementById("apiKey").value) {
      document.getElementById("apiKey").value = res.apiKey;
    }
    if (typeof res.limit === "number") {
      document.getElementById("limit").value = String(res.limit);
    }
    if (typeof res.includeExtras === "boolean") {
      document.getElementById("includeExtras").checked = res.includeExtras;
    }

    const st = res.runtimeState || { lastMessage: "Idle", processed: 0, total: 0 };
    document.getElementById("statusBox").textContent =
      `Status: ${st.lastMessage || "Idle"}\nProgress: ${st.processed || 0} / ${st.total || 0}`;

    const prog = res.progressMap || {};
    const counts = { success: 0, "404": 0, "challenge-paused": 0, "snapshot-failed": 0, "image-failed": 0 };
    for (const entry of Object.values(prog)) {
      if (counts[entry.status] !== undefined) counts[entry.status]++;
    }
    document.getElementById("countsBox").textContent =
      `success: ${counts.success} | 404: ${counts["404"]} | challenge-paused: ${counts["challenge-paused"]} | snapshot-failed: ${counts["snapshot-failed"]} | image-failed: ${counts["image-failed"]}`;
  });
}

document.getElementById("startBtn").addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "START", ...getConfig() }, render);
});
document.getElementById("pauseBtn").addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "PAUSE" }, render);
});
document.getElementById("resumeBtn").addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "RESUME", ...getConfig() }, render);
});
document.getElementById("resetBtn").addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "RESET_PROGRESS" }, render);
});

render();
setInterval(render, 1200);
