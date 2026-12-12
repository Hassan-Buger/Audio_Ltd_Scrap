#!/usr/bin/env python3
"""
Automated Product Crawler & Ingestion Tool.

Crawls individual product detail pages from Audiovideo.lt and posts full HTML snapshots
(with description, specifications table, and gallery images) directly to the Railway API.
"""
import os
import sys
import time
import argparse
import zipfile
from pathlib import Path
from typing import List, Set
from urllib.parse import urljoin

import httpx
from bs4 import BeautifulSoup

DEFAULT_TARGETS = [
    "https://www.audiovideo.lt/automobiliu-garso-aparatura/garso-izoliacija?p=1",
    "https://www.audiovideo.lt/gamintojai/hertz",
    "https://www.audiovideo.lt/catalogsearch/result/?cat=0&q=audison",
    "https://www.audiovideo.lt/catalogsearch/result/?cat=0&q=bass+habit",
]

DEFAULT_API = os.getenv("API_URL", "https://audioltdscrap-production-540ccae2.up.railway.app")
DEFAULT_KEY = os.getenv("API_KEY", "")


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
            # Skip & optionally delete dummy placeholder entries (e.g. nerandate-norimos-prekes)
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
            # Exclude search, cart, and non-product URLs
            if not any(x in full for x in ["checkout", "cart", "catalogsearch", "?dir=", "?order="]):
                links.add(full)
    return sorted(list(links))


def push_snapshot_to_api(api_url: str, api_key: str, product_url: str, html_content: str) -> List[str]:
    """Send product HTML snapshot to Railway API and return extracted image URLs."""
    endpoint = f"{api_url.rstrip('/')}/api/v1/scraping/snapshot-and-scrape"
    headers = {
        "X-API-Key": api_key,
        "Content-Type": "application/json"
    }
    payload = {
        "url": product_url,
        "html_content": html_content,
        "force_refresh": True
    }
    try:
        with httpx.Client(timeout=30.0) as client:
            resp = client.post(endpoint, json=payload, headers=headers)
            if resp.status_code == 200:
                data = resp.json().get("data", {})
                prod = data.get("product", {})
                imgs = prod.get("images") or []
                print(f"  [SUCCESS] Ingested: {prod.get('title', product_url)} | Specs: {prod.get('specifications_count', 0)} | Images: {prod.get('images_count', 0)}")
                return imgs
            else:
                print(f"  [ERROR {resp.status_code}] Failed for {product_url}: {resp.text[:150]}")
                return []
    except Exception as e:
        print(f"  [EXCEPTION] {product_url}: {e}")
        return []


def upload_product_images(context, api_url: str, api_key: str, image_urls: List[str]) -> int:
    """Download product images via the active browser context and upload them to /api/v1/media/upload."""
    uploaded = 0
    upload_endpoint = f"{api_url.rstrip('/')}/api/v1/media/upload"
    for img_url in image_urls:
        if "media/catalog/product/" not in img_url:
            continue
        rel_path = img_url.split("media/catalog/product/", 1)[1].lstrip("/")
        remote_url = f"https://www.audiovideo.lt/media/catalog/product/{rel_path}"
        try:
            img_resp = context.request.get(remote_url, timeout=15000)
            if img_resp.status == 200:
                img_bytes = img_resp.body()
                ctype = img_resp.headers.get("content-type", "image/jpeg")
                if len(img_bytes) > 100 and "text/html" not in ctype:
                    fname = Path(rel_path).name or "image.jpg"
                    with httpx.Client(timeout=30.0) as client:
                        up = client.post(
                            upload_endpoint,
                            headers={"X-API-Key": api_key},
                            data={"target_path": rel_path},
                            files={"file": (fname, img_bytes, ctype)},
                        )
                    if up.status_code == 200:
                        uploaded += 1
                    else:
                        print(f"  [MEDIA WARN {up.status_code}] {rel_path}: {up.text[:100]}")
            else:
                print(f"  [MEDIA BLOCKED {img_resp.status}] {rel_path}")
        except Exception as e:
            print(f"  [MEDIA EXCEPTION] {rel_path}: {e}")
    return uploaded


def ingest_local_directory(local_dir: str, api_url: str, api_key: str):
    """Ingest manually saved .html files (and matching local images) from a folder to Railway."""
    import re
    import mimetypes

    root = Path(local_dir)
    html_files = sorted(list(root.glob("*.html")) + list(root.glob("*.htm")))
    print(f"Found {len(html_files)} HTML files in {root}")
    upload_endpoint = f"{api_url.rstrip('/')}/api/v1/media/upload"

    # Build a lookup map of local image files inside *_files/ folders
    local_images = {}
    for img_path in root.rglob("*"):
        if img_path.is_file() and img_path.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp", ".gif"}:
            local_images[img_path.name.lower()] = img_path

    for idx, hf in enumerate(html_files, 1):
        html = hf.read_text(encoding="utf-8", errors="replace")
        m = re.search(r"<!--\s*saved from url=\(\d+\)(https?://[^\s>]+)\s*-->", html[:2048], re.IGNORECASE)
        soup = BeautifulSoup(html, "lxml")
        can = soup.find("link", rel=lambda r: r and "canonical" in r)
        purl = (m.group(1).strip() if m else None) or (can["href"].strip() if can and can.get("href") else f"https://www.audiovideo.lt/{hf.stem}")
        print(f"[{idx}/{len(html_files)}] Uploading {hf.name} -> {purl}")
        imgs = push_snapshot_to_api(api_url, api_key, purl, html)
        for img_url in imgs:
            if "media/catalog/product/" not in img_url:
                continue
            rel_path = img_url.split("media/catalog/product/", 1)[1].lstrip("/")
            local_match = local_images.get(Path(rel_path).name.lower())
            if local_match and local_match.exists():
                ctype, _ = mimetypes.guess_type(str(local_match))
                with httpx.Client(timeout=30.0) as client:
                    up = client.post(
                        upload_endpoint,
                        headers={"X-API-Key": api_key},
                        data={"target_path": rel_path},
                        files={"file": (local_match.name, local_match.read_bytes(), ctype or "image/jpeg")},
                    )
                if up.status_code == 200:
                    print(f"  [MEDIA] Uploaded local image {rel_path}")


def crawl_with_playwright(product_urls: List[str], api_url: str, api_key: str, output_zip: str = None):
    """Crawl product URLs using a persistent local Chrome profile and ingest HTML + real images into Railway API."""
    from playwright.sync_api import sync_playwright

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
                page.goto(purl, wait_until="domcontentloaded", timeout=30000)
                time.sleep(1.5)
                html = page.content()

                # If a human verification gate is shown, let the operator complete it in the visible browser
                if any(m in html for m in ("Just a moment...", "Luktelėkite...", "challenges.cloudflare.com")):
                    input("  [ACTION REQUIRED] Complete the browser verification in Chrome, then press Enter to continue...")
                    time.sleep(1.0)
                    html = page.content()

                if zf:
                    fname = f"product_{idx}.html"
                    zf.writestr(fname, html)
                    print(f"  Saved to archive as {fname}")

                if api_key:
                    imgs = push_snapshot_to_api(api_url, api_key, purl, html)
                    if imgs:
                        up_count = upload_product_images(context, api_url, api_key, imgs)
                        print(f"  [MEDIA] Uploaded {up_count}/{len(imgs)} real images to Railway")
                time.sleep(0.8)
            except Exception as e:
                print(f"  Failed loading {purl}: {e}")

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
    parser.add_argument("--from-api", action="store_true", help="Fetch incomplete product URLs directly from the API and clean up dummy products")
    parser.add_argument("--local-dir", help="Upload manually saved .html files and local images from a folder")
    parser.add_argument("--api-url", default=DEFAULT_API, help="Base URL of Railway API")
    parser.add_argument("--api-key", default=DEFAULT_KEY, help="Operator API key")
    parser.add_argument("--zip-output", default="products_batch.zip", help="Zip file to save HTML snapshots into")
    args = parser.parse_args()

    if args.local_dir:
        ingest_local_directory(args.local_dir, args.api_url, args.api_key)
        return

    urls = []
    if args.from_api:
        urls = fetch_incomplete_urls_from_api(args.api_url, args.api_key)
        print(f"Fetched {len(urls)} incomplete product URLs from {args.api_url}")
    elif args.category_file:
        p = Path(args.category_file)
        if p.exists():
            html = p.read_text(encoding="utf-8", errors="replace")
            urls = extract_product_links_from_category(html, "https://www.audiovideo.lt/")
            print(f"Extracted {len(urls)} product URLs from {p}")

    if not urls:
        print("No product URLs found. Provide --from-api, --category-file, or --local-dir")
        return

    crawl_with_playwright(urls, args.api_url, args.api_key, args.zip_output)


if __name__ == "__main__":
    main()
