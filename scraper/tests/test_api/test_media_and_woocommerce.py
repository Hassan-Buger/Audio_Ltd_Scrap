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
