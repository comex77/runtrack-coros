// Minimal iPhone Home Screen Widget for RunTrack COROS (Scriptable app)
// Paste your deployed Cloudflare Worker URL below:
const WORKER_URL = 'https://coros-runtrack-sync.syazwan-ghani.workers.dev';

async function loadData() {
  try {
    const req = new Request(WORKER_URL);
    req.timeoutInterval = 10;
    return await req.loadJSON();
  } catch {
    return null;
  }
}

const data = await loadData();
const w = new ListWidget();
w.backgroundColor = new Color('#0b0d11');
w.setPadding(14, 14, 14, 14);

const title = w.addText('MARU RUNNING TRACKER');
title.font = Font.boldSystemFont(10);
title.textColor = new Color('#38bdf8');
w.addSpacer(6);

if (data && data.ok) {
  const runs = data.runs || [];
  const latest = runs[0];
  const weekKm = runs
    .filter((r) => {
      const days = (Date.now() - Date.parse(r.date + 'T00:00:00Z')) / 86400000;
      return days >= 0 && days < 7;
    })
    .reduce((s, r) => s + Number(r.distance_km || 0), 0);

  const big = w.addText(`${weekKm.toFixed(1)} km`);
  big.font = Font.boldSystemFont(24);
  big.textColor = Color.white();

  const sub = w.addText('Last 7 days');
  sub.font = Font.systemFont(11);
  sub.textColor = new Color('#94a3b8');

  if (latest) {
    w.addSpacer(8);
    const l = w.addText(`${latest.distance_km} km · ${latest.date}`);
    l.font = Font.mediumMonospacedSystemFont(11);
    l.textColor = new Color('#cbd5e1');
  }
} else {
  const err = w.addText('Set WORKER_URL\nto sync COROS');
  err.font = Font.mediumSystemFont(12);
  err.textColor = new Color('#94a3b8');
}

if (config.runsInWidget) {
  Script.setWidget(w);
} else {
  await w.presentSmall();
}
Script.complete();
