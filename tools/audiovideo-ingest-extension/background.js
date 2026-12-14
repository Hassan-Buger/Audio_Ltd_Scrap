importScripts("lib.js");

const RAILWAY_BASE = "https://audioltdscrap-production-540ccae2.up.railway.app";
const EXTRA_BOOM_ITEMS = [
  {
    id: 2,
    url: "https://www.audiovideo.lt/automobiliu-garso-aparatura/garso-izoliacija/boom-10-akustinis-porolonas-zemu-dazniu-dezes-vidui"
  },
  {
    id: 5,
    url: "https://www.audiovideo.lt/automobiliu-garso-aparatura/garso-izoliacija/boom-20l-lipnus-akustinis-porolonas-zemu-dazniu-dezes-vidui"
  }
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
  const navRes = await AudiovideoLib.retryTabOp(
    () => chrome.tabs.update(tabId, { url }),
    3,
    1500
  );
  if (!navRes.ok) {
    return { transientError: navRes.error, retries: navRes.retries, html: "" };
  }

  const deadline = Date.now() + timeoutMs;
  let lastHtml = "";

  while (Date.now() < deadline) {
    await sleep(700);
    const execRes = await AudiovideoLib.retryTabOp(
      () =>
        chrome.scripting.executeScript({
          target: { tabId },
          func: () => (document.documentElement ? document.documentElement.outerHTML : "")
        }),
      2,
      800
    );
    if (!execRes.ok) {
      if (execRes.isTransient) continue;
      return { transientError: execRes.error, retries: execRes.retries, html: lastHtml };
    }
    const results = execRes.value;
    lastHtml = (results && results[0] && results[0].result) || "";
    if (
      AudiovideoLib.isChallengeHtml(lastHtml) ||
      AudiovideoLib.is404Html(lastHtml) ||
      AudiovideoLib.hasProductMarkers(lastHtml)
    ) {
      return { transientError: null, retries: navRes.retries, html: lastHtml };
    }
  }
  return { transientError: null, retries: navRes.retries, html: lastHtml };
}

async function fetchImageBytesInTab(tabId, remoteUrl) {
  const execRes = await AudiovideoLib.retryTabOp(
    () =>
      chrome.scripting.executeScript({
        target: { tabId },
        args: [remoteUrl],
        func: async (imgUrl) => {
          const toB64 = (bytes) => {
            let binary = "";
            const chunk = 0x8000;
            for (let i = 0; i < bytes.length; i += chunk) {
              binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
            }
            return btoa(binary);
          };

          // 1. Direct same-origin page fetch with credentials & explicit page referer
          try {
            const resp = await fetch(imgUrl, {
              credentials: "include",
              referrer: window.location.href,
              referrerPolicy: "strict-origin-when-cross-origin"
            });
            if (resp.ok) {
              const ctype = resp.headers.get("content-type") || "image/jpeg";
              const buf = await resp.arrayBuffer();
              const bytes = new Uint8Array(buf);
              return { ok: true, method: "fetch", status: resp.status, ctype, b64: toB64(bytes) };
            }
          } catch {
            // Fall through to <img> element load
          }

          // 2. Fallback: load via same-origin Image() (sends Sec-Fetch-Dest: image) + canvas export
          try {
            const loaded = await new Promise((resolve, reject) => {
              const img = new Image();
              img.crossOrigin = "use-credentials";
              img.referrerPolicy = "strict-origin-when-cross-origin";
              img.onload = () => resolve(img);
              img.onerror = () => reject(new Error("Image load failed (403 or missing)"));
              img.src = imgUrl;
            });
            const canvas = document.createElement("canvas");
            canvas.width = loaded.naturalWidth || loaded.width;
            canvas.height = loaded.naturalHeight || loaded.height;
            const ctx = canvas.getContext("2d");
            ctx.drawImage(loaded, 0, 0);
            const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.95));
            if (!blob) return { ok: false, status: 403, error: "canvas toBlob returned null" };
            const bytes = new Uint8Array(await blob.arrayBuffer());
            return { ok: true, method: "img-canvas", status: 200, ctype: "image/jpeg", b64: toB64(bytes) };
          } catch (e) {
            return { ok: false, status: 403, error: String(e) };
          }
        }
      }),
    2,
    800
  );
  if (!execRes.ok) return { ok: false, error: execRes.error };
  const results = execRes.value;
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

async function recordProgress(url, status, detail, extra = {}) {
  const { progressMap = {} } = await getStorage(["progressMap"]);
  progressMap[url] = {
    status,
    detail: detail || "",
    ...extra,
    updatedAt: new Date().toISOString()
  };
  await setStorage({ progressMap });
}

async function runQueueLoop(queue, apiKey, limit) {
  const tabId = await ensureDedicatedTab();
  const targetLimit = typeof limit === "number" && limit > 0 ? limit : queue.length;
  let completedAttempts = 0;

  for (let i = 0; i < queue.length && completedAttempts < targetLimit; i++) {
    if (!runtimeState.running || runtimeState.paused) {
      await updateStatus({ lastMessage: "Paused by operator." });
      return;
    }

    const qItem = queue[i];
    const url = qItem.url;
    await updateStatus({
      currentUrl: url,
      processed: completedAttempts,
      total: Math.min(targetLimit, queue.length),
      lastMessage: `Loading (${completedAttempts + 1}/${Math.min(targetLimit, queue.length)}): ${url}`
    });

    let effectiveUrl = url;
    const cap = await navigateAndCapture(tabId, url);
    if (cap.transientError) {
      // Transient tab-edit error after retries: log and do NOT consume limit
      await recordProgress(url, "transient-error", cap.transientError, { retries: cap.retries });
      await sleep(1500);
      continue;
    }

    let html = cap.html;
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
        const fbCap = await navigateAndCapture(tabId, rootUrl);
        if (fbCap.transientError) {
          await recordProgress(url, "transient-error", fbCap.transientError, { retries: fbCap.retries });
          continue;
        }
        html = fbCap.html;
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
        completedAttempts++;
        await recordProgress(url, "404", "Not found (category + root slug)");
        await randomHumanDelay();
        continue;
      }
    }

    if (!AudiovideoLib.hasProductMarkers(html)) {
      completedAttempts++;
      await recordProgress(url, "snapshot-failed", "Product markers missing after load");
      await randomHumanDelay();
      continue;
    }

    // POST captured HTML to Railway with explicit product_id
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
          force_refresh: true,
          product_id: qItem.id || undefined
        })
      });
      if (!snapResp.ok) {
        completedAttempts++;
        const errTxt = await snapResp.text();
        await recordProgress(url, "snapshot-failed", `HTTP ${snapResp.status}: ${errTxt.slice(0, 120)}`);
        await randomHumanDelay();
        continue;
      }
      snapshotData = await snapResp.json();
    } catch (e) {
      completedAttempts++;
      await recordProgress(url, "snapshot-failed", String(e));
      await randomHumanDelay();
      continue;
    }

    const product = (snapshotData && snapshotData.data && snapshotData.data.product) || {};
    const images = product.images || [];
    let uploadedImages = 0;
    let attemptedImages = 0;
    const imageErrors = [];

    for (const imgUrl of images) {
      if (!imgUrl.includes("media/catalog/product/")) continue;
      attemptedImages++;
      const relPath = imgUrl.split("media/catalog/product/")[1].replace(/^\/+/, "");
      const remoteImgUrl = `https://www.audiovideo.lt/media/catalog/product/${relPath}`;

      const fetched = await fetchImageBytesInTab(tabId, remoteImgUrl);
      if (!fetched || !fetched.ok || !fetched.b64) {
        imageErrors.push(`${relPath}: ${fetched && fetched.error ? fetched.error : `HTTP ${fetched && fetched.status}`}`);
        continue;
      }
      const bytes = base64ToUint8Array(fetched.b64);
      if (!AudiovideoLib.isValidImageBytes(bytes, fetched.ctype)) {
        imageErrors.push(`${relPath}: invalid image bytes`);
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
        } else {
          imageErrors.push(`${relPath}: upload/verify failed (${upResp.status})`);
        }
      } catch (e) {
        imageErrors.push(`${relPath}: ${String(e)}`);
      }
    }

    completedAttempts++;
    if (attemptedImages > 0 && uploadedImages === 0) {
      await recordProgress(
        url,
        "image-failed",
        `Snapshot saved (ID ${product.id}) but 0/${attemptedImages} images verified`,
        { imageErrors: imageErrors.slice(0, 5), retries: cap.retries }
      );
    } else {
      await recordProgress(
        url,
        "success",
        `ID ${product.id} | specs=${product.specifications_count || 0} | imgs=${uploadedImages}/${attemptedImages}`,
        { imageErrors: imageErrors.slice(0, 5), retries: cap.retries }
      );
    }

    await updateStatus({
      processed: completedAttempts,
      lastMessage: `Done (${completedAttempts}/${Math.min(targetLimit, queue.length)}): ${product.title || effectiveUrl}`
    });

    await randomHumanDelay();
  }

  await updateStatus({
    running: false,
    paused: false,
    pausedForChallenge: false,
    currentUrl: "",
    processed: completedAttempts,
    lastMessage: `Completed batch (${completedAttempts} product(s) processed).`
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
  const extraItems = includeExtras ? EXTRA_BOOM_ITEMS : [];
  // Fetch full un-limited queue so transient tab errors don't consume the limit
  const fullQueue = AudiovideoLib.buildQueue(apiProducts, extraItems, progressMap, 0, !isResume);

  if (fullQueue.length === 0) {
    await updateStatus({
      running: false,
      paused: false,
      total: 0,
      processed: 0,
      lastMessage: "No pending URLs to process."
    });
    return;
  }

  const targetTotal = typeof limit === "number" && limit > 0 ? Math.min(limit, fullQueue.length) : fullQueue.length;
  await updateStatus({
    running: true,
    paused: false,
    pausedForChallenge: false,
    total: targetTotal,
    processed: 0,
    lastMessage: `Starting ${targetTotal} product(s)...`
  });

  runQueueLoop(fullQueue, apiKey, limit);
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
