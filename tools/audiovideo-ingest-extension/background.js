importScripts("lib.js");

const RAILWAY_BASE = "https://audioltdscrap-production-540ccae2.up.railway.app";
const EXTRA_BOOM_URLS = [
  "https://www.audiovideo.lt/automobiliu-garso-aparatura/garso-izoliacija/boom-10-akustinis-porolonas-zemu-dazniu-dezes-vidui",
  "https://www.audiovideo.lt/boom-20l-lipnus-akustinis-porolonas-zemu-dazniu-dezes-vidui"
];

let runtimeState = {
  running: false,
  paused: false,
  pausedForChallenge: false,
  currentUrl: "",
  processed: 0,
  total: 0,
  tabId: null,
  lastMessage: "Idle"
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomHumanDelay() {
  return sleep(2000 + Math.floor(Math.random() * 2000));
}

async function getStorage(keys) {
  return new Promise((resolve) => chrome.storage.local.get(keys, resolve));
}

async function setStorage(obj) {
  return new Promise((resolve) => chrome.storage.local.set(obj, resolve));
}

async function updateStatus(patch) {
  Object.assign(runtimeState, patch);
  await setStorage({ runtimeState });
}

async function ensureDedicatedTab() {
  if (runtimeState.tabId) {
    try {
      const tab = await chrome.tabs.get(runtimeState.tabId);
      if (tab) return tab.id;
    } catch {
      runtimeState.tabId = null;
    }
  }
  const created = await chrome.tabs.create({ url: "https://www.audiovideo.lt/", active: true });
  runtimeState.tabId = created.id;
  await sleep(2500);
  return created.id;
}

async function navigateAndCapture(tabId, url, timeoutMs = 15000) {
  await chrome.tabs.update(tabId, { url });
  const deadline = Date.now() + timeoutMs;
  let lastHtml = "";

  // Wait for tab load + DOM markers
  while (Date.now() < deadline) {
    await sleep(700);
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => document.documentElement ? document.documentElement.outerHTML : ""
      });
      lastHtml = (results && results[0] && results[0].result) || "";
      if (
        AudiovideoLib.isChallengeHtml(lastHtml) ||
        AudiovideoLib.is404Html(lastHtml) ||
        AudiovideoLib.hasProductMarkers(lastHtml)
      ) {
        return lastHtml;
      }
    } catch {
      // Tab may still be navigating
    }
  }
  return lastHtml;
}

async function fetchImageBytesInTab(tabId, remoteUrl) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    args: [remoteUrl],
    func: async (imgUrl) => {
      try {
        const resp = await fetch(imgUrl, { credentials: "include" });
        if (!resp.ok) return { ok: false, status: resp.status };
        const ctype = resp.headers.get("content-type") || "image/jpeg";
        const buf = await resp.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = "";
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return { ok: true, status: resp.status, ctype, b64: btoa(binary) };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    }
  });
  return results && results[0] ? results[0].result : { ok: false, error: "executeScript failed" };
}

function base64ToUint8Array(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

async function verifyRailwayMedia(relPath) {
  try {
    const resp = await fetch(`${RAILWAY_BASE}/media/catalog/product/${relPath}`);
    if (!resp.ok) return false;
    const ctype = (resp.headers.get("content-type") || "").toLowerCase();
    if (!ctype.startsWith("image/") || ctype.includes("svg")) return false;
    const buf = new Uint8Array(await resp.arrayBuffer());
    return AudiovideoLib.isValidImageBytes(buf, ctype);
  } catch {
    return false;
  }
}

async function recordProgress(url, status, detail) {
  const { progressMap = {} } = await getStorage(["progressMap"]);
  progressMap[url] = {
    status,
    detail: detail || "",
    updatedAt: new Date().toISOString()
  };
  await setStorage({ progressMap });
}

async function runQueueLoop(queue, apiKey) {
  const tabId = await ensureDedicatedTab();

  for (let i = 0; i < queue.length; i++) {
    if (!runtimeState.running || runtimeState.paused) {
      await updateStatus({ lastMessage: "Paused by operator." });
      return;
    }

    const url = queue[i];
    await updateStatus({
      currentUrl: url,
      processed: i,
      lastMessage: `Loading (${i + 1}/${queue.length}): ${url}`
    });

    let effectiveUrl = url;
    let html = await navigateAndCapture(tabId, url);

    if (AudiovideoLib.isChallengeHtml(html)) {
      await recordProgress(url, "challenge-paused", "Cloudflare verification required");
      await updateStatus({
        running: false,
        paused: true,
        pausedForChallenge: true,
        lastMessage: "Cloudflare verification shown in tab. Complete it, then click Resume."
      });
      return;
    }

    if (AudiovideoLib.is404Html(html)) {
      const rootUrl = AudiovideoLib.getRootSlugUrl(url);
      if (rootUrl && rootUrl !== url) {
        await updateStatus({ lastMessage: `404 on category URL, trying root slug: ${rootUrl}` });
        await randomHumanDelay();
        html = await navigateAndCapture(tabId, rootUrl);
        effectiveUrl = rootUrl;

        if (AudiovideoLib.isChallengeHtml(html)) {
          await recordProgress(url, "challenge-paused", "Cloudflare verification on root fallback");
          await updateStatus({
            running: false,
            paused: true,
            pausedForChallenge: true,
            lastMessage: "Cloudflare verification shown in tab. Complete it, then click Resume."
          });
          return;
        }
      }

      if (AudiovideoLib.is404Html(html) || !AudiovideoLib.hasProductMarkers(html)) {
        await recordProgress(url, "404", "Not found (category + root slug)");
        await randomHumanDelay();
        continue;
      }
    }

    if (!AudiovideoLib.hasProductMarkers(html)) {
      await recordProgress(url, "snapshot-failed", "Product markers missing after load");
      await randomHumanDelay();
      continue;
    }

    // POST captured HTML to Railway
    let snapshotData;
    try {
      const snapResp = await fetch(`${RAILWAY_BASE}/api/v1/scraping/snapshot-and-scrape`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-Key": apiKey
        },
        body: JSON.stringify({
          url: effectiveUrl,
          html_content: html,
          force_refresh: true
        })
      });
      if (!snapResp.ok) {
        const errTxt = await snapResp.text();
        await recordProgress(url, "snapshot-failed", `HTTP ${snapResp.status}: ${errTxt.slice(0, 120)}`);
        await randomHumanDelay();
        continue;
      }
      snapshotData = await snapResp.json();
    } catch (e) {
      await recordProgress(url, "snapshot-failed", String(e));
      await randomHumanDelay();
      continue;
    }

    const product = (snapshotData && snapshotData.data && snapshotData.data.product) || {};
    const images = product.images || [];
    let uploadedImages = 0;
    let attemptedImages = 0;

    for (const imgUrl of images) {
      if (!imgUrl.includes("media/catalog/product/")) continue;
      attemptedImages++;
      const relPath = imgUrl.split("media/catalog/product/")[1].replace(/^\/+/, "");
      const remoteImgUrl = `https://www.audiovideo.lt/media/catalog/product/${relPath}`;

      const fetched = await fetchImageBytesInTab(tabId, remoteImgUrl);
      if (!fetched || !fetched.ok || !fetched.b64) {
        continue;
      }
      const bytes = base64ToUint8Array(fetched.b64);
      if (!AudiovideoLib.isValidImageBytes(bytes, fetched.ctype)) {
        continue;
      }

      const form = new FormData();
      const filename = relPath.split("/").pop() || "image.jpg";
      form.append("target_path", relPath);
      form.append("file", new Blob([bytes], { type: fetched.ctype || "image/jpeg" }), filename);

      try {
        const upResp = await fetch(`${RAILWAY_BASE}/api/v1/media/upload`, {
          method: "POST",
          headers: { "X-API-Key": apiKey },
          body: form
        });
        if (upResp.ok && (await verifyRailwayMedia(relPath))) {
          uploadedImages++;
        }
      } catch {
        // counted below via uploadedImages < attemptedImages
      }
    }

    if (attemptedImages > 0 && uploadedImages === 0) {
      await recordProgress(url, "image-failed", `Snapshot saved (ID ${product.id}) but 0/${attemptedImages} images verified`);
    } else {
      await recordProgress(
        url,
        "success",
        `ID ${product.id} | specs=${product.specifications_count || 0} | imgs=${uploadedImages}/${attemptedImages}`
      );
    }

    await updateStatus({
      processed: i + 1,
      lastMessage: `Done (${i + 1}/${queue.length}): ${product.title || effectiveUrl}`
    });

    await randomHumanDelay();
  }

  await updateStatus({
    running: false,
    paused: false,
    pausedForChallenge: false,
    currentUrl: "",
    processed: queue.length,
    lastMessage: `Completed batch (${queue.length} URLs processed).`
  });
}

async function startOrResume({ apiKey, limit, includeExtras, isResume }) {
  if (!apiKey) {
    await updateStatus({ lastMessage: "Enter your Railway API key first." });
    return;
  }
  await setStorage({ apiKey, limit, includeExtras });

  const { progressMap = {} } = await getStorage(["progressMap"]);
  const resp = await fetch(`${RAILWAY_BASE}/api/v1/products?limit=200`);
  if (!resp.ok) {
    await updateStatus({ lastMessage: `Failed to fetch products from Railway: HTTP ${resp.status}` });
    return;
  }
  const payload = await resp.json();
  const apiProducts = payload.data || [];
  const extraUrls = includeExtras ? EXTRA_BOOM_URLS : [];
  const queue = AudiovideoLib.buildQueue(apiProducts, extraUrls, progressMap, limit, !isResume);

  if (queue.length === 0) {
    await updateStatus({
      running: false,
      paused: false,
      total: 0,
      processed: 0,
      lastMessage: "No pending URLs to process."
    });
    return;
  }

  await updateStatus({
    running: true,
    paused: false,
    pausedForChallenge: false,
    total: queue.length,
    processed: 0,
    lastMessage: `Starting ${queue.length} product(s)...`
  });

  runQueueLoop(queue, apiKey);
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "START") {
    startOrResume({ ...msg, isResume: false });
    sendResponse({ ok: true });
  } else if (msg.type === "RESUME") {
    startOrResume({ ...msg, isResume: true });
    sendResponse({ ok: true });
  } else if (msg.type === "PAUSE") {
    updateStatus({ running: false, paused: true, lastMessage: "Pausing..." });
    sendResponse({ ok: true });
  } else if (msg.type === "RESET_PROGRESS") {
    setStorage({ progressMap: {} }).then(() => {
      updateStatus({
        running: false,
        paused: false,
        pausedForChallenge: false,
        processed: 0,
        total: 0,
        lastMessage: "Progress cleared."
      });
      sendResponse({ ok: true });
    });
    return true;
  }
});
