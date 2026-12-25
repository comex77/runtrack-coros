# `coros-runtrack-sync` Cloudflare Worker

Pulls your friend's **COROS** runs, HR zones, km splits (`.FIT` + Intervals.icu fallback), sleep, resting HR, HRV, and CTL/ATL/TSB automatically via **Intervals.icu** — 100% free tier.

## 1. Connect COROS → Intervals.icu (2 minutes, one-time)
1. Create a free account at [intervals.icu](https://intervals.icu).
2. Go to **Settings → Connections → COROS** and link the COROS account.
   - Completed runs, sleep, resting HR, and HRV sync automatically after every run and morning sync.
3. Scroll down to **Developer Settings** on [intervals.icu/settings](https://intervals.icu/settings):
   - Copy the **API Key**.
   - Note the **Athlete ID** (looks like `i123456`, or leave default `0`).

## 2. Deploy this Worker (Automated via GitHub or Dashboard)
### Option A — Cloudflare Dashboard auto-deploy (easiest)
1. Cloudflare Dashboard → **Workers & Pages → Create → Import a repository**.
2. Select your GitHub repo.
3. Set **Root directory** to `worker` and **Deploy command** to `npx wrangler deploy`.
4. Go to **Settings → Variables and Secrets** and add:
   - `INTERVALS_API_KEY` *(Secret)* — the Intervals.icu API key.
   - `ADMIN_PIN` *(Secret, optional)* — passphrase to unlock edit mode in the app.
   - `INTERVALS_ATHLETE_ID` *(Plaintext, optional)* — e.g. `i123456` (defaults to `0`).
5. *(Optional for cross-device sync)* Create a free KV namespace named `coros-runtrack-kv` and bind it under **Settings → Bindings → KV Namespace** with variable name `COROS_RUNTRACK_KV`.

### Option B — Fully automated GitHub Actions deploy
This repo includes `.github/workflows/deploy-worker.yml`. Add these GitHub repo secrets:
- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`
Every push to `main` touching `worker/**` will automatically deploy the Worker!

## 3. Test your Worker
Open:
```
https://your-worker.workers.dev/health
https://your-worker.workers.dev/?debug=1
```
Then paste `https://your-worker.workers.dev` into the app's **Settings → Sync Source**.
