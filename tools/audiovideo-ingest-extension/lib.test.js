const test = require("node:test");
const assert = require("node:assert/strict");
const lib = require("./lib.js");

test("isChallengeHtml detects Cloudflare verification markers", () => {
  assert.equal(lib.isChallengeHtml("<h1>Performing security verification</h1>"), true);
  assert.equal(lib.isChallengeHtml("<title>Just a moment...</title>"), true);
  assert.equal(lib.isChallengeHtml("<div class='product-view'>BOOM 10</div>"), false);
});

test("is404Html detects 404 pages", () => {
  assert.equal(lib.is404Html("<title>404 Not Found</title>"), true);
  assert.equal(lib.is404Html("<div>Puslapis nerastas</div>"), true);
  assert.equal(lib.is404Html("<div class='product-view'>BOOM 10</div>"), false);
});

test("getRootSlugUrl strips category prefixes and returns null for root URLs", () => {
  assert.equal(
    lib.getRootSlugUrl("https://www.audiovideo.lt/automobiliu-garso-aparatura/garso-izoliacija/boom-20l"),
    "https://www.audiovideo.lt/boom-20l"
  );
  assert.equal(lib.getRootSlugUrl("https://www.audiovideo.lt/boom-20l"), null);
});

test("isValidImageBytes accepts JPEG/PNG and rejects SVG/HTML", () => {
  const jpeg = new Uint8Array(300);
  jpeg.set([0xff, 0xd8, 0xff, 0xe0]);
  assert.equal(lib.isValidImageBytes(jpeg, "image/jpeg"), true);

  const png = new Uint8Array(300);
  png.set([0x89, 0x50, 0x4e, 0x47]);
  assert.equal(lib.isValidImageBytes(png, "image/png"), true);

  const svgBytes = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>" + " ".repeat(250));
  assert.equal(lib.isValidImageBytes(svgBytes, "image/svg+xml"), false);
  assert.equal(lib.isValidImageBytes(svgBytes, "image/jpeg"), false);
});

test("buildQueue includes extras with product_id, skips completed/dummy, and respects limit", () => {
  const apiProducts = [
    { id: 1, canonical_url: "https://www.audiovideo.lt/nerandate-norimos-prekes", title: "Nerandate", is_complete: false },
    { id: 2, canonical_url: "https://www.audiovideo.lt/boom-10", title: "BOOM 10", is_complete: true },
    { id: 3, canonical_url: "https://www.audiovideo.lt/item-3", title: "Item 3", is_complete: false },
    { id: 4, canonical_url: "https://www.audiovideo.lt/item-4", title: "Item 4", is_complete: false }
  ];
  const extras = [{ id: 2, url: "https://www.audiovideo.lt/boom-10" }];
  const progress = {
    "https://www.audiovideo.lt/item-3": { status: "success" }
  };

  const q = lib.buildQueue(apiProducts, extras, progress, 3, true);
  assert.deepEqual(q, [
    { id: 2, url: "https://www.audiovideo.lt/boom-10", title: "" },
    { id: 4, url: "https://www.audiovideo.lt/item-4", title: "Item 4" }
  ]);
});

test("retryTabOp retries transient tab-edit error and succeeds", async () => {
  let calls = 0;
  const res = await lib.retryTabOp(
    async () => {
      calls++;
      if (calls < 3) {
        throw new Error("Tabs cannot be edited right now (user may be dragging a tab).");
      }
      return "ok";
    },
    3,
    10
  );
  assert.equal(res.ok, true);
  assert.equal(res.value, "ok");
  assert.equal(res.retries, 2);
});

test("dedupeImageUrls prefers full-size over thumbnail variants and caps at maxCount", () => {
  const urls = [
    "https://www.audiovideo.lt/media/catalog/product/cache/1/small_image/150x150/abc/p/img1.jpg",
    "https://www.audiovideo.lt/media/catalog/product/p/img1.jpg",
    "https://www.audiovideo.lt/media/catalog/product/p/img2.jpg",
    "https://www.audiovideo.lt/media/catalog/product/p/img3.jpg"
  ];
  const deduped = lib.dedupeImageUrls(urls, 6);
  assert.deepEqual(deduped, [
    "https://www.audiovideo.lt/media/catalog/product/p/img1.jpg",
    "https://www.audiovideo.lt/media/catalog/product/p/img2.jpg",
    "https://www.audiovideo.lt/media/catalog/product/p/img3.jpg"
  ]);
});

test("hasTitleTokenOverlap flags 2mm vs 1.5mm mismatch", () => {
  assert.equal(
    lib.hasTitleTokenOverlap(
      "Noise Protection PROFI Vibrofiltr 2mm 50x35cm",
      "Noise Protection PROFI Vibrofiltr 1.5mm 50x70cm"
    ),
    false
  );
  assert.equal(
    lib.hasTitleTokenOverlap(
      "BOOM 10 akustinis porolonas žemų dažnių dežės vidui",
      "BOOM 10 akustinis porolonas"
    ),
    true
  );
});

test("parseTargetIds and buildQueue scope strictly to targetIds", () => {
  const ids = lib.parseTargetIds("53, 59; 65 66,97,138,53");
  assert.deepEqual(ids, [53, 59, 65, 66, 97, 138]);
  const api = [
    { id: 2, canonical_url: "https://www.audiovideo.lt/boom-10", title: "BOOM 10", is_complete: true },
    { id: 53, canonical_url: "https://www.audiovideo.lt/hertz-uno-x-130", title: "Hertz UNO X 130", is_complete: false },
    { id: 138, canonical_url: "https://www.audiovideo.lt/helix-dsp-mini", title: "Bass Habit Elite E28DSP", is_complete: false }
  ];
  const extras = [{ id: 2, url: "https://www.audiovideo.lt/boom-10", title: "BOOM 10" }];
  const prog = { "https://www.audiovideo.lt/hertz-uno-x-130": { status: "snapshot-failed" } };
  const q = lib.buildQueue(api, extras, prog, 0, true, ids);
  assert.deepEqual(
    q.map((x) => x.id),
    [53, 138]
  );
});

test("pickSearchResultUrl finds matching product URL from catalogsearch HTML", () => {
  const html = `
    <a href="https://www.audiovideo.lt/catalogsearch/result/?q=bass">Search</a>
    <a href="https://www.audiovideo.lt/helix-dsp-mini-procesorius">Helix DSP Mini</a>
    <a href="https://www.audiovideo.lt/bass-habit-elite-e28dsp-procesorius">Bass Habit Elite E28DSP procesorius</a>
  `;
  assert.equal(
    lib.pickSearchResultUrl(html, "Bass Habit Elite E28DSP procesorius"),
    "https://www.audiovideo.lt/bass-habit-elite-e28dsp-procesorius"
  );
});

test("pickSearchResultUrl rejects fuzzy Bass Habit matches without exact model token E28DSP", () => {
  const fuzzyHtml = `
    <a href="https://www.audiovideo.lt/bass-habit-spl-elite-se200m">Bass Habit SPL Elite SE200M</a>
    <a href="https://www.audiovideo.lt/bass-habit-play-spl84">Bass Habit Play SPL84</a>
    <a href="https://www.audiovideo.lt/t-a-solitaire-t-headphones">T+A Solitaire T 1dB</a>
  `;
  const title = "Bass Habit Elite E28DSP procesorius, Dažnių juosta 10Hz-23kHz @ -1dB | Nemokamas Pristatymas";
  assert.equal(lib.pickSearchResultUrl(fuzzyHtml, title), null);
  assert.equal(lib.hasTitleTokenOverlap(title, "Bass Habit SPL Elite SE200M"), false);
});

test("buildQueue with imagesOnly=true includes complete products not yet in progressMap", () => {
  const api = [
    { id: 10, canonical_url: "https://www.audiovideo.lt/p10", title: "Product 10", is_complete: true },
    { id: 11, canonical_url: "https://www.audiovideo.lt/p11", title: "Product 11", is_complete: true }
  ];
  const prog = { "https://www.audiovideo.lt/p10": { status: "success" } };
  const q = lib.buildQueue(api, [], prog, 0, false, [], true);
  assert.deepEqual(q.map((x) => x.id), [11]);
});

test("hasTitleTokenOverlap accepts LT queued vs EN loaded same-model titles and blocks different models", () => {
  assert.equal(
    lib.hasTitleTokenOverlap(
      "Hertz C 26 OE automobilinis aukštų dažnių garsiakalbis",
      "Hertz Cento C26 OE 26mm Tweeter",
      "https://www.audiovideo.lt/gamintojai/hertz/hertz-c-26-oe-automobilinis-garsiakalbis"
    ),
    true
  );
  assert.equal(
    lib.hasTitleTokenOverlap(
      "Hertz Dieci DCX 160.3 automobilinis koaksialinis garsiakalbis",
      "Hertz Dieci DCX160.3 6.5 inch 2-Way Coaxial Car Speakers",
      "https://www.audiovideo.lt/gamintojai/hertz/hertz-dcx-160-3-automobilinis-koaksialinis-garsiakalbis"
    ),
    true
  );
  assert.equal(
    lib.hasTitleTokenOverlap(
      "Hertz Dieci DCX 170.3, Koaksialiniai garsiakalbiai automobiliui 2vnt",
      "Hertz Dieci DCX 170.3, Coaxial car speakers Mounting depth: 45mm, 93 dB | Price is for 2pcs.",
      "https://www.audiovideo.lt/hertz-dieci-dcx-170-2-way-coaxial-speaker"
    ),
    true
  );
  assert.equal(
    lib.hasTitleTokenOverlap(
      "Hertz UNO X 130 garsiakalbiai automobiliui koaksialiniai",
      "Hertz UNO K 165 Component Speakers",
      "https://www.audiovideo.lt/gamintojai/hertz/hertz-uno-k-165-garsiakalbiai-automobiliui-komponentiniai"
    ),
    false
  );
});
