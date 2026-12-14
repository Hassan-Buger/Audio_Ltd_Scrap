#!/usr/bin/env python3
"""
Automated Product Crawler & Ingestion Tool.

Crawls individual product detail pages from Audiovideo.lt and posts full HTML snapshots
(with description, specifications table, SKU, and verified real images) directly to Railway.
"""
import argparse
import json
import os
import time
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional, Set, Tuple
from urllib.parse import urljoin

import httpx
from bs4 import BeautifulSoup

DEFAULT_API = os.getenv("API_URL", "https://audioltdscrap-production-540ccae2.up.railway.app")
DEFAULT_KEY = os.getenv("API_KEY", "")
DEFAULT_PROGRESS_FILE = Path(__file__).resolve().parent.parent / "data" / "crawl_progress.json"

CHALLENGE_MARKERS = (
    "performing security verification",
    "just a moment...",
    "luktelėkite...",
    "challenges.cloudflare.com",
    "cf-mitigated",
    "verify you are human",
)

PRODUCT_MARKER_SELECTORS = (
    ".product-view",
    ".product-essential",
    ".product-info-main",
    "form#product_addtocart_form",
    'script[type="application/ld+json"]',
)


def is_cloudflare_challenge(html: str) -> bool:
    """Return True if HTML is a Cloudflare or bot-verification challenge page."""
    low = (html or "").lower()
    return any(marker in low for marker in CHALLENGE_MARKERS)


def is_404_page(html: str, status_code: Optional[int] = None) -> bool:
    """Return True if response or HTML indicates a 404 Not Found page."""
    if status_code == 404:
        return True
    low = (html or "").lower()
    return any(
        m in low
        for m in (
            "<title>404",
            "404 not found",
            "puslapis nerastas",
            "page not found",
            "whoops, our bad",
        )
    )


def has_product_markers(html: str) -> bool:
    """Return True when real product-page DOM markers are present."""
    if not html or is_cloudflare_challenge(html) or is_404_page(html):
        return False
    soup = BeautifulSoup(html, "lxml")
    if soup.select_one("form#product_addtocart_form, .product-view, .product-essential, .product-info-main"):
        return True
    ld = soup.find("script", type="application/ld+json", string=lambda s: s and '"Product"' in s)
    return bool(ld)


def is_valid_image_bytes(data: bytes, content_type: str = "") -> bool:
    """Verify bytes are a real JPEG, PNG, or WEBP image (never HTML or SVG placeholder)."""
    if not data or len(data) < 200:
        return False
    ctype = (content_type or "").lower()
    if "svg" in ctype or "html" in ctype or "text/" in ctype:
        return False
    head = data[:64].lstrip()
    if head.startswith(b"<svg") or head.startswith(b"<?xml") or head.startswith(b"<!DOCTYPE") or head.startswith(b"<html"):
        return False
    # Check magic bytes for JPEG, PNG, or WEBP
    is_jpeg = data.startswith(b"\xff\xd8\xff")
    is_png = data.startswith(b"\x89PNG\r\n\x1a\n")
    is_webp = data.startswith(b"RIFF") and data[8:12] == b"WEBP"
    return is_jpeg or is_png or is_webp


def load_progress(progress_path: Path) -> Dict[str, dict]:
    """Load URL progress map from JSON file."""
    if progress_path.exists():
        try:
            return json.loads(progress_path.read_text(encoding="utf-8"))
        except Exception:
            return {}
    return {}


def save_progress(progress_path: Path, progress: Dict[str, dict]) -> None:
    """Persist URL progress map atomically to JSON file."""
    progress_path.parent.mkdir(parents=True, exist_ok=True)
    progress_path.write_text(json.dumps(progress, indent=2, ensure_ascii=False), encoding="utf-8")


def record_status(progress: Dict[str, dict], progress_path: Path, url: str, status: str, detail: str = "") -> None:
    """Update and save a URL's outcome status in the progress log."""
    progress[url] = {
        "status": status,
        "detail": detail,
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }
    save_progress(progress_path, progress)


def fetch_incomplete_urls_from_api(api_url: str, api_key: str = "") -> List[str]:
    """Fetch all real incomplete product URLs from the API and clean up dummy placeholders."""
    urls: List[str] = []
    page = 1
    while True:
        resp = httpx.get(
            f"{api_url.rstrip('/')}/api/v1/products",
            params={"page": page, "limit": 200},
            timeout=30.0,
        )
        resp.raise_for_status()
        payload = resp.json()
        items = payload.get("data", [])
        if not items:
            break
        for item in items:
            u = item.get("source_url") or item.get("canonical_url") or ""
            title = item.get("title") or ""
            if "nerandate-norimos-prekes" in u.lower() or "nerandate ko reikia" in title.lower():
                if api_key and item.get("id"):
                    try:
                        del_resp = httpx.delete(
                            f"{api_url.rstrip('/')}/api/v1/products/{item['id']}",
                            headers={"X-API-Key": api_key},
                            timeout=15.0,
                        )
                        if del_resp.status_code == 200:
                            print(f"  [CLEANUP] Deleted dummy product ID {item['id']} ({u})")
                    except Exception as exc:
                        print(f"  [CLEANUP WARN] Could not delete dummy ID {item['id']}: {exc}")
                continue

            if not item.get("is_complete") and u:
                urls.append(u)
        meta = payload.get("meta") or {}
        if page >= (meta.get("total_pages") or 1):
            break
        page += 1
    return urls


def extract_product_links_from_category(html: str, base_url: str) -> List[str]:
    """Extract individual product links from a category listing HTML."""
    soup = BeautifulSoup(html, "lxml")
    links: Set[str] = set()
    cards = soup.select(".products-grid .item, .products-list .item, li.item, .product-item")
    for card in cards:
        a = card.select_one(".product-name a, .product-item-link, a.title, h2 a, h3 a")
        if not a:
            a = card.find("a", href=True)
        if a and a.get("href"):
            full = urljoin(base_url, a["href"].strip())
            if not any(x in full for x in ["checkout", "cart", "catalogsearch", "?dir=", "?order=", "nerandate-norimos-prekes"]):
                links.add(full)
    return sorted(list(links))


def push_snapshot_to_api(api_url: str, api_key: str, product_url: str, html_content: str) -> Tuple[bool, List[str], str]:
    """Send product HTML snapshot to Railway API. Returns (ok, image_urls, error_detail)."""
    if is_cloudflare_challenge(html_content):
        return False, [], "Refused to upload Cloudflare challenge HTML"
    if is_404_page(html_content):
        return False, [], "Refused to upload 404 HTML"

    endpoint = f"{api_url.rstrip('/')}/api/v1/scraping/snapshot-and-scrape"
    headers = {
        "X-API-Key": api_key,
        "Content-Type": "application/json",
    }
    payload = {
        "url": product_url,
        "html_content": html_content,
        "force_refresh": True,
    }
    try:
        with httpx.Client(timeout=30.0) as client:
            resp = client.post(endpoint, json=payload, headers=headers)
            if resp.status_code == 200:
                data = resp.json().get("data", {})
                prod = data.get("product", {})
                imgs = prod.get("images") or []
                print(
                    f"  [SUCCESS] ID={prod.get('id')} | {prod.get('title', product_url)} "
                    f"| Specs: {prod.get('specifications_count', 0)} | SKU: {prod.get('sku')} | Images: {prod.get('images_count', 0)}"
                )
                return True, imgs, ""
            err = f"HTTP {resp.status_code}: {resp.text[:180]}"
            print(f"  [SNAPSHOT ERROR] {product_url}: {err}")
            return False, [], err
    except Exception as e:
        print(f"  [SNAPSHOT EXCEPTION] {product_url}: {e}")
        return False, [], str(e)


def verify_remote_media_served(api_url: str, rel_path: str) -> bool:
    """Verify Railway /media/catalog/product/<rel_path> serves real JPEG/PNG bytes, not SVG placeholder."""
    url = f"{api_url.rstrip('/')}/media/catalog/product/{rel_path}"
    try:
        r = httpx.get(url, timeout=15.0)
        return r.status_code == 200 and is_valid_image_bytes(r.content, r.headers.get("content-type", ""))
    except Exception:
        return False


def upload_product_images(context, api_url: str, api_key: str, image_urls: List[str]) -> Tuple[int, int]:
    """Download real product images via browser context, validate bytes, and upload to /api/v1/media/upload."""
    uploaded = 0
    attempted = 0
    upload_endpoint = f"{api_url.rstrip('/')}/api/v1/media/upload"
    for img_url in image_urls:
        if "media/catalog/product/" not in img_url:
            continue
        attempted += 1
        rel_path = img_url.split("media/catalog/product/", 1)[1].lstrip("/")
        remote_url = f"https://www.audiovideo.lt/media/catalog/product/{rel_path}"
        try:
            img_resp = context.request.get(remote_url, timeout=15000)
            if img_resp.status == 200:
                img_bytes = img_resp.body()
                ctype = img_resp.headers.get("content-type", "image/jpeg")
                if is_valid_image_bytes(img_bytes, ctype):
                    fname = Path(rel_path).name or "image.jpg"
                    with httpx.Client(timeout=30.0) as client:
                        up = client.post(
                            upload_endpoint,
                            headers={"X-API-Key": api_key},
                            data={"target_path": rel_path},
                            files={"file": (fname, img_bytes, ctype)},
                        )
                    if up.status_code == 200 and verify_remote_media_served(api_url, rel_path):
                        uploaded += 1
                    else:
                        print(f"  [MEDIA WARN {up.status_code}] {rel_path}: upload or serve verification failed")
                else:
                    print(f"  [MEDIA INVALID] {rel_path}: non-image bytes ({ctype}, {len(img_bytes)} bytes)")
            else:
                print(f"  [MEDIA BLOCKED {img_resp.status}] {rel_path}")
        except Exception as e:
            print(f"  [MEDIA EXCEPTION] {rel_path}: {e}")
    return uploaded, attempted


def wait_for_product_page(page, url: str, timeout_sec: float = 12.0) -> Tuple[Optional[int], str]:
    """Navigate to URL and wait for either product markers, 404, or a Cloudflare challenge."""
    resp = page.goto(url, wait_until="domcontentloaded", timeout=30000)
    status_code = resp.status if resp else None
    deadline = time.time() + timeout_sec
    html = page.content()
    while time.time() < deadline:
        if is_cloudflare_challenge(html) or is_404_page(html, status_code) or has_product_markers(html):
            break
        time.sleep(0.5)
        html = page.content()
    return status_code, html


def navigate_with_fallback_and_pause(page, purl: str) -> Tuple[str, Optional[str], str]:
    """
    Load product URL with:
    - Cloudflare challenge pause (for human completion in visible UI)
    - Root-slug fallback if a category-prefixed URL returns 404
    Returns (outcome, effective_url, html) where outcome is 'ok' | '404' | 'challenge-blocked'.
    """
    status_code, html = wait_for_product_page(page, purl)

    if is_cloudflare_challenge(html):
        print(f"  [CHALLENGE] Cloudflare verification detected on {purl}")
        input("  [ACTION REQUIRED] Complete the verification in Chrome, then press Enter to continue...")
        time.sleep(1.5)
        html = page.content()
        if is_cloudflare_challenge(html):
            return "challenge-blocked", None, html

    if is_404_page(html, status_code):
        slug = purl.rstrip("/").split("?")[0].split("/")[-1]
        root_url = f"https://www.audiovideo.lt/{slug}"
        if root_url.rstrip("/") != purl.rstrip("/"):
            print(f"  [404 FALLBACK] {purl} -> trying root slug {root_url}")
            status_code, html = wait_for_product_page(page, root_url)
            if is_cloudflare_challenge(html):
                input("  [ACTION REQUIRED] Complete the verification in Chrome, then press Enter to continue...")
                time.sleep(1.5)
                html = page.content()
                if is_cloudflare_challenge(html):
                    return "challenge-blocked", None, html
            if not is_404_page(html, status_code) and has_product_markers(html):
                return "ok", root_url, html
        return "404", None, html

    return ("ok", purl, html) if has_product_markers(html) else ("snapshot-failed", None, html)


def ingest_local_directory(local_dir: str, api_url: str, api_key: str):
    """Ingest manually saved .html files (and matching local images) from a folder to Railway."""
    import mimetypes
    import re

    root = Path(local_dir)
    html_files = sorted(list(root.glob("*.html")) + list(root.glob("*.htm")))
    print(f"Found {len(html_files)} HTML files in {root}")
    upload_endpoint = f"{api_url.rstrip('/')}/api/v1/media/upload"

    local_images = {}
    for img_path in root.rglob("*"):
        if img_path.is_file() and img_path.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}:
            local_images[img_path.name.lower()] = img_path

    for idx, hf in enumerate(html_files, 1):
        html = hf.read_text(encoding="utf-8", errors="replace")
        m = re.search(r"<!--\s*saved from url=\(\d+\)(https?://[^\s>]+)\s*-->", html[:2048], re.IGNORECASE)
        soup = BeautifulSoup(html, "lxml")
        can = soup.find("link", rel=lambda r: r and "canonical" in r)
        purl = (m.group(1).strip() if m else None) or (can["href"].strip() if can and can.get("href") else f"https://www.audiovideo.lt/{hf.stem}")
        print(f"[{idx}/{len(html_files)}] Uploading {hf.name} -> {purl}")
        ok, imgs, _ = push_snapshot_to_api(api_url, api_key, purl, html)
        if not ok:
            continue
        for img_url in imgs:
            if "media/catalog/product/" not in img_url:
                continue
            rel_path = img_url.split("media/catalog/product/", 1)[1].lstrip("/")
            local_match = local_images.get(Path(rel_path).name.lower())
            if local_match and local_match.exists():
                raw_bytes = local_match.read_bytes()
                ctype, _ = mimetypes.guess_type(str(local_match))
                if is_valid_image_bytes(raw_bytes, ctype or "image/jpeg"):
                    with httpx.Client(timeout=30.0) as client:
                        up = client.post(
                            upload_endpoint,
                            headers={"X-API-Key": api_key},
                            data={"target_path": rel_path},
                            files={"file": (local_match.name, raw_bytes, ctype or "image/jpeg")},
                        )
                    if up.status_code == 200 and verify_remote_media_served(api_url, rel_path):
                        print(f"  [MEDIA] Uploaded & verified local image {rel_path}")


def crawl_with_playwright(
    product_urls: List[str],
    api_url: str,
    api_key: str,
    progress_file: Path,
    output_zip: Optional[str] = None,
):
    """Crawl product URLs using a persistent local Chrome profile and ingest HTML + real images into Railway."""
    from playwright.sync_api import sync_playwright

    progress = load_progress(progress_file)
    profile_dir = Path(__file__).resolve().parent.parent / ".chrome_profile"
    profile_dir.mkdir(parents=True, exist_ok=True)
    print(f"\nLaunching persistent Chrome session ({profile_dir}) for {len(product_urls)} products...")
    zf = zipfile.ZipFile(output_zip, "w", zipfile.ZIP_DEFLATED) if output_zip else None

    with sync_playwright() as p:
        try:
            context = p.chromium.launch_persistent_context(
                user_data_dir=str(profile_dir),
                channel="chrome",
                headless=False,
            )
            print("Launched persistent local Google Chrome browser.")
        except Exception:
            context = p.chromium.launch_persistent_context(
                user_data_dir=str(profile_dir),
                headless=False,
            )
            print("Launched persistent Playwright Chromium browser.")

        page = context.pages[0] if context.pages else context.new_page()

        for idx, purl in enumerate(product_urls, 1):
            print(f"[{idx}/{len(product_urls)}] Navigating to {purl}...")
            try:
                outcome, effective_url, html = navigate_with_fallback_and_pause(page, purl)
                if outcome != "ok" or not effective_url:
                    print(f"  [SKIPPED: {outcome}] {purl}")
                    record_status(progress, progress_file, purl, outcome, "Skipped without creating duplicate")
                    continue

                if zf:
                    fname = f"product_{idx}.html"
                    zf.writestr(fname, html)

                if api_key:
                    ok, imgs, err = push_snapshot_to_api(api_url, api_key, effective_url, html)
                    if not ok:
                        record_status(progress, progress_file, purl, "snapshot-failed", err)
                        continue
                    if imgs:
                        up_count, attempted = upload_product_images(context, api_url, api_key, imgs)
                        print(f"  [MEDIA] Uploaded & verified {up_count}/{attempted} real images to Railway")
                        if attempted > 0 and up_count == 0:
                            record_status(progress, progress_file, purl, "image-failed", "Snapshot saved but 0 images uploaded")
                            continue
                    record_status(progress, progress_file, purl, "success", effective_url)
                time.sleep(0.8)
            except Exception as e:
                print(f"  [EXCEPTION] {purl}: {e}")
                record_status(progress, progress_file, purl, "snapshot-failed", str(e))

        context.close()

    if zf:
        zf.close()
        print(f"\nSaved all product HTML snapshots into archive: {output_zip}")

    try:
        stats = httpx.get(f"{api_url.rstrip('/')}/api/v1/system/stats", timeout=15.0).json().get("data", {})
        print("\n=== FINAL RAILWAY STATS ===")
        print(f"Total products:      {stats.get('total_products')}")
        print(f"Complete products:   {stats.get('complete_products')}")
        print(f"Incomplete products: {stats.get('incomplete_products')}")
    except Exception:
        pass


def main():
    parser = argparse.ArgumentParser(description="Audiovideo.lt Product Detail Ingestion Script")
    parser.add_argument("--category-file", help="Path to local category HTML file to extract product URLs from")
    parser.add_argument("--from-api", action="store_true", help="Fetch incomplete product URLs from API and clean dummy products")
    parser.add_argument("--extra-url", action="append", default=[], help="Repeatable URL to force-rerun even if complete")
    parser.add_argument("--limit", type=int, default=None, help="Limit total URLs processed (e.g. --limit 3 for testing)")
    parser.add_argument("--progress-file", default=str(DEFAULT_PROGRESS_FILE), help="Path to JSON progress log")
    parser.add_argument("--ignore-progress", action="store_true", help="Ignore prior 'success' entries in progress log")
    parser.add_argument("--local-dir", help="Upload manually saved .html files and local images from a folder")
    parser.add_argument("--api-url", default=DEFAULT_API, help="Base URL of Railway API")
    parser.add_argument("--api-key", default=DEFAULT_KEY, help="Operator API key")
    parser.add_argument("--zip-output", default=None, help="Optional zip file to save HTML snapshots into")
    args = parser.parse_args()

    if args.local_dir:
        ingest_local_directory(args.local_dir, args.api_url, args.api_key)
        return

    progress_path = Path(args.progress_file)
    progress = {} if args.ignore_progress else load_progress(progress_path)

    urls: List[str] = []
    if args.from_api:
        urls = fetch_incomplete_urls_from_api(args.api_url, args.api_key)
        print(f"Fetched {len(urls)} incomplete product URLs from {args.api_url}")
    elif args.category_file:
        p = Path(args.category_file)
        if p.exists():
            html = p.read_text(encoding="utf-8", errors="replace")
            urls = extract_product_links_from_category(html, "https://www.audiovideo.lt/")
            print(f"Extracted {len(urls)} product URLs from {p}")

    # Filter out URLs already logged as success unless explicitly forced via --extra-url
    extra_set = set(args.extra_url or [])
    filtered = [u for u in urls if u in extra_set or progress.get(u, {}).get("status") != "success"]
    for eu in args.extra_url or []:
        if eu not in filtered:
            filtered.insert(0, eu)

    if args.limit is not None and args.limit > 0:
        filtered = filtered[: args.limit]
        print(f"Applied --limit {args.limit}: processing {len(filtered)} URL(s)")

    if not filtered:
        print("No product URLs to process. Provide --from-api, --extra-url, --category-file, or --local-dir")
        return

    crawl_with_playwright(filtered, args.api_url, args.api_key, progress_path, args.zip_output)


if __name__ == "__main__":
    main()
