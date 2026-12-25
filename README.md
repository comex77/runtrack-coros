# Maru Running Tracker

A **clean, simple running tracker** inspired by `runtrackiwe`, built specifically for **COROS** watches with zero monthly subscriptions.

- **Auto-Sync:** COROS → **Intervals.icu** (free) → **Cloudflare Worker** (`.FIT` split decoder + HR zones + sleep/RHR/HRV + optional KV cloud sync)
- **Clean Athletic Light/Dark UI:** 4 focused tabs (`Overview`, `Schedule`, `Recovery`, `Settings`)
- **Two-Stage Training Plan (Auto-Switching, Mon–Sat, Sun Rest):**
  1. **Phase 1 — 8-Week Sub 45 10K** (`4:29/km` goal pace, starts **1 Jan 2027**) — alternating 5/6 days/week, speedwork every **Tue & Thu**
  2. **Phase 2 — 12-Week Sub 1:40 Half Marathon** (`4:44/km` goal pace) — alternating 5/6 days/week, speedwork every **Tue & Thu**, unlocks automatically after Week 8 or a Sub-45 10K!
- **Read-Only Share Links:** Append `?view=1` for view-only mode.
- **Demo Mode Included:** Works right away on realistic sample data before connecting the Worker.

## Architecture

```mermaid
flowchart LR
    W["COROS Watch"] -->|"Auto Sync"| I["Intervals.icu\n(Free Bridge)"]
    I -->|"Open REST API +\n.FIT Files"| CF["Cloudflare Worker\n(worker/index.js)"]
    CF <-->|"Shoes, Notes,\nPhase State"| KV["Cloudflare KV\n(Optional)"]
    CF -->|"JSON Payload"| APP["RunTrack COROS PWA\n(GitHub Pages / Cloudflare)"]
    CF -->|"JSON Payload"| WID["iOS Scriptable Widget"]
```

## Quick Setup (100% Automated, \$0/month)

1. **Link COROS to Intervals.icu (2 min):**
   - Sign up free at [intervals.icu](https://intervals.icu).
   - **Settings → Connections → COROS** → Authorize.
   - **Settings → Developer Settings** → copy your **API Key**.

2. **Deploy the Worker (`worker/`):**
   - Either connect this repo in Cloudflare Dashboard (**Root directory:** `worker`, **Deploy command:** `npx wrangler deploy`), **or** add `CLOUDFLARE_API_TOKEN` & `CLOUDFLARE_ACCOUNT_ID` to GitHub repo secrets to auto-deploy via `.github/workflows/deploy-worker.yml`.
   - In Cloudflare Worker **Settings → Variables and Secrets**, add:
     - `INTERVALS_API_KEY` *(Secret)*
     - `ADMIN_PIN` *(Secret, optional)*
     - `INTERVALS_ATHLETE_ID` *(Optional, defaults to `0`)*
   - *(Optional)* Bind the free `coros-runtrack-kv` KV namespace as `COROS_RUNTRACK_KV` for cross-device sync of shoes, notes, and phase status.

3. **Enable GitHub Pages (Frontend):**
   - Repo **Settings → Pages → Source: GitHub Actions**.
   - `.github/workflows/deploy-pages.yml` automatically deploys the PWA on every push.

4. **Connect the App:**
   - Open the live site → **Settings → Cloudflare Worker URL** → paste your Worker URL → **Save & Sync Now**.

## Files

| Path | Purpose |
| :--- | :--- |
| `index.html` | Single-file minimal Light/Dark PWA (zero build step) |
| `manifest.json` / `icon.svg` | Installable PWA metadata & icon |
| `worker/index.js` | Cloudflare Worker (Intervals.icu API, `.FIT` lap decoder, wellness, KV sync) |
| `worker/wrangler.toml` | Cloudflare Wrangler configuration |
| `widget/RunTrackCorosWidget.js` | Optional Scriptable iPhone Home Screen widget |
| `.github/workflows/` | Automated GitHub Pages & Cloudflare Worker deployment |
