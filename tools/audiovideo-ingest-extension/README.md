# Audiovideo.lt Product Ingest (Unpacked Chrome Extension)

Runs inside your **normal Google Chrome** session so Audiovideo.lt loads normally without Playwright automation flags, captures exact product HTML (`document.documentElement.outerHTML`), uploads snapshots to Railway, and downloads + verifies real JPEG/PNG gallery images.

## How to Load in Chrome
1. Open Chrome and go to `chrome://extensions`.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select:
   ```text
   d:\soundsss\Liu_Audio_Scraper\tools\audiovideo-ingest-extension
   ```
4. Pin the **Audiovideo.lt Product Ingest** icon to your toolbar.

## Recommended 2-Step Run
1. **Controlled 3-Product Test**:
   - Open the extension popup, paste your Railway `X-API-Key` (stored only in `chrome.storage.local`), keep **Limit = 3**, and keep **Include BOOM 10 (ID 2) & BOOM 10L (ID 5) raw reruns** checked.
   - Click **Start**.
   - If Cloudflare asks for human verification in the dedicated tab, complete it manually and click **Resume**.
   - Verify on Railway that `total_products` stays `142`, no duplicates were created, descriptions/specs populated, and `/media/catalog/product/...` serves `image/jpeg` or `image/png`.
2. **Full Run**:
   - Set **Limit = 0** (all remaining incomplete products) and click **Resume**.
