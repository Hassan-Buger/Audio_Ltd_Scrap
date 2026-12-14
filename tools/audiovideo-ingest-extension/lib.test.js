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

test("buildQueue includes extras, skips completed/dummy, and respects limit", () => {
  const apiProducts = [
    { canonical_url: "https://www.audiovideo.lt/nerandate-norimos-prekes", title: "Nerandate", is_complete: false },
    { canonical_url: "https://www.audiovideo.lt/boom-10", title: "BOOM 10", is_complete: true },
    { canonical_url: "https://www.audiovideo.lt/item-3", title: "Item 3", is_complete: false },
    { canonical_url: "https://www.audiovideo.lt/item-4", title: "Item 4", is_complete: false }
  ];
  const extras = ["https://www.audiovideo.lt/boom-10"];
  const progress = {
    "https://www.audiovideo.lt/item-3": { status: "success" }
  };

  const q = lib.buildQueue(apiProducts, extras, progress, 3, true);
  assert.deepEqual(q, [
    "https://www.audiovideo.lt/boom-10",
    "https://www.audiovideo.lt/item-4"
  ]);
});
