// ============================================================================
// RunTrack COROS — Cloudflare Worker (Intervals.icu Bridge API)
// Syncs COROS watch runs, HR zones, km splits (.FIT + Intervals fallback),
// sleep, RHR, HRV, CTL/ATL/TSB, and YTD totals via Intervals.icu Open API.
// Also supports cross-device cloud sync via Cloudflare KV (COROS_RUNTRACK_KV / coros-runtrack-kv)
// and constant-time SHA-256 Admin PIN verification.
//
// Required Worker Secrets (Dashboard -> Settings -> Variables and Secrets):
//   INTERVALS_API_KEY     (from intervals.icu/settings -> Developer Settings)
//   ADMIN_PIN             (optional passphrase for edit mode)
//
// Optional Worker Vars:
//   INTERVALS_ATHLETE_ID  (defaults to "0" = owner of the API key)
//   PLAN_START_DATE       (YYYY-MM-DD, optional override for Phase 1 start)
//   TIMEZONE_OFFSET_HOURS (defaults to 8 for Asia/Kuala_Lumpur UTC+8)
// ============================================================================

const INTERVALS_BASE = 'https://intervals.icu/api/v1';
const CLOUD_STATE_KEY = 'coros_dashboard_state_v1';
const CLOUD_STATE_MAX_BYTES = 131072; // 128 KB
const FIT_CACHE_TTL_S = 30 * 24 * 60 * 60; // 30 days
const FIT_FETCH_LIMIT = 12; // Keeps subrequests comfortably below Cloudflare's 50 limit

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Pin',
  'Content-Type': 'application/json; charset=utf-8',
};

const fitMemoryCache = new Map();
const FIT_CACHE_MAX_ITEMS = 120;

// --- Timezone & Math Helpers ------------------------------------------------
function getTzOffsetMs(env) {
  const hours = Number(env?.TIMEZONE_OFFSET_HOURS ?? 8);
  return (Number.isFinite(hours) ? hours : 8) * 60 * 60 * 1000;
}

function getLocalDateObj(env, ms = Date.now()) {
  return new Date(ms + getTzOffsetMs(env));
}

function formatDate(d) {
  return d.toISOString().slice(0, 10);
}

function addDays(dateObj, days) {
  return new Date(dateObj.getTime() + days * 24 * 60 * 60 * 1000);
}

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normalizeCadence(raw) {
  const n = numOrNull(raw);
  if (!n || n <= 0) return null;
  return n < 110 ? Math.round(n * 2) : Math.round(n);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// --- Constant-Time Admin PIN Verification -----------------------------------
async function verifyPin(sent, expected) {
  if (!sent || !expected) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(sent)),
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
  ]);
  const ua = new Uint8Array(a);
  const ub = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < ua.length; i++) diff |= ua[i] ^ ub[i];
  return diff === 0;
}

// --- Intervals.icu API Auth & Fetch -----------------------------------------
function readIntervalsConfig(env) {
  const apiKey = (env.INTERVALS_API_KEY || '').trim();
  const athleteId = (env.INTERVALS_ATHLETE_ID || '0').trim() || '0';
  return { apiKey, athleteId };
}

function basicAuthHeader(apiKey) {
  return `Basic ${btoa(`API_KEY:${apiKey}`)}`;
}

async function icuGetJson(path, apiKey) {
  try {
    const res = await fetch(`${INTERVALS_BASE}${path}`, {
      method: 'GET',
      headers: {
        Authorization: basicAuthHeader(apiKey),
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      return { ok: false, status: res.status, data: null };
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { ok: true, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, data: null, error: String(err) };
  }
}

async function icuGetBytes(path, apiKey) {
  try {
    const res = await fetch(`${INTERVALS_BASE}${path}`, {
      method: 'GET',
      headers: {
        Authorization: basicAuthHeader(apiKey),
        Accept: 'application/octet-stream, application/gzip, application/zip, */*',
      },
    });
    if (!res.ok) return { ok: false, status: res.status, bytes: null };
    const buf = await res.arrayBuffer();
    return { ok: true, status: res.status, bytes: new Uint8Array(buf) };
  } catch (err) {
    return { ok: false, status: 0, bytes: null, error: String(err) };
  }
}

// --- Edge Cache for Decoded Splits ------------------------------------------
function fitCacheKey(id) {
  return new Request(`https://fit-cache.coros-sync.internal/v1/activity/${encodeURIComponent(id)}`, {
    method: 'GET',
  });
}

async function readCachedFit(id) {
  if (fitMemoryCache.has(id)) return fitMemoryCache.get(id);
  if (typeof caches !== 'undefined' && caches?.default) {
    try {
      const hit = await caches.default.match(fitCacheKey(id));
      if (hit) {
        const parsed = await hit.json();
        if (parsed && Array.isArray(parsed.splits)) {
          fitMemoryCache.set(id, parsed);
          return parsed;
        }
      }
    } catch {
      // Ignore cache read error
    }
  }
  return null;
}

function writeCachedFit(id, entry, ctx) {
  if (!id || !entry || !Array.isArray(entry.splits) || entry.splits.length === 0) return;
  if (fitMemoryCache.size >= FIT_CACHE_MAX_ITEMS) {
    const oldestKey = fitMemoryCache.keys().next().value;
    if (oldestKey !== undefined) fitMemoryCache.delete(oldestKey);
  }
  fitMemoryCache.set(id, entry);
  if (typeof caches !== 'undefined' && caches?.default) {
    try {
      const resp = new Response(JSON.stringify(entry), {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': `public, max-age=${FIT_CACHE_TTL_S}`,
        },
      });
      const putPromise = caches.default.put(fitCacheKey(id), resp).catch(() => {});
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(putPromise);
    } catch {
      // Ignore cache write error
    }
  }
}

// --- Zero-Dependency FIT / GZIP / ZIP Decoder -------------------------------
function isFitHeader(u8, offset = 0) {
  return (
    u8 &&
    u8.length >= offset + 12 &&
    u8[offset + 8] === 0x2e && // '.'
    u8[offset + 9] === 0x46 && // 'F'
    u8[offset + 10] === 0x49 && // 'I'
    u8[offset + 11] === 0x54    // 'T'
  );
}

async function maybeDecompressFit(u8) {
  if (!u8 || u8.length < 12) return null;
  if (isFitHeader(u8, 0)) return u8;

  // Handle GZIP (1f 8b)
  if (u8[0] === 0x1f && u8[1] === 0x8b && typeof DecompressionStream !== 'undefined') {
    try {
      const stream = new Response(u8).body.pipeThrough(new DecompressionStream('gzip'));
      const out = new Uint8Array(await new Response(stream).arrayBuffer());
      if (isFitHeader(out, 0)) return out;
    } catch {
      return null;
    }
  }
  return null;
}

function readFitUint(dv, u8, pos, size, le) {
  if (size === 1) return u8[pos] === 0xff ? null : u8[pos];
  if (size === 2) {
    const v = dv.getUint16(pos, le);
    return v === 0xffff ? null : v;
  }
  if (size === 4) {
    const v = dv.getUint32(pos, le);
    return v === 0xffffffff ? null : v;
  }
  return null;
}

function parseFitLaps(fitBytes) {
  if (!isFitHeader(fitBytes, 0)) return [];
  const dv = new DataView(fitBytes.buffer, fitBytes.byteOffset, fitBytes.byteLength);
  const rawLaps = [];
  let fileStart = 0;

  while (isFitHeader(fitBytes, fileStart)) {
    const headerSize = fitBytes[fileStart];
    if (headerSize < 12 || fileStart + headerSize > fitBytes.length) break;
    const dataSize = dv.getUint32(fileStart + 4, true);
    const dataEnd = Math.min(fitBytes.length, fileStart + headerSize + dataSize);
    let pos = fileStart + headerSize;
    const defs = new Map();

    while (pos < dataEnd) {
      const hdr = fitBytes[pos++];
      const isCompressedTs = (hdr & 0x80) !== 0;
      const isDef = !isCompressedTs && (hdr & 0x40) !== 0;

      if (isDef) {
        if (pos + 5 > dataEnd) break;
        const hasDev = (hdr & 0x20) !== 0;
        const localType = hdr & 0x0f;
        pos++; // reserved
        const le = fitBytes[pos++] === 0;
        const globalMsgNum = dv.getUint16(pos, le);
        pos += 2;
        const numFields = fitBytes[pos++];
        if (pos + numFields * 3 > dataEnd) break;

        const fields = [];
        let totalSize = 0;
        for (let i = 0; i < numFields; i++) {
          const id = fitBytes[pos++];
          const size = fitBytes[pos++];
          pos++; // baseType
          fields.push({ id, size });
          totalSize += size;
        }
        let devSize = 0;
        if (hasDev) {
          if (pos >= dataEnd) break;
          const numDev = fitBytes[pos++];
          if (pos + numDev * 3 > dataEnd) break;
          for (let i = 0; i < numDev; i++) {
            pos++;
            devSize += fitBytes[pos++];
            pos++;
          }
        }
        defs.set(localType, { globalMsgNum, le, fields, totalSize, devSize });
      } else {
        const localType = isCompressedTs ? (hdr >> 5) & 0x03 : hdr & 0x0f;
        const def = defs.get(localType);
        if (!def || pos + def.totalSize + def.devSize > dataEnd) break;

        if (def.globalMsgNum === 19) {
          const lap = {};
          let fp = pos;
          for (const f of def.fields) {
            if ([7, 8, 9, 13, 15, 16, 17, 21, 22, 110].includes(f.id)) {
              const val = readFitUint(dv, fitBytes, fp, f.size, def.le);
              if (val !== null) lap[f.id] = val;
            }
            fp += f.size;
          }
          rawLaps.push(lap);
        }
        pos += def.totalSize + def.devSize;
      }
    }
    fileStart = fileStart + headerSize + dataSize + 2;
  }

  return rawLaps
    .filter((l) => (l[9] || 0) > 0 && ((l[8] || l[7]) || 0) > 0)
    .map((l, idx) => {
      const distM = l[9] / 100;
      const durS = (l[8] ?? l[7]) / 1000;
      const speedMps =
        l[110] != null
          ? l[110] / 1000
          : l[13] != null
            ? l[13] / 1000
            : durS > 0
              ? distM / durS
              : 0;
      return {
        km: idx + 1,
        distance_km: Number((distM / 1000).toFixed(2)),
        duration_s: Math.round(durS),
        pace_sec: speedMps > 0 ? Math.round(1000 / speedMps) : null,
        avg_hr: l[15] != null ? Math.round(l[15]) : null,
        max_hr: l[16] != null ? Math.round(l[16]) : null,
        cadence: normalizeCadence(l[17]),
        elev_gain: l[21] != null ? Math.round(l[21]) : 0,
      };
    });
}

function mapIntervalsToSplits(intervals) {
  if (!Array.isArray(intervals) || intervals.length === 0) return [];
  return intervals
    .filter((iv) => Number(iv?.distance || 0) >= 150 && Number(iv?.moving_time || iv?.elapsed_time || 0) > 0)
    .map((iv, idx) => {
      const distM = Number(iv.distance || 0);
      const durS = Math.round(Number(iv.moving_time || iv.elapsed_time || 0));
      const speedMps = numOrNull(iv.average_speed) ?? (durS > 0 ? distM / durS : 0);
      return {
        km: idx + 1,
        distance_km: Number((distM / 1000).toFixed(2)),
        duration_s: durS,
        pace_sec: speedMps > 0 ? Math.round(1000 / speedMps) : null,
        avg_hr: numOrNull(iv.average_heartrate) ? Math.round(iv.average_heartrate) : null,
        max_hr: numOrNull(iv.max_heartrate) ? Math.round(iv.max_heartrate) : null,
        cadence: normalizeCadence(iv.average_cadence),
        elev_gain: Math.round(Number(iv.total_elevation_gain || 0)),
      };
    });
}

function computeCardiacDrift(splits) {
  const valid = splits.filter((s) => s.distance_km >= 0.3 && s.duration_s > 0 && s.avg_hr && s.pace_sec);
  if (valid.length < 2) return null;
  const mid = Math.floor(valid.length / 2);
  const calcEf = (arr) => {
    let dur = 0;
    let dist = 0;
    let hrSum = 0;
    for (const s of arr) {
      dur += s.duration_s;
      dist += s.distance_km * 1000;
      hrSum += s.avg_hr * s.duration_s;
    }
    if (!dur || !hrSum) return null;
    const speedMpm = (dist / dur) * 60;
    return speedMpm / (hrSum / dur);
  };
  const ef1 = calcEf(valid.slice(0, mid));
  const ef2 = calcEf(valid.slice(valid.length - mid));
  if (!ef1 || !ef2 || ef1 <= 0) return null;
  return Number((((ef1 - ef2) / ef1) * 100).toFixed(1));
}

// --- Activity & HR Zone Normalization ---------------------------------------
function isRunActivity(a) {
  const t = String(a?.type || a?.sport_type || '').toLowerCase();
  return t.includes('run') || t.includes('trail') || t.includes('jog') || t === 'virtualrun';
}

function normalizeHrZones(zoneTimes) {
  if (!Array.isArray(zoneTimes) || zoneTimes.length === 0) return null;
  const z1to5 = zoneTimes.slice(0, 5).map((v) => Math.max(0, Math.round(Number(v || 0))));
  while (z1to5.length < 5) z1to5.push(0);
  const z6Plus = zoneTimes.slice(5).reduce((s, v) => s + Math.max(0, Math.round(Number(v || 0))), 0);
  const secs = z6Plus > 0 ? [...z1to5, z6Plus] : z1to5;
  const total = secs.reduce((a, b) => a + b, 0);
  if (total <= 0) return null;
  return secs.map((s, i) => ({
    zone: i + 1,
    seconds: s,
    pct: Math.round((s / total) * 100),
  }));
}

function extractHrProfile(athleteData, runActivities, recovery) {
  const sportSettings = Array.isArray(athleteData?.sportSettings) ? athleteData.sportSettings : [];
  const runSetting =
    sportSettings.find((s) => Array.isArray(s?.types) && s.types.some((t) => String(t).toLowerCase() === 'run')) ||
    sportSettings[0] ||
    null;

  const latestWithZones = (runActivities || []).find((a) => Array.isArray(a?.icu_hr_zones) && a.icu_hr_zones.length >= 4);
  const rawUpper =
    (Array.isArray(runSetting?.hr_zones) && runSetting.hr_zones.length >= 4 ? runSetting.hr_zones : null) ||
    (Array.isArray(latestWithZones?.icu_hr_zones) ? latestWithZones.icu_hr_zones : null);
  const rawNames = Array.isArray(runSetting?.hr_zone_names) ? runSetting.hr_zone_names : [];

  const maxHr =
    numOrNull(runSetting?.max_hr) ||
    numOrNull(athleteData?.max_hr) ||
    numOrNull(latestWithZones?.max_heartrate) ||
    null;
  const lthr =
    numOrNull(runSetting?.lthr) ||
    numOrNull(athleteData?.lthr) ||
    numOrNull(latestWithZones?.lthr) ||
    null;
  const latestRhr = (recovery || []).find((d) => d.rhr != null)?.rhr ?? numOrNull(athleteData?.icu_resting_hr);

  const defaultNames = ['Recovery', 'Aerobic Endurance', 'Aerobic Power', 'Threshold', 'Anaerobic Endurance', 'Anaerobic Power'];
  let zones = null;
  if (rawUpper && rawUpper.length >= 4) {
    const clean = rawUpper.slice(0, 6).map((v) => Math.round(Number(v))).filter((v) => Number.isFinite(v) && v > 0);
    if (clean.length >= 4) {
      zones = clean.map((hi, idx) => {
        const prev = idx === 0 ? null : clean[idx - 1];
        const isLast = idx === clean.length - 1;
        return {
          zone: idx + 1,
          name: rawNames[idx] || defaultNames[idx] || `Zone ${idx + 1}`,
          min: prev ? prev + 1 : null,
          max: isLast && hi >= (maxHr || 220) ? null : hi,
        };
      });
    }
  }

  return {
    source: zones ? 'intervals.icu' : 'estimated',
    max_hr: maxHr ? Math.round(maxHr) : null,
    resting_hr: latestRhr ? Math.round(latestRhr) : null,
    lthr: lthr ? Math.round(lthr) : null,
    zones,
  };
}

function emptyPbs() {
  return {
    longest_run: null,
    fastest_1k: null,
    fastest_5k: null,
    fastest_10k: null,
    fastest_hm: null,
  };
}

function considerPb(pbs, rec) {
  if (!rec || !(rec.distance_km > 0)) return;
  const better = (cur, cand) => !cur || (cand.pace_sec && (!cur.pace_sec || cand.pace_sec < cur.pace_sec));
  if (!pbs.longest_run || rec.distance_km > pbs.longest_run.distance_km) {
    pbs.longest_run = rec;
  }
  const p = rec.pace_sec;
  if (!p || p < 150 || p > 900) return;
  if (rec.distance_km >= 0.95 && better(pbs.fastest_1k, rec)) {
    pbs.fastest_1k = { ...rec, est_time_s: Math.round(p) };
  }
  if (rec.distance_km >= 4.9 && better(pbs.fastest_5k, rec)) {
    pbs.fastest_5k = {
      ...rec,
      est_time_s: rec.distance_km <= 5.25 && rec.duration_s ? rec.duration_s : Math.round(p * 5),
    };
  }
  if (rec.distance_km >= 9.85 && better(pbs.fastest_10k, rec)) {
    pbs.fastest_10k = {
      ...rec,
      est_time_s: rec.distance_km <= 10.4 && rec.duration_s ? rec.duration_s : Math.round(p * 10),
    };
  }
  if (rec.distance_km >= 20.8 && better(pbs.fastest_hm, rec)) {
    pbs.fastest_hm = {
      ...rec,
      est_time_s: rec.distance_km <= 21.6 && rec.duration_s ? rec.duration_s : Math.round(p * 21.0975),
    };
  }
}

// --- Cloud State Sanitizer (Cloudflare KV) ----------------------------------
function sanitizeCloudState(raw) {
  if (!isPlainObject(raw)) return null;
  const out = { version: 1, updatedAt: Date.now() };
  const ts = Number(raw.updatedAt);
  if (Number.isFinite(ts) && ts > 0) out.updatedAt = Math.round(ts);

  if (typeof raw.athleteName === 'string') out.athleteName = raw.athleteName.slice(0, 48);
  if (typeof raw.activePhase === 'string' && ['10k', 'hm'].includes(raw.activePhase)) {
    out.activePhase = raw.activePhase;
  }
  if (typeof raw.phase1Start === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.phase1Start)) {
    out.phase1Start = raw.phase1Start;
  }
  if (typeof raw.phase2Start === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.phase2Start)) {
    out.phase2Start = raw.phase2Start;
  }
  if (typeof raw.autoSwitchPhase === 'boolean') out.autoSwitchPhase = raw.autoSwitchPhase;
  if (typeof raw.phase1CompletedAt === 'string' || raw.phase1CompletedAt === null) {
    out.phase1CompletedAt = raw.phase1CompletedAt;
  }

  const maxHr = numOrNull(raw.maxHr);
  if (maxHr !== null && maxHr >= 140 && maxHr <= 230) out.maxHr = Math.round(maxHr);
  const rhr = numOrNull(raw.restingHr);
  if (rhr !== null && rhr >= 30 && rhr <= 110) out.restingHr = Math.round(rhr);

  if (Array.isArray(raw.shoes)) {
    out.shoes = raw.shoes
      .filter((s) => isPlainObject(s) && typeof s.id === 'string' && s.id.trim())
      .slice(0, 20)
      .map((s) => ({
        id: String(s.id).slice(0, 48),
        name: String(s.name || 'Running Shoe').slice(0, 64),
        baseKm: Math.max(0, Number(s.baseKm || 0)),
        maxKm: Math.max(100, Math.round(Number(s.maxKm || 600))),
        retired: Boolean(s.retired),
      }));
  }
  if (isPlainObject(raw.runShoes)) {
    out.runShoes = Object.fromEntries(
      Object.entries(raw.runShoes)
        .slice(0, 300)
        .map(([k, v]) => [String(k).slice(0, 64), String(v).slice(0, 48)])
    );
  }
  if (isPlainObject(raw.runNotes)) {
    out.runNotes = Object.fromEntries(
      Object.entries(raw.runNotes)
        .slice(0, 300)
        .map(([k, v]) => [String(k).slice(0, 64), String(v).slice(0, 500)])
    );
  }
  if (isPlainObject(raw.dayStatus)) {
    out.dayStatus = Object.fromEntries(
      Object.entries(raw.dayStatus)
        .slice(0, 200)
        .map(([k, v]) => [String(k).slice(0, 20), String(v).slice(0, 16)])
    );
  }
  return out;
}

// --- Main Worker Handler ----------------------------------------------------
export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const kv = env.COROS_RUNTRACK_KV || env['coros-runtrack-kv'] || env.RUNTRACK_KV || null;
    const expectedPin = (env.ADMIN_PIN || '').trim();

    // 1. Health check
    if (path === '/health') {
      return new Response(
        JSON.stringify({
          ok: true,
          service: 'runtrack-coros',
          source: 'intervals.icu',
          kv_connected: Boolean(kv),
          pin_configured: Boolean(expectedPin),
          intervals_configured: Boolean((env.INTERVALS_API_KEY || '').trim()),
        }),
        { status: 200, headers: CORS_HEADERS }
      );
    }

    // 2. Verify Admin PIN
    if (path === '/verify-admin' && request.method === 'POST') {
      if (!expectedPin) {
        return new Response(
          JSON.stringify({ ok: true, note: 'No ADMIN_PIN set; editing unlocked.' }),
          { status: 200, headers: CORS_HEADERS }
        );
      }
      let sentPin = request.headers.get('X-Admin-Pin') || '';
      if (!sentPin) {
        try {
          const body = await request.json();
          sentPin = String(body?.pin || '');
        } catch {
          sentPin = '';
        }
      }
      const ok = await verifyPin(sentPin, expectedPin);
      return new Response(JSON.stringify({ ok }), {
        status: ok ? 200 : 401,
        headers: CORS_HEADERS,
      });
    }

    // 3. Cross-device KV State Sync
    if (path === '/state') {
      if (!kv) {
        return new Response(
          JSON.stringify({ ok: false, error: 'COROS_RUNTRACK_KV (coros-runtrack-kv) binding not configured.' }),
          { status: 503, headers: CORS_HEADERS }
        );
      }
      if (request.method === 'GET') {
        const raw = await kv.get(CLOUD_STATE_KEY, 'json');
        return new Response(JSON.stringify({ ok: true, state: raw || null }), {
          status: 200,
          headers: CORS_HEADERS,
        });
      }
      if (request.method === 'POST') {
        if (expectedPin) {
          const sentPin = request.headers.get('X-Admin-Pin') || '';
          const valid = await verifyPin(sentPin, expectedPin);
          if (!valid) {
            return new Response(JSON.stringify({ ok: false, error: 'Invalid admin PIN.' }), {
              status: 401,
              headers: CORS_HEADERS,
            });
          }
        }
        const text = await request.text();
        if (text.length > CLOUD_STATE_MAX_BYTES) {
          return new Response(JSON.stringify({ ok: false, error: 'State payload too large.' }), {
            status: 413,
            headers: CORS_HEADERS,
          });
        }
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          return new Response(JSON.stringify({ ok: false, error: 'Invalid JSON.' }), {
            status: 400,
            headers: CORS_HEADERS,
          });
        }
        const clean = sanitizeCloudState(parsed?.state ?? parsed);
        if (!clean) {
          return new Response(JSON.stringify({ ok: false, error: 'Invalid state object.' }), {
            status: 400,
            headers: CORS_HEADERS,
          });
        }
        await kv.put(CLOUD_STATE_KEY, JSON.stringify(clean));
        return new Response(JSON.stringify({ ok: true, state: clean }), {
          status: 200,
          headers: CORS_HEADERS,
        });
      }
    }

    // 4. Primary Sync Endpoint (GET /)
    if (request.method !== 'GET') {
      return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), {
        status: 405,
        headers: CORS_HEADERS,
      });
    }

    const { apiKey, athleteId } = readIntervalsConfig(env);
    if (!apiKey) {
      return new Response(
        JSON.stringify({
          ok: false,
          error:
            'Missing INTERVALS_API_KEY secret in Cloudflare Worker Settings. Connect COROS -> Intervals.icu first, then add your personal API key.',
        }),
        { status: 500, headers: CORS_HEADERS }
      );
    }

    const nowLocal = getLocalDateObj(env);
    const today = formatDate(nowLocal);
    const yearStart = `${today.slice(0, 4)}-01-01`;
    const wellnessStart = formatDate(addDays(nowLocal, -21));
    const lookbackStart = formatDate(addDays(nowLocal, -160)); // ~23 weeks covers both blocks
    const oldestActs = lookbackStart < yearStart ? lookbackStart : yearStart;

    const [actsRes, wellnessRes, athleteRes, cloudState] = await Promise.all([
      icuGetJson(
        `/athlete/${encodeURIComponent(athleteId)}/activities?oldest=${oldestActs}&newest=${today}`,
        apiKey
      ),
      icuGetJson(
        `/athlete/${encodeURIComponent(athleteId)}/wellness?oldest=${wellnessStart}&newest=${today}`,
        apiKey
      ),
      icuGetJson(`/athlete/${encodeURIComponent(athleteId)}`, apiKey).catch(() => ({ ok: false, data: null })),
      kv ? kv.get(CLOUD_STATE_KEY, 'json').catch(() => null) : Promise.resolve(null),
    ]);

    if (!actsRes.ok) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: `Intervals.icu activities request failed (HTTP ${actsRes.status}). Check INTERVALS_API_KEY and INTERVALS_ATHLETE_ID.`,
        }),
        { status: 502, headers: CORS_HEADERS }
      );
    }

    const rawActivities = Array.isArray(actsRes.data) ? actsRes.data : [];
    const runActs = rawActivities
      .filter((a) => isRunActivity(a) && Number(a?.distance || 0) > 100)
      .sort((a, b) => String(b.start_date_local || '').localeCompare(String(a.start_date_local || '')));

    // Enrich latest FIT_FETCH_LIMIT runs with splits (edge-cached for 30 days)
    let fitDownloads = 0;
    const runs = [];
    for (const a of runActs) {
      const id = String(a.id || '');
      const dateStr = String(a.start_date_local || a.start_date || '').slice(0, 10);
      const distM = Number(a.distance || 0);
      const distKm = Number((distM / 1000).toFixed(2));
      const durS = Math.round(Number(a.moving_time || a.elapsed_time || 0));
      const speedMps = numOrNull(a.average_speed) ?? (durS > 0 ? distM / durS : 0);
      const paceSec = speedMps > 0 ? Math.round(1000 / speedMps) : null;

      let splits = [];
      let drift = numOrNull(a.decoupling) !== null ? Number(Number(a.decoupling).toFixed(1)) : null;

      if (runs.length < 40 && id) {
        const cached = await readCachedFit(id);
        if (cached) {
          splits = cached.splits;
          if (drift === null) drift = cached.drift ?? null;
        } else if (runs.length < FIT_FETCH_LIMIT && fitDownloads < FIT_FETCH_LIMIT) {
          fitDownloads++;
          const fitRes = await icuGetBytes(`/activity/${encodeURIComponent(id)}/fit-file`, apiKey);
          if (fitRes.ok && fitRes.bytes) {
            const rawFit = await maybeDecompressFit(fitRes.bytes);
            if (rawFit) {
              splits = parseFitLaps(rawFit);
            }
          }
          // Fallback to Intervals.icu ?intervals=true if FIT returned no laps
          if (!splits.length) {
            const detailRes = await icuGetJson(`/activity/${encodeURIComponent(id)}?intervals=true`, apiKey);
            if (detailRes.ok && Array.isArray(detailRes.data?.icu_intervals)) {
              splits = mapIntervalsToSplits(detailRes.data.icu_intervals);
            }
          }
          if (drift === null && splits.length >= 2) {
            drift = computeCardiacDrift(splits);
          }
          if (splits.length > 0) {
            writeCachedFit(id, { splits, drift }, ctx);
          }
        }
      }

      runs.push({
        id,
        date: dateStr,
        start_time: String(a.start_date_local || ''),
        name: a.name || 'COROS Run',
        source: a.source || 'COROS',
        distance_km: distKm,
        duration_s: durS,
        pace_sec: paceSec,
        avg_hr: numOrNull(a.average_heartrate) ? Math.round(a.average_heartrate) : null,
        max_hr: numOrNull(a.max_heartrate) ? Math.round(a.max_heartrate) : null,
        cadence: normalizeCadence(a.average_cadence),
        elev_gain: Math.round(Number(a.total_elevation_gain || 0)),
        training_load: numOrNull(a.icu_training_load) ? Math.round(a.icu_training_load) : null,
        hr_zones: normalizeHrZones(a.icu_hr_zone_times),
        cardiac_drift_pct: drift,
        splits,
      });
    }

    // Wellness / Recovery normalization
    const rawWellness = Array.isArray(wellnessRes.data) ? wellnessRes.data : [];
    const recovery = rawWellness
      .filter((w) => typeof w?.id === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(w.id))
      .map((w) => {
        const sleepSecs = numOrNull(w.sleepSecs);
        const sleepMin = sleepSecs && sleepSecs > 0 ? Math.round(sleepSecs / 60) : null;
        const rhr = numOrNull(w.restingHR) ? Math.round(w.restingHR) : null;
        const hrv = numOrNull(w.hrv) ?? numOrNull(w.hrvSDNN);
        return {
          date: w.id,
          rhr,
          hrv: hrv !== null ? Math.round(hrv) : null,
          sleep_min: sleepMin,
          sleep_score: numOrNull(w.sleepScore) ? Math.round(w.sleepScore) : null,
          steps: numOrNull(w.steps) ? Math.round(w.steps) : null,
          ctl: numOrNull(w.ctl) ? Number(Number(w.ctl).toFixed(1)) : null,
          atl: numOrNull(w.atl) ? Number(Number(w.atl).toFixed(1)) : null,
          tsb:
            numOrNull(w.ctl) !== null && numOrNull(w.atl) !== null
              ? Number((Number(w.ctl) - Number(w.atl)).toFixed(1))
              : null,
          readiness: numOrNull(w.readiness) ? Math.round(w.readiness) : null,
        };
      })
      .sort((a, b) => (a.date < b.date ? 1 : -1));

    // YTD monthly totals & Personal Bests
    const yearPrefix = `${today.slice(0, 4)}-`;
    const curMonth = Math.max(1, Math.min(12, Number(today.slice(5, 7))));
    const monthlyMap = new Map();
    for (let m = 1; m <= curMonth; m++) {
      const mk = `${today.slice(0, 4)}-${String(m).padStart(2, '0')}`;
      monthlyMap.set(mk, { month: mk, km: 0, runs: 0, duration_s: 0 });
    }
    const pbs = emptyPbs();
    for (const r of runs) {
      if (!r.date) continue;
      if (r.date.startsWith(yearPrefix)) {
        const mk = r.date.slice(0, 7);
        if (!monthlyMap.has(mk)) monthlyMap.set(mk, { month: mk, km: 0, runs: 0, duration_s: 0 });
        const b = monthlyMap.get(mk);
        b.km += r.distance_km;
        b.runs += 1;
        b.duration_s += r.duration_s;
      }
      considerPb(pbs, r);
      for (const sp of r.splits || []) {
        if (sp.distance_km >= 0.9 && sp.pace_sec && sp.pace_sec > 150) {
          if (!pbs.fastest_1k || sp.pace_sec < pbs.fastest_1k.pace_sec) {
            pbs.fastest_1k = {
              date: r.date,
              name: r.name,
              distance_km: 1.0,
              duration_s: sp.pace_sec,
              pace_sec: sp.pace_sec,
              est_time_s: sp.pace_sec,
              avg_hr: sp.avg_hr ?? r.avg_hr,
            };
          }
        }
      }
    }
    const monthly = Array.from(monthlyMap.values()).map((b) => ({
      ...b,
      km: Number(b.km.toFixed(1)),
    }));
    const ytd = {
      year: Number(today.slice(0, 4)),
      total_km: Number(monthly.reduce((s, m) => s + m.km, 0).toFixed(1)),
      run_count: monthly.reduce((s, m) => s + m.runs, 0),
      total_duration_s: monthly.reduce((s, m) => s + m.duration_s, 0),
      monthly,
      pbs,
    };

    const hr_profile = extractHrProfile(athleteRes?.ok ? athleteRes.data : null, runActivities, recovery);

    const payload = {
      ok: true,
      source: 'coros-intervals-icu',
      synced_at: new Date().toISOString(),
      today_local: today,
      timezone: `UTC+${env?.TIMEZONE_OFFSET_HOURS ?? 8}`,
      runs,
      recovery,
      ytd,
      hr_profile,
      cloud_sync_enabled: Boolean(kv),
      cloud_state: cloudState || null,
    };

    if (url.searchParams.get('debug') === '1') {
      payload.debug = {
        athlete_id: athleteId,
        activities_status: actsRes.status,
        wellness_status: wellnessRes.status,
        athlete_status: athleteRes?.status ?? null,
        raw_activities: rawActivities.length,
        runs_count: runs.length,
        fit_downloads: fitDownloads,
        recovery_days: recovery.length,
        hr_profile,
      };
    }

    return new Response(JSON.stringify(payload), { status: 200, headers: CORS_HEADERS });
  },
};
