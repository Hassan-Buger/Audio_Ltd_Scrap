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

  function buildQueue(apiProducts, extraItems, progressMap, limit, forceExtra) {
    const queue = [];
    const seenUrls = new Set();
    const seenIds = new Set();
    const extraById = new Map();
    const extraByUrl = new Set();
    for (const ex of extraItems || []) {
      const item = typeof ex === "string" ? { id: null, url: ex } : ex;
      if (!item || !item.url) continue;
      if (item.id) extraById.set(item.id, item);
      extraByUrl.add(item.url);
    }
    const prog = progressMap || {};

    // Add extra items first (e.g. BOOM 10 ID 2 and BOOM 10L ID 5)
    for (const ex of extraItems || []) {
      const item = typeof ex === "string" ? { id: null, url: ex } : ex;
      if (!item || !item.url || seenUrls.has(item.url)) continue;
      if (!forceExtra && prog[item.url] && prog[item.url].status === "success") continue;
      seenUrls.add(item.url);
      if (item.id) seenIds.add(item.id);
      queue.push({ id: item.id || null, url: item.url });
    }

    for (const item of apiProducts || []) {
      const u = item.source_url || item.canonical_url || "";
      const title = (item.title || "").toLowerCase();
      if (!u || u.toLowerCase().includes("nerandate-norimos-prekes") || title.includes("nerandate ko reikia")) {
        continue;
      }
      if (item.id && seenIds.has(item.id)) continue;
      const isExtra = (item.id && extraById.has(item.id)) || extraByUrl.has(u);
      if (item.is_complete && !isExtra) {
        continue;
      }
      if (prog[u] && prog[u].status === "success" && !isExtra) {
        continue;
      }
      if (!seenUrls.has(u)) {
        seenUrls.add(u);
        if (item.id) seenIds.add(item.id);
        queue.push({ id: item.id || null, url: u });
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
    buildQueue,
    retryTabOp
  };
});
