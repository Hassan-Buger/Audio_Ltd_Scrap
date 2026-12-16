/* Shared pure helpers for Audiovideo.lt Product Ingest extension (also testable in Node.js). */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.AudiovideoLib = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  const CHALLENGE_MARKERS = [
    "performing security verification",
    "just a moment...",
    "luktelėkite...",
    "challenges.cloudflare.com",
    "cf-mitigated",
    "verify you are human"
  ];

  const NOT_FOUND_MARKERS = [
    "<title>404",
    "404 not found",
    "puslapis nerastas",
    "page not found",
    "whoops, our bad"
  ];

  function isChallengeHtml(html) {
    const low = (html || "").toLowerCase();
    return CHALLENGE_MARKERS.some((m) => low.includes(m));
  }

  function is404Html(html) {
    const low = (html || "").toLowerCase();
    return NOT_FOUND_MARKERS.some((m) => low.includes(m));
  }

  function hasProductMarkers(html) {
    if (!html || isChallengeHtml(html) || is404Html(html)) {
      return false;
    }
    return (
      html.includes("product_addtocart_form") ||
      html.includes("product-view") ||
      html.includes("product-essential") ||
      html.includes("product-info-main") ||
      (html.includes("application/ld+json") && html.includes('"Product"'))
    );
  }

  function getRootSlugUrl(url) {
    if (!url) return null;
    try {
      const parsed = new URL(url);
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (parts.length <= 1) return null;
      const slug = parts[parts.length - 1];
      return `${parsed.origin}/${slug}`;
    } catch {
      return null;
    }
  }

  function isValidImageBytes(bytes, contentType) {
    if (!bytes || bytes.length < 200) return false;
    const ctype = (contentType || "").toLowerCase();
    if (ctype.includes("svg") || ctype.includes("html") || ctype.startsWith("text/")) {
      return false;
    }
    // Check leading ASCII for <svg, <?xml, <!DOCTYPE, <html
    let head = "";
    const limit = Math.min(bytes.length, 64);
    for (let i = 0; i < limit; i++) {
      head += String.fromCharCode(bytes[i]);
    }
    const trimmed = head.trimStart().toLowerCase();
    if (
      trimmed.startsWith("<svg") ||
      trimmed.startsWith("<?xml") ||
      trimmed.startsWith("<!doctype") ||
      trimmed.startsWith("<html")
    ) {
      return false;
    }
    const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    const isPng =
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47;
    const isWebp =
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50;
    return isJpeg || isPng || isWebp;
  }

  function imageVariantScore(url) {
    const clean = (url || "").split("?")[0].toLowerCase();
    if (!clean.includes("/cache/")) return 10000;
    const dimMatch = clean.match(/\/(\d{2,4})x(\d{2,4})\//);
    if (dimMatch) {
      return parseInt(dimMatch[1], 10);
    }
    if (clean.includes("thumbnail")) return 65;
    if (clean.includes("small_image")) return 150;
    if (clean.includes("/image/")) return 500;
    return 300;
  }

  function dedupeImageUrls(urls, maxCount = 6) {
    // Keep the largest gallery variant per base filename (all Magento gallery URLs live under /cache/)
    const byName = new Map();
    for (const u of urls || []) {
      if (!u || !u.includes("media/catalog/product/")) continue;
      const clean = u.split("?")[0];
      const fname = clean.split("/").pop().toLowerCase();
      if (!fname) continue;
      const score = imageVariantScore(clean);
      const existing = byName.get(fname);
      if (!existing || score > existing.score) {
        byName.set(fname, { url: u, score });
      }
    }
    return Array.from(byName.values())
      .sort((a, b) => b.score - a.score)
      .map((x) => x.url)
      .slice(0, maxCount);
  }

  function extractTitleFromHtml(html) {
    if (!html) return "";
    const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    if (h1Match) {
      return h1Match[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    }
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (titleMatch) {
      return titleMatch[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    }
    return "";
  }

  function extractModelTokens(text) {
    if (!text) return [];
    const tokens = (text.toLowerCase().match(/[a-z0-9]+/g) || []);
    // Model identifiers contain both letters and digits (e.g., e28dsp, p84dsp, se200m),
    // excluding pure unit/spec tokens like 10hz, 23khz, 1db, 4ohm, 2mm, 100w.
    return tokens.filter((t) => /^(?=.*[a-z])(?=.*\d)[a-z0-9]{3,}$/.test(t) && !/^\d+(hz|khz|db|w|rms|max|mm|cm|m|v|a|ohm|ohms)$/.test(t));
  }

  function hasTitleTokenOverlap(queuedTitle, loadedTitle, loadedUrl = "") {
    if (!queuedTitle || !loadedTitle) return true;
    const stop = new Set(["ir", "su", "be", "ar", "už", "jei", "nemokamas", "pristatymas", "audiovideo", "lt", "kaina", "vnt", "lapas", "eur"]);
    const tokenize = (s) =>
      (s.toLowerCase().match(/[a-z0-9ąčęėįšųūž]{2,}/g) || []).filter((t) => !stop.has(t));
    let slugText = "";
    if (loadedUrl) {
      try {
        slugText = new URL(loadedUrl).pathname.split("/").filter(Boolean).pop().replace(/-/g, " ");
      } catch {
        slugText = String(loadedUrl).split("?")[0].split("/").pop().replace(/-/g, " ");
      }
    }
    const loadedCombined = `${loadedTitle} ${slugText}`.trim();
    const qTokens = new Set(tokenize(queuedTitle));
    const lTokens = tokenize(loadedCombined);
    if (qTokens.size === 0 || lTokens.length === 0) return true;
    const qModelIds = extractModelTokens(queuedTitle);
    const lLower = loadedCombined.toLowerCase();
    if (qModelIds.length > 0 && !qModelIds.every((m) => lLower.includes(m))) {
      return false;
    }
    // Check numeric/model tokens specifically: e.g. 2mm vs 1.5mm or 10 vs 20,
    // while allowing LT vs EN differences when the exact model number/slug matches (e.g. C 26 OE vs C26 OE).
    const qModels = [...qTokens].filter((t) => /\d/.test(t));
    const lSet = new Set(lTokens);
    const overlap = lTokens.filter((t) => qTokens.has(t));
    if (overlap.length === 0) return false;
    if (
      qModels.length > 0 &&
      !qModels.some((m) => {
        if (lSet.has(m)) return true;
        const escaped = m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`(?<!\\d)${escaped}(?!\\d)`).test(lLower);
      })
    ) {
      return false;
    }
    return true;
  }

  function parseTargetIds(raw) {
    if (!raw) return [];
    const nums = String(raw)
      .split(/[\s,;]+/)
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => Number.isFinite(n) && n > 0);
    return [...new Set(nums)];
  }

  function pickSearchResultUrl(searchHtml, queuedTitle) {
    if (!searchHtml || !queuedTitle) return null;
    const qModelIds = extractModelTokens(queuedTitle);
    const candidates = [];
    const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(searchHtml)) !== null) {
      const href = (m[1] || "").trim();
      const text = (m[2] || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      if (!href || href.startsWith("#") || href.startsWith("javascript:")) continue;
      if (/\/(catalogsearch|customer|checkout|wishlist|contacts|newsletter)\b/i.test(href)) continue;
      if (!/^https?:\/\/(www\.)?audiovideo\.lt\//i.test(href)) continue;
      const slugText = href.split("?")[0].split("/").pop().replace(/-/g, " ");
      const combined = `${text} ${slugText}`.trim();
      const combinedLower = combined.toLowerCase();
      if (qModelIds.length > 0) {
        if (!qModelIds.every((id) => combinedLower.includes(id))) continue;
      } else if (!hasTitleTokenOverlap(queuedTitle, combined)) {
        continue;
      }
      candidates.push({ href, score: text.length > 0 ? 2 : 1 });
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0].href;
  }

  function buildQueue(apiProducts, extraItems, progressMap, limit, forceExtra, targetIds, imagesOnly = false) {
    const queue = [];
    const seenUrls = new Set();
    const seenIds = new Set();
    const targetIdSet = Array.isArray(targetIds) && targetIds.length > 0 ? new Set(targetIds) : null;
    const extraById = new Map();
    const extraByUrl = new Set();
    for (const ex of extraItems || []) {
      const item = typeof ex === "string" ? { id: null, url: ex, title: "" } : ex;
      if (!item || !item.url) continue;
      if (item.id) extraById.set(item.id, item);
      extraByUrl.add(item.url);
    }
    const prog = progressMap || {};

    // Add extra items first (e.g. BOOM 10 ID 2 and BOOM 10L ID 5) unless scoped to specific targetIds
    for (const ex of extraItems || []) {
      const item = typeof ex === "string" ? { id: null, url: ex, title: "" } : ex;
      if (!item || !item.url || seenUrls.has(item.url)) continue;
      if (targetIdSet && (!item.id || !targetIdSet.has(item.id))) continue;
      if (!targetIdSet && !forceExtra && prog[item.url] && prog[item.url].status === "success") continue;
      seenUrls.add(item.url);
      if (item.id) seenIds.add(item.id);
      queue.push({ id: item.id || null, url: item.url, title: item.title || "" });
    }

    for (const item of apiProducts || []) {
      const u = item.source_url || item.canonical_url || "";
      const title = (item.title || "").toLowerCase();
      if (!u || u.toLowerCase().includes("nerandate-norimos-prekes") || title.includes("nerandate ko reikia")) {
        continue;
      }
      if (item.id && seenIds.has(item.id)) continue;
      if (targetIdSet) {
        if (!item.id || !targetIdSet.has(item.id)) continue;
      } else {
        const isExtra = (item.id && extraById.has(item.id)) || extraByUrl.has(u);
        if (!imagesOnly && item.is_complete && !isExtra) {
          continue;
        }
        if (prog[u] && prog[u].status === "success" && !isExtra) {
          continue;
        }
      }
      if (!seenUrls.has(u)) {
        seenUrls.add(u);
        if (item.id) seenIds.add(item.id);
        queue.push({ id: item.id || null, url: u, title: item.title || "" });
      }
    }

    if (typeof limit === "number" && limit > 0) {
      return queue.slice(0, limit);
    }
    return queue;
  }

  async function retryTabOp(fn, maxRetries = 3, delayMs = 1500) {
    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return { ok: true, value: await fn(), retries: attempt };
      } catch (err) {
        lastErr = err;
        const msg = String(err || "").toLowerCase();
        const isTransient = msg.includes("tabs cannot be edited") || msg.includes("dragging") || msg.includes("no tab with id");
        if (!isTransient || attempt === maxRetries) {
          return { ok: false, error: String(err), retries: attempt, isTransient };
        }
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    return { ok: false, error: String(lastErr), retries: maxRetries, isTransient: true };
  }

  return {
    isChallengeHtml,
    is404Html,
    hasProductMarkers,
    getRootSlugUrl,
    isValidImageBytes,
    dedupeImageUrls,
    extractTitleFromHtml,
    extractModelTokens,
    hasTitleTokenOverlap,
    parseTargetIds,
    pickSearchResultUrl,
    buildQueue,
    retryTabOp
  };
});
