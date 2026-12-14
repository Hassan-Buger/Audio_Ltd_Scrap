let configHydrated = false;

function parseLimit(raw) {
  const n = parseInt(String(raw ?? "").trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function getConfig() {
  return {
    apiKey: document.getElementById("apiKey").value.trim(),
    limit: parseLimit(document.getElementById("limit").value),
    targetIds: document.getElementById("targetIds").value.trim(),
    includeExtras: document.getElementById("includeExtras").checked,
    imagesOnly: document.getElementById("imagesOnly").checked
  };
}

function render() {
  chrome.storage.local.get(["apiKey", "limit", "targetIds", "includeExtras", "imagesOnly", "runtimeState", "progressMap"], (res) => {
    if (!configHydrated) {
      if (res.apiKey && !document.getElementById("apiKey").value) {
        document.getElementById("apiKey").value = res.apiKey;
      }
      if (typeof res.limit === "number") {
        document.getElementById("limit").value = String(res.limit);
      }
      if (typeof res.targetIds === "string") {
        document.getElementById("targetIds").value = res.targetIds;
      }
      if (typeof res.includeExtras === "boolean") {
        document.getElementById("includeExtras").checked = res.includeExtras;
      }
      if (typeof res.imagesOnly === "boolean") {
        document.getElementById("imagesOnly").checked = res.imagesOnly;
      }
      configHydrated = true;
    }

    const st = res.runtimeState || { lastMessage: "Idle", processed: 0, total: 0 };
    document.getElementById("statusBox").textContent =
      `Status: ${st.lastMessage || "Idle"}\nProgress: ${st.processed || 0} / ${st.total || 0}`;

    const prog = res.progressMap || {};
    const counts = { success: 0, "404": 0, "title-mismatch": 0, "challenge-paused": 0, "snapshot-failed": 0, "image-failed": 0 };
    for (const entry of Object.values(prog)) {
      if (counts[entry.status] !== undefined) counts[entry.status]++;
    }
    document.getElementById("countsBox").textContent =
      `success: ${counts.success} | 404: ${counts["404"]} | mismatch: ${counts["title-mismatch"]} | challenge: ${counts["challenge-paused"]} | snap-fail: ${counts["snapshot-failed"]} | img-fail: ${counts["image-failed"]}`;
  });
}

document.getElementById("exportBtn").addEventListener("click", () => {
  chrome.storage.local.get(["initialStats", "finalStats", "runtimeState", "progressMap"], (res) => {
    const blob = new Blob([JSON.stringify(res, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "audiovideo-ingest-progress.json";
    a.click();
    URL.revokeObjectURL(url);
  });
});

document.getElementById("limit").addEventListener("input", (e) => {
  const raw = String(e.target.value ?? "").trim();
  if (raw === "") return;
  chrome.storage.local.set({ limit: parseLimit(raw) });
});

document.getElementById("targetIds").addEventListener("input", (e) => {
  chrome.storage.local.set({ targetIds: String(e.target.value ?? "").trim() });
});

document.getElementById("includeExtras").addEventListener("change", (e) => {
  chrome.storage.local.set({ includeExtras: Boolean(e.target.checked) });
});

document.getElementById("imagesOnly").addEventListener("change", (e) => {
  chrome.storage.local.set({ imagesOnly: Boolean(e.target.checked) });
});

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
  configHydrated = false;
  chrome.runtime.sendMessage({ type: "RESET_PROGRESS" }, render);
});

render();
setInterval(render, 1200);
