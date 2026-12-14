"""Unit tests for hardened scrape_category_products.py helpers."""
import sys
from pathlib import Path

# Make scripts importable
sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent / "scripts"))

import scrape_category_products as scp


def test_is_cloudflare_challenge_detects_verification():
    assert scp.is_cloudflare_challenge("<html><body><h1>Performing security verification</h1></body></html>")
    assert scp.is_cloudflare_challenge("<title>Just a moment...</title>")
    assert not scp.is_cloudflare_challenge("<html><body><div class='product-view'>BOOM 10</div></body></html>")


def test_is_404_page():
    assert scp.is_404_page("<html></html>", status_code=404)
    assert scp.is_404_page("<html><head><title>404 Not Found</title></head></html>", status_code=200)
    assert scp.is_404_page("<html><body>Puslapis nerastas</body></html>", status_code=200)
    assert not scp.is_404_page("<html><body><div class='product-view'>BOOM 10</div></body></html>", status_code=200)


def test_has_product_markers():
    assert scp.has_product_markers("<html><body><div class='product-view'><h1>BOOM 10</h1></div></body></html>")
    assert not scp.has_product_markers("<html><body>Performing security verification</body></html>")
    assert not scp.has_product_markers("<html><body>404 Not Found</body></html>")


def test_is_valid_image_bytes():
    valid_jpeg = b"\xff\xd8\xff\xe0" + (b"\x00" * 300)
    valid_png = b"\x89PNG\r\n\x1a\n" + (b"\x00" * 300)
    svg_placeholder = b"<svg xmlns='http://www.w3.org/2000/svg'></svg>" + (b" " * 300)
    html_block = b"<!DOCTYPE html><html>Just a moment...</html>" + (b" " * 300)

    assert scp.is_valid_image_bytes(valid_jpeg, "image/jpeg")
    assert scp.is_valid_image_bytes(valid_png, "image/png")
    assert not scp.is_valid_image_bytes(svg_placeholder, "image/svg+xml")
    assert not scp.is_valid_image_bytes(svg_placeholder, "image/jpeg")
    assert not scp.is_valid_image_bytes(html_block, "text/html")


def test_progress_log_roundtrip(tmp_path):
    pfile = tmp_path / "crawl_progress.json"
    prog = {}
    scp.record_status(prog, pfile, "https://www.audiovideo.lt/item-1", "success", "ok")
    scp.record_status(prog, pfile, "https://www.audiovideo.lt/item-2", "404", "missing")
    loaded = scp.load_progress(pfile)
    assert loaded["https://www.audiovideo.lt/item-1"]["status"] == "success"
    assert loaded["https://www.audiovideo.lt/item-2"]["status"] == "404"
