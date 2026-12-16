importScripts("lib.js");

const RAILWAY_BASE = "https://audioltdscrap-production-540ccae2.up.railway.app";
const EXTRA_BOOM_ITEMS = [
  {
    id: 2,
    title: "BOOM 10 akustinis porolonas",
    url: "https://www.audiovideo.lt/automobiliu-garso-aparatura/garso-izoliacija/boom-10-akustinis-porolonas-zemu-dazniu-dezes-vidui"
  },
  {
    id: 5,
    title: "BOOM 10L lipnus akustinis porolonas",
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

async function fetchRailwayStats() {
  try {
    const r = await fetch(`${RAILWAY_BASE}/api/v1/system/stats`);
    if (r.ok) {
      const j = await r.json();
      return j.data || null;
    }
  } catch {
    // ignore
  }
  return null;
}

async function navigateAndCapture(tabId, url, timeoutMs = 18000) {
  let prevHref = "";
  let prevH1 = "";
  try {
    const prevTab = await chrome.tabs.get(tabId);
    prevHref = prevTab ? prevTab.url || "" : "";
    const preExec = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const h1 = document.querySelector("h1");
        return h1 ? h1.textContent.trim() : document.title || "";
      }
    });
    prevH1 = (preExec && preExec[0] && preExec[0].result) || "";
  } catch {
    // Ignore pre-read errors on blank/new tab
  }

  const navRes = await AudiovideoLib.retryTabOp(
    () => chrome.tabs.update(tabId, { url }),
    3,
    1500
  );
  if (!navRes.ok) {
    return { transientError: navRes.error, retries: navRes.retries, html: "" };
  }

  const deadline = Date.now() + timeoutMs;
  const settleStart = Date.now();
  let lastHtml = "";

  await sleep(600);

  while (Date.now() < deadline) {
    await sleep(700);
    const tabRes = await AudiovideoLib.retryTabOp(() => chrome.tabs.get(tabId), 2, 500);
    if (tabRes.ok && tabRes.value && tabRes.value.status !== "complete" && Date.now() < settleStart + 5000) {
      continue;
    }
    const execRes = await AudiovideoLib.retryTabOp(
      () =>
        chrome.scripting.executeScript({
          target: { tabId },
          func: () => ({
            readyState: document.readyState,
            href: window.location.href,
            h1: ((document.querySelector("h1") && document.querySelector("h1").textContent) || "").trim(),
            html: document.documentElement ? document.documentElement.outerHTML : ""
          })
        }),
      2,
      800
    );
    if (!execRes.ok) {
      if (execRes.isTransient) continue;
      return { transientError: execRes.error, retries: execRes.retries, html: lastHtml };
    }
    const payload = (execRes.value && execRes.value[0] && execRes.value[0].result) || {};
    lastHtml = payload.html || "";
    const isSettling = Date.now() < settleStart + 5000;
    if (isSettling && payload.readyState !== "complete") {
      continue;
    }
    if (
      isSettling &&
      prevHref &&
      payload.href === prevHref &&
      prevH1 &&
      payload.h1 === prevH1
    ) {
      continue;
    }
    if (
      AudiovideoLib.isChallengeHtml(lastHtml) ||
      AudiovideoLib.is404Html(lastHtml) ||
      AudiovideoLib.hasProductMarkers(lastHtml) ||
      (url.includes("catalogsearch/result") &&
        payload.readyState === "complete" &&
        /products-grid|products-list|note-msg|search-results/i.test(lastHtml))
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

          // Same-origin <img> load (NO crossOrigin attribute -> Sec-Fetch-Dest: image, Sec-Fetch-Mode: no-cors, untainted canvas)
          try {
            const loaded = await new Promise((resolve, reject) => {
              const img = new Image();
              img.onload = () => resolve(img);
              img.onerror = () => reject(new Error(`img.onerror loading ${imgUrl}`));
              img.src = imgUrl;
            });
            const nw = loaded.naturalWidth || loaded.width || 0;
            const nh = loaded.naturalHeight || loaded.height || 0;
            if (!nw || !nh) {
              return { ok: false, method: "img-canvas", error: "Image loaded with 0x0 dimensions" };
            }
            const canvas = document.createElement("canvas");
            canvas.width = nw;
            canvas.height = nh;
            const ctx = canvas.getContext("2d");
            ctx.drawImage(loaded, 0, 0);
            const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
            if (!blob) {
              return { ok: false, method: "img-canvas", naturalSize: `${nw}x${nh}`, error: "canvas.toBlob returned null" };
            }
            const bytes = new Uint8Array(await blob.arrayBuffer());
            return {
              ok: true,
              method: "img-canvas",
              naturalSize: `${nw}x${nh}`,
              blobBytes: bytes.length,
              ctype: "image/jpeg",
              b64: toB64(bytes)
            };
          } catch (e) {
            return { ok: false, method: "img-canvas", error: String(e) };
          }
        }
      }),
    2,
    800
  );
  if (!execRes.ok) return { ok: false, method: "img-canvas", error: execRes.error };
  const results = execRes.value;
  return results && results[0] ? results[0].result : { ok: false, method: "img-canvas", error: "executeScript failed" };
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

      if ((AudiovideoLib.is404Html(html) || !AudiovideoLib.hasProductMarkers(html)) && qItem.title) {
        const searchQuery = qItem.title.split(/\s+/).slice(0, 4).join(" ");
        const searchUrl = `https://www.audiovideo.lt/catalogsearch/result/?q=${encodeURIComponent(searchQuery)}`;
        await updateStatus({ lastMessage: `404 fallback: searching store for "${searchQuery}"` });
        await randomHumanDelay();
        const searchCap = await navigateAndCapture(tabId, searchUrl);
        if (searchCap.transientError) {
          await recordProgress(url, "transient-error", searchCap.transientError, { retries: searchCap.retries });
          continue;
        }
        if (AudiovideoLib.isChallengeHtml(searchCap.html)) {
          await recordProgress(url, "challenge-paused", "Cloudflare verification on search fallback");
          await updateStatus({
            running: false,
            paused: true,
            pausedForChallenge: true,
            lastMessage: "Cloudflare verification shown in tab. Complete it, then click Resume."
          });
          return;
        }
        const matchedUrl = AudiovideoLib.pickSearchResultUrl(searchCap.html, qItem.title);
        if (!matchedUrl) {
          completedAttempts++;
          await recordProgress(
            url,
            "search-no-exact-match",
            `No search result matched exact model token for "${qItem.title.slice(0, 60)}"`,
            { searchUrl, queuedId: qItem.id }
          );
          await randomHumanDelay();
          continue;
        }
        await updateStatus({ lastMessage: `Found via search: ${matchedUrl}` });
        await randomHumanDelay();
        const matchCap = await navigateAndCapture(tabId, matchedUrl);
        if (matchCap.transientError) {
          await recordProgress(url, "transient-error", matchCap.transientError, { retries: matchCap.retries });
          continue;
        }
        html = matchCap.html;
        effectiveUrl = matchedUrl;
        if (AudiovideoLib.isChallengeHtml(html)) {
          await recordProgress(url, "challenge-paused", "Cloudflare verification on search result");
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
        await recordProgress(url, "404", "Not found (category + root slug + search)");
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

    // Title-mismatch guard (skip ID 5 which is known store-swapped boom-20l slug)
    const loadedTitle = AudiovideoLib.extractTitleFromHtml(html);
    if (qItem.id !== 5 && !AudiovideoLib.hasTitleTokenOverlap(qItem.title, loadedTitle, effectiveUrl)) {
      completedAttempts++;
      await recordProgress(
        url,
        "title-mismatch",
        `Queued "${qItem.title.slice(0, 60)}" vs Loaded "${loadedTitle.slice(0, 60)}"`,
        { queuedId: qItem.id, effectiveUrl, loadedTitle }
      );
      await updateStatus({
        processed: completedAttempts,
        lastMessage: `Flagged title-mismatch for ID ${qItem.id}: ${loadedTitle.slice(0, 50)}`
      });
      await randomHumanDelay();
      continue;
    }

    // POST captured HTML to Railway with explicit product_id
    let snapshotData;
    let snapStatus = 0;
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
      snapStatus = snapResp.status;
      if (!snapResp.ok) {
        completedAttempts++;
        const errTxt = await snapResp.text();
        await recordProgress(url, "snapshot-failed", `HTTP ${snapStatus}: ${errTxt.slice(0, 120)}`, { httpStatus: snapStatus });
        await randomHumanDelay();
        continue;
      }
      snapshotData = await snapResp.json();
    } catch (e) {
      completedAttempts++;
      await recordProgress(url, "snapshot-failed", String(e), { httpStatus: snapStatus });
      await randomHumanDelay();
      continue;
    }

    const snapInfo = (snapshotData && snapshotData.data) || {};
    if (snapInfo.page_type !== "product" || !snapInfo.product) {
      completedAttempts++;
      await recordProgress(url, "snapshot-failed", `Expected product page, got ${snapInfo.page_type || "unknown"}`, {
        httpStatus: snapStatus,
        effectiveUrl
      });
      await randomHumanDelay();
      continue;
    }
    const product = snapInfo.product;
    const returnedId = product.id ?? qItem.id ?? null;
    const isNewProduct = Boolean(snapInfo.is_new_product);
    const specificationsCount = product.specifications_count ?? (product.specifications ? product.specifications.length : 0);
    const descriptionLength = (product.description || "").length;

    const rawImages = product.images || [];
    const images = AudiovideoLib.dedupeImageUrls(rawImages, 6);
    const capturedHtmlLength = html.length;
    const hasDescriptionBlock = /box-description|product\.attribute\.description|itemprop=["']description["']|short-description/i.test(html);
    let uploadedImages = 0;
    let attemptedImages = 0;
    const imageLogs = [];

    for (const imgUrl of images) {
      attemptedImages++;
      const relPath = imgUrl.split("media/catalog/product/")[1].replace(/^\/+/, "");
      const remoteImgUrl = `https://www.audiovideo.lt/media/catalog/product/${relPath}`;

      const fetched = await fetchImageBytesInTab(tabId, remoteImgUrl);
      if (!fetched || !fetched.ok || !fetched.b64) {
        imageLogs.push({
          relPath,
          method: (fetched && fetched.method) || "img-canvas",
          error: (fetched && fetched.error) || "fetch failed"
        });
        continue;
      }
      const bytes = base64ToUint8Array(fetched.b64);
      if (!AudiovideoLib.isValidImageBytes(bytes, fetched.ctype)) {
        imageLogs.push({
          relPath,
          method: fetched.method,
          naturalSize: fetched.naturalSize || "",
          blobBytes: bytes.length,
          error: "invalid magic bytes"
        });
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
        const verified = upResp.ok ? await verifyRailwayMedia(relPath) : false;
        imageLogs.push({
          relPath,
          method: fetched.method,
          naturalSize: fetched.naturalSize || "",
          blobBytes: fetched.blobBytes || bytes.length,
          uploadStatus: upResp.status,
          verified
        });
        if (verified) {
          uploadedImages++;
        }
      } catch (e) {
        imageLogs.push({
          relPath,
          method: fetched.method,
          naturalSize: fetched.naturalSize || "",
          blobBytes: fetched.blobBytes || bytes.length,
          error: String(e)
        });
      }
    }

    completedAttempts++;
    const statusLabel = attemptedImages > 0 && uploadedImages === 0 ? "image-failed" : "success";
    await recordProgress(
      url,
      statusLabel,
      `ID ${returnedId} (new=${isNewProduct}) | desc=${descriptionLength} | specs=${specificationsCount} | imgs=${uploadedImages}/${attemptedImages}`,
      {
        httpStatus: snapStatus,
        returnedId,
        isNewProduct,
        specificationsCount,
        descriptionLength,
        capturedHtmlLength,
        hasDescriptionBlock,
        rawImageCount: rawImages.length,
        dedupedImageCount: images.length,
        uploadedImages,
        attemptedImages,
        imageLogs,
        retries: cap.retries
      }
    );

    await updateStatus({
      processed: completedAttempts,
      lastMessage: `Done (${completedAttempts}/${Math.min(targetLimit, queue.length)}): ${product.title || effectiveUrl}`
    });

    await randomHumanDelay();
  }

  const finalStats = await fetchRailwayStats();
  await setStorage({ finalStats });
  await updateStatus({
    running: false,
    paused: false,
    pausedForChallenge: false,
    currentUrl: "",
    processed: completedAttempts,
    lastMessage: `Completed batch (${completedAttempts} product(s) processed).`
  });
}

async function startOrResume({ apiKey, limit, targetIds, includeExtras, imagesOnly, isResume }) {
  if (!apiKey) {
    await updateStatus({ lastMessage: "Enter your Railway API key first." });
    return;
  }
  await setStorage({ apiKey, limit, targetIds: targetIds || "", includeExtras, imagesOnly: Boolean(imagesOnly) });

  const initialStats = await fetchRailwayStats();
  await setStorage({ initialStats, finalStats: null });

  const { progressMap = {} } = await getStorage(["progressMap"]);
  const resp = await fetch(`${RAILWAY_BASE}/api/v1/products?limit=200`);
  if (!resp.ok) {
    await updateStatus({ lastMessage: `Failed to fetch products from Railway: HTTP ${resp.status}` });
    return;
  }
  const payload = await resp.json();
  const apiProducts = payload.data || [];
  const extraItems = includeExtras ? EXTRA_BOOM_ITEMS : [];
  const parsedTargetIds = AudiovideoLib.parseTargetIds(targetIds);
  // Fetch full un-limited queue so transient tab errors don't consume the limit
  const fullQueue = AudiovideoLib.buildQueue(apiProducts, extraItems, progressMap, 0, !isResume, parsedTargetIds, Boolean(imagesOnly));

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
