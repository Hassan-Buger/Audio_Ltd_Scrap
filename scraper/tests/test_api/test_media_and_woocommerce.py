"""Tests for media proxy endpoint and WooCommerce product schema formatting."""
import pytest
from app.api.routes.media import rewrite_image_url


def test_rewrite_image_url():
    original = "https://www.audiovideo.lt/media/catalog/product/8/9/890sp25a_2.jpg"
    rewritten = rewrite_image_url(original, "https://audioltdscrap-production.up.railway.app")
    assert rewritten == "https://audioltdscrap-production.up.railway.app/media/catalog/product/8/9/890sp25a_2.jpg"


def test_media_serve_placeholder(client):
    """Test that requesting a missing product image returns the fallback SVG with HTTP 200 (never 403)."""
    resp = client.get("/media/catalog/product/nonexistent/sample.jpg")
    assert resp.status_code == 200
    assert "svg" in resp.headers.get("content-type", "")
    assert b"<svg" in resp.content


def test_products_category_filter_and_woocommerce_format(client, auth_headers):
    """Test creating a product and querying it with the category query filter and checking WooCommerce fields."""
    payload = {
        "canonical_url": "https://www.audiovideo.lt/bass-habit-spl-play-sp25a",
        "title": "Bass Habit SPL Play SP25A",
        "sku": "SP25A",
        "brand_name": "Bass Habit",
        "price": "15.00",
        "regular_price": "20.00",
        "currency": "EUR",
        "in_stock": True,
        "description": "<p>High performance tweeter</p>",
        "images": ["https://www.audiovideo.lt/media/catalog/product/8/9/890sp25a_2.jpg"],
        "specifications": [
            {"label": "Manufacturer", "value": "Bass Habit"},
            {"label": "Impedance", "value": "4 Ohm"}
        ]
    }
    create_resp = client.post("/api/v1/products", json=payload, headers=auth_headers)
    assert create_resp.status_code == 201
    created_data = create_resp.json()["data"]
    assert created_data["sku"] == "SP25A"
    assert created_data["source_id"] is not None
    assert created_data["brand"] == "Bass Habit"
    assert len(created_data["specifications"]) == 2
    assert "media/catalog/product" in created_data["images"][0]

    # Query by category/brand filter
    list_resp = client.get("/api/v1/products?category=bass-habit")
    assert list_resp.status_code == 200
    items = list_resp.json()["data"]
    assert len(items) >= 1
    found = any(p["sku"] == "SP25A" for p in items)
    assert found


def test_slug_deduplication_updates_existing_product(client, auth_headers):
    """Test that canonical root URL updates existing category-prefixed product instead of duplicating."""
    cat_prefixed = {
        "canonical_url": "https://www.audiovideo.lt/automobiliu-garso-aparatura/garso-izoliacija/boom-20l-lipnus-akustinis-porolonas",
        "title": "BOOM 10L",
        "price": "5.00",
        "is_complete": False
    }
    r1 = client.post("/api/v1/products", json=cat_prefixed, headers=auth_headers)
    assert r1.status_code == 201
    id1 = r1.json()["data"]["id"]

    root_canonical = {
        "canonical_url": "https://www.audiovideo.lt/boom-20l-lipnus-akustinis-porolonas",
        "title": "BOOM 10L",
        "description": "<p>Full description</p>",
        "specifications": [{"label": "Storis", "value": "10 mm"}],
        "is_complete": True
    }
    r2 = client.post("/api/v1/products", json=root_canonical, headers=auth_headers)
    assert r2.status_code == 201
    id2 = r2.json()["data"]["id"]
    assert id2 == id1
    assert r2.json()["data"]["description"] == "<p>Full description</p>"
    assert len(r2.json()["data"]["specifications"]) == 1


def test_snapshot_dedup_with_product_id_and_numeric_suffix_and_trailing_slash(client, auth_headers):
    """Regression tests: (a) explicit product_id updates target row, (b) -NNNN suffix matches, (c) trailing slash matches."""
    # Create category-path product
    p = client.post(
        "/api/v1/products",
        json={
            "canonical_url": "https://www.audiovideo.lt/automobiliu-garso-aparatura/garso-izoliacija/boom-10-test-slug",
            "title": "BOOM 10 Test",
            "price": "3.00",
            "is_complete": False,
        },
        headers=auth_headers,
    )
    assert p.status_code == 201
    orig_id = p.json()["data"]["id"]

    # (a) Snapshot with -9267 numeric suffix (no product_id) must update orig_id via suffix dedup
    html_9267 = """<!DOCTYPE html><html><head>
      <link rel="canonical" href="https://www.audiovideo.lt/boom-10-test-slug-9267" />
    </head><body>
      <div class="product-info-main"><h1>BOOM 10 Test</h1><span class="price">3,00 €</span></div>
      <div class="std"><p>Dimensions: 500x1000mm<br/>Thickness: 10mm</p></div>
    </body></html>"""
    s1 = client.post(
        "/api/v1/scraping/snapshot-and-scrape",
        json={
            "url": "https://www.audiovideo.lt/boom-10-test-slug-9267",
            "html_content": html_9267,
            "force_refresh": True,
        },
        headers=auth_headers,
    )
    assert s1.status_code == 200
    assert s1.json()["data"]["is_new_product"] is False
    assert s1.json()["data"]["product"]["id"] == orig_id
    assert s1.json()["data"]["product"]["specifications_count"] >= 2

    # (b) Snapshot with explicit product_id and completely different canonical URL still updates orig_id
    html_diff = """<!DOCTYPE html><html><head></head><body>
      <div class="product-info-main"><h1>BOOM 10 Test Updated</h1><span class="price">3,00 €</span></div>
    </body></html>"""
    s2 = client.post(
        "/api/v1/scraping/snapshot-and-scrape",
        json={
            "url": "https://www.audiovideo.lt/completely-different-slug-9999",
            "html_content": html_diff,
            "force_refresh": True,
            "product_id": orig_id,
        },
        headers=auth_headers,
    )
    assert s2.status_code == 200
    assert s2.json()["data"]["is_new_product"] is False
    assert s2.json()["data"]["product"]["id"] == orig_id

    # (c) Trailing-slash variant updates orig_id instead of creating a duplicate
    r_slash = client.post(
        "/api/v1/products",
        json={
            "canonical_url": "https://www.audiovideo.lt/completely-different-slug-9999/",
            "title": "BOOM 10 Test Updated",
            "price": "3.00",
        },
        headers=auth_headers,
    )
    assert r_slash.status_code == 201
    assert r_slash.json()["data"]["id"] == orig_id


def test_product_page_with_related_products_grid_and_out_of_stock(client, auth_headers):
    """Ensure product pages containing a related-products .products-grid are parsed as product, and 'Sandėlyje nėra' is out_of_stock."""
    html_with_related = """<!DOCTYPE html><html><head>
      <link rel="canonical" href="https://www.audiovideo.lt/boom-10-related-test" />
    </head><body>
      <div class="product-view">
        <h1>BOOM 10 Related Test</h1>
        <span class="price">3,00 €</span>
        <p class="availability out-of-stock"><span>Sandėlyje nėra</span></p>
        <div class="box-description"><div class="std"><p>Matmenys: 100x50cm<br/>Storis: 10mm</p></div></div>
      </div>
      <div class="box-up-sell">
        <ul class="products-grid"><li class="item"><a href="https://www.audiovideo.lt/other">Other</a></li></ul>
      </div>
    </body></html>"""
    resp = client.post(
        "/api/v1/scraping/snapshot-and-scrape",
        json={"url": "https://www.audiovideo.lt/boom-10-related-test", "html_content": html_with_related, "force_refresh": True},
        headers=auth_headers,
    )
    assert resp.status_code == 200
    data = resp.json()["data"]
    assert data["page_type"] == "product"
    assert data["product"]["in_stock"] is False
    assert data["product"]["specifications_count"] >= 2
    assert "Matmenys" in data["product"]["description"]


def test_hertz_audison_edge_fields_and_spec_bounds(client, auth_headers):
    """Ensure ®/NUL characters, oversized spec units (>50 chars), and huge numeric values do not 500 PostgreSQL."""
    long_label = "Specifikacija " + ("X" * 280)
    long_unit_val = "160 W RMS / 320 W Peak, 93 dB, 4 Ohm, 60-21000 Hz, gylis 58 mm su apsauginėmis grotelėmis ir filtru"
    html_hertz = f"""<!DOCTYPE html><html><head>
      <link rel="canonical" href="https://www.audiovideo.lt/hertz-uno-x-130-test" />
    </head><body>
      <div class="product-view">
        <h1>Hertz® UNO X 130\x00 • Koaksialiniai garsiakalbiai</h1>
        <span class="price">58,00 €</span>
        <div class="box-description"><div class="std"><p>Garsus\x00 Hertz® garsiakalbis automobiliui.</p></div></div>
        <table id="product-attribute-specs-table" class="data-table spec-table">
          <tr><th>{long_label}</th><td>{long_unit_val}</td></tr>
          <tr><th>Dažnis</th><td>1234567890 Hz</td></tr>
        </table>
      </div>
    </body></html>"""
    resp = client.post(
        "/api/v1/scraping/snapshot-and-scrape",
        json={"url": "https://www.audiovideo.lt/hertz-uno-x-130-test", "html_content": html_hertz, "force_refresh": True},
        headers=auth_headers,
    )
    assert resp.status_code == 200
    product = resp.json()["data"]["product"]
    assert "\x00" not in product["title"]
    assert product["specifications_count"] == 2
    for spec in product["specifications"]:
        assert len(spec["label"]) <= 255
        if spec["unit"] is not None:
            assert len(spec["unit"]) <= 50


def test_snapshot_and_scrape_returns_422_instead_of_500_on_db_error(client, auth_headers, monkeypatch):
    """Ensure an unexpected DB error during single-product snapshot upsert returns structured 422, never 500."""
    from sqlalchemy.exc import SQLAlchemyError
    from app.database.repositories.product_repo import ProductRepository

    def _boom(*args, **kwargs):
        raise SQLAlchemyError("simulated postgres constraint failure")

    monkeypatch.setattr(ProductRepository, "upsert_product", staticmethod(_boom))
    html = """<!DOCTYPE html><html><body><div class="product-view"><h1>Audison TH uno</h1><span class="price">2685,00 €</span></div></body></html>"""
    resp = client.post(
        "/api/v1/scraping/snapshot-and-scrape",
        json={"url": "https://www.audiovideo.lt/audison-th-uno-test", "html_content": html, "force_refresh": True},
        headers=auth_headers,
    )
    assert resp.status_code == 422
    assert resp.json()["detail"]["code"] == "SNAPSHOT_INGEST_ERROR"


def test_snapshot_with_product_id_rejects_category_listing(client, auth_headers):
    """Ensure passing product_id never falls through to category_listing and inflates products/categories."""
    listing_html = """<!DOCTYPE html><html><body>
      <div class="category-products"><ul class="products-grid">
        <li class="item"><a href="https://www.audiovideo.lt/some-new-item">New Item</a><span class="price">10,00 €</span></li>
      </ul></div>
    </body></html>"""
    resp = client.post(
        "/api/v1/scraping/snapshot-and-scrape",
        json={"url": "https://www.audiovideo.lt/catalogsearch/result/?q=test", "html_content": listing_html, "product_id": 138, "force_refresh": True},
        headers=auth_headers,
    )
    assert resp.status_code == 422
    assert resp.json()["detail"]["code"] == "NOT_A_PRODUCT_PAGE"


def test_gallery_image_upgrade_replaces_150x150_jsonld_thumbnail(client, auth_headers):
    """Ensure full-size DOM gallery links upgrade 150x150 JSON-LD thumbnails and deduplicate by filename."""
    thumb_only_html = """<!DOCTYPE html><html><head>
      <script type="application/ld+json">{"@type":"Product","name":"Gallery Test Speaker","image":"https://www.audiovideo.lt/media/catalog/product/cache/1/small_image/150x150/abc/s/p/speaker1.jpg","offers":{"price":"99.00","priceCurrency":"EUR"}}</script>
    </head><body>
      <div class="product-view"><h1>Gallery Test Speaker</h1></div>
    </body></html>"""
    r1 = client.post(
        "/api/v1/scraping/snapshot-and-scrape",
        json={"url": "https://www.audiovideo.lt/gallery-test-speaker", "html_content": thumb_only_html, "force_refresh": True},
        headers=auth_headers,
    )
    assert r1.status_code == 200
    pid = r1.json()["data"]["product"]["id"]
    assert r1.json()["data"]["product"]["images"] == [
        "https://www.audiovideo.lt/media/catalog/product/cache/1/small_image/150x150/abc/s/p/speaker1.jpg"
    ]

    full_gallery_html = """<!DOCTYPE html><html><head>
      <script type="application/ld+json">{"@type":"Product","name":"Gallery Test Speaker","image":"https://www.audiovideo.lt/media/catalog/product/cache/1/small_image/150x150/abc/s/p/speaker1.jpg","offers":{"price":"99.00","priceCurrency":"EUR"}}</script>
    </head><body>
      <div class="product-view">
        <h1>Gallery Test Speaker</h1>
        <div class="product-img-box">
          <a href="https://www.audiovideo.lt/media/catalog/product/cache/1/image/800x800/abc/s/p/speaker1.jpg">
            <img src="https://www.audiovideo.lt/media/catalog/product/cache/1/image/500x500/abc/s/p/speaker1.jpg" />
          </a>
          <div class="more-views">
            <a href="https://www.audiovideo.lt/media/catalog/product/cache/1/image/800x800/abc/s/p/speaker2.jpg">
              <img src="https://www.audiovideo.lt/media/catalog/product/cache/1/thumbnail/65x65/abc/s/p/speaker2.jpg" />
            </a>
          </div>
        </div>
      </div>
    </body></html>"""
    r2 = client.post(
        "/api/v1/scraping/snapshot-and-scrape",
        json={"url": "https://www.audiovideo.lt/gallery-test-speaker", "html_content": full_gallery_html, "product_id": pid, "force_refresh": True},
        headers=auth_headers,
    )
    assert r2.status_code == 200
    imgs = r2.json()["data"]["product"]["images"]
    assert imgs == [
        "https://www.audiovideo.lt/media/catalog/product/cache/1/image/800x800/abc/s/p/speaker1.jpg",
        "https://www.audiovideo.lt/media/catalog/product/cache/1/image/800x800/abc/s/p/speaker2.jpg",
    ]


def test_extract_sku_ignores_pvm_vat_code_and_clears_bogus_sku(client, auth_headers):
    """Ensure PVM kodas LT355529917 in footer is never extracted as SKU, and bogus SKU is cleared on re-ingest."""
    html_with_vat_only = """<!DOCTYPE html><html><body>
      <div class="product-view"><h1>Test Speaker No SKU</h1><span class="price">49,00 €</span></div>
      <footer><div class="std"><p>PVM kodas: LT355529917</p></div></footer>
    </body></html>"""
    r1 = client.post(
        "/api/v1/scraping/snapshot-and-scrape",
        json={"url": "https://www.audiovideo.lt/test-speaker-no-sku", "html_content": html_with_vat_only, "force_refresh": True},
        headers=auth_headers,
    )
    assert r1.status_code == 200
    assert r1.json()["data"]["product"]["sku"] is None
    assert r1.json()["data"]["product"]["specifications"] == []

    html_with_real_sku = """<!DOCTYPE html><html><body>
      <div class="product-view">
        <h1>Test Speaker With SKU</h1>
        <span class="price">59,00 €</span>
        <p>Prekės kodas: BH-SP25HT</p>
      </div>
      <footer><p>PVM kodas: LT355529917</p></footer>
    </body></html>"""
    r2 = client.post(
        "/api/v1/scraping/snapshot-and-scrape",
        json={"url": "https://www.audiovideo.lt/test-speaker-with-sku", "html_content": html_with_real_sku, "force_refresh": True},
        headers=auth_headers,
    )
    assert r2.status_code == 200
    assert r2.json()["data"]["product"]["sku"] == "BH-SP25HT"


def test_force_refresh_replaces_longer_wrong_description_and_stale_specs(client, auth_headers):
    """When force_refresh=True with product_id, a shorter real description and new specs replace wrong earlier ones."""
    wrong_html = """<!DOCTYPE html><html><body>
      <div class="product-view">
        <h1>Silent Coat Noise Isolator 4</h1>
        <span class="price">5,55 €</span>
        <div class="std">
          <p>Noise Protection PROFI Vibrofiltr 2mm very long wrong description that is much longer than the real product description and includes unrelated details about another mat.</p>
        </div>
        <table id="product-attribute-specs-table" class="data-table attribute-specs">
          <tr><th>Gamintojas</th><td>Vibrofiltr</td></tr>
          <tr><th>Wrong Spec</th><td>999 mm</td></tr>
        </table>
      </div>
    </body></html>"""
    r1 = client.post(
        "/api/v1/scraping/snapshot-and-scrape",
        json={"url": "https://www.audiovideo.lt/silent-coat-noise-isolator-4", "html_content": wrong_html, "force_refresh": True},
        headers=auth_headers,
    )
    assert r1.status_code == 200
    pid = r1.json()["data"]["product"]["id"]

    real_html = """<!DOCTYPE html><html><body>
      <div class="product-view">
        <h1>Silent Coat Noise Isolator 4</h1>
        <span class="price">5,55 €</span>
        <div class="std"><p>Silent Coat Noise Isolator 4 - 4 mm sheet.</p></div>
        <table id="product-attribute-specs-table" class="data-table attribute-specs">
          <tr><th>Gamintojas</th><td>Silent Coat</td></tr>
          <tr><th>Storis</th><td>4 mm</td></tr>
        </table>
      </div>
    </body></html>"""
    r2 = client.post(
        "/api/v1/scraping/snapshot-and-scrape",
        json={
            "url": "https://www.audiovideo.lt/silent-coat-noise-isolator-4",
            "html_content": real_html,
            "product_id": pid,
            "force_refresh": True,
        },
        headers=auth_headers,
    )
    assert r2.status_code == 200
    prod = r2.json()["data"]["product"]
    assert "Silent Coat Noise Isolator 4" in prod["description"]
    assert "Vibrofiltr" not in prod["description"]
    spec_map = {s["label"]: s["value"] for s in prod["specifications"]}
    assert spec_map == {"Gamintojas": "Silent Coat", "Storis": "4 mm"}
