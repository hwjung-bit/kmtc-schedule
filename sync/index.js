// =============================================================================
// KMTC -> Supabase Sync (Node.js — runs via GitHub Actions)
// Replaces supabase-sync/Code.gs
// =============================================================================

const { createClient } = require('@supabase/supabase-js');
const { syncRoutes } = require('./routes.js');

const KMTC_API = process.env.KMTC_API_URL;
const KMTC_KEY = process.env.KMTC_API_KEY;
const sb = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY
);

const ALL_DIRS = ['S', 'N', 'E', 'W', 'D', 'P'];

// Spacing between KMTC API calls. The gateway rate-limits aggressively;
// bursts get 429 "Resource usage has been exhausted". A fixed interval
// never learns: the 2026-09-18 full sweep spent 3h40m on ~1,800 calls,
// nearly all of it backoff from 862 rate-limit hits, because each retry
// went straight back to the same spacing. Widen the gap on every 429 and
// ease it back over a clean stretch, so a sweep settles at whatever rate
// the gateway will actually serve.
const MIN_INTERVAL_MS = 800;
// Measured 2026-09-23: at 800ms a sweep took 862 rate-limit hits, and
// letting the interval stretch to 6s only brought that down to 601 while
// pinning every call at six seconds. The gateway meters volume, not rate,
// so spacing past a couple of seconds buys little and costs the whole run.
const MAX_INTERVAL_MS = 3000;
const EASE_AFTER_CLEAN = 25;
const MAX_RETRIES = 5;

// Long-haul services need six months of proforma ahead. Voyages that
// start past HORIZON_DAYS are not stored, and stored ones drifting
// beyond PURGE_DAYS are dropped. The frequent sweeps only refresh
// NEAR_DAYS ahead; the far tail drifts slowly and is refreshed by the
// twice-weekly long-range sweep to keep gateway quota flat.
const HORIZON_DAYS = 180;
const PURGE_DAYS = 200;
const NEAR_DAYS = 45;

let lastCallAt = 0;
let rateLimitHits = 0;
let failedFetches = 0;
let callInterval = MIN_INTERVAL_MS;
// Loop mode sets this: spacing already matches the quota, so a 429 must
// not move it. (The 3 s cap used to pull 12.2 s down to 3 s on the first
// 429, which cost 1,187 refused calls in one run.)
let fixedInterval = false;
let peakInterval = MIN_INTERVAL_MS;
let cleanCalls = 0;
let beforeCall = null;

// Back off the steady rate, not just this one call.
function onRateLimited() {
  rateLimitHits++;
  cleanCalls = 0;
  if (fixedInterval) return;
  callInterval = Math.min(
    Math.round(callInterval * 1.4), MAX_INTERVAL_MS);
  if (callInterval > peakInterval) peakInterval = callInterval;
}

// Creep back toward the floor once the gateway stops complaining.
function onCleanCall() {
  if (fixedInterval || callInterval <= MIN_INTERVAL_MS) return;
  if (++cleanCalls < EASE_AFTER_CLEAN) return;
  cleanCalls = 0;
  callInterval = Math.max(callInterval - 100, MIN_INTERVAL_MS);
}

// ── KMTC API ────────────────────────────────────────────────────────────────

function isRateLimited(body) {
  if (!body || typeof body !== 'object') return false;
  if (String(body.statusCode) === '429') return true;
  const reason = (body.errors || {}).reason || '';
  return /too many requests/i.test(reason);
}

// The gateway answers an unknown voyage with a plain object rather
// than an empty array. That is a valid "no such voyage", not an error.
function isNoData(body) {
  if (!body || typeof body !== 'object') return false;
  return /no data found/i.test(String(body.resultData || ''));
}

function backoffMs(resp, attempt) {
  const ra = parseInt(
    resp.headers.get('retry-after') || '', 10);
  const ms = ra > 0 ? ra * 1000 : 3000 * Math.pow(2, attempt);
  return Math.min(ms, 60000);
}

/**
 * Fetch one voyage. Returns { ok, rows }.
 * ok=false means the API call failed (429/5xx/network) — callers must NOT
 * treat that as "no schedule", or stale data gets deleted or skipped.
 */
async function kmtcFetch(vesselCode, voyageNo) {
  // Loop mode: let an overdue near-term sweep cut in before this call
  if (beforeCall) await beforeCall();
  const url = `${KMTC_API}?vesselCode=${
    encodeURIComponent(vesselCode)
  }&voyageNo=${encodeURIComponent(voyageNo)}`;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const wait = lastCallAt + callInterval - Date.now();
    if (wait > 0) await sleep(wait);
    lastCallAt = Date.now();

    try {
      const resp = await fetch(url, {
        headers: { 'KMTC-APIKey': KMTC_KEY }
      });

      if (resp.status === 429) {
        onRateLimited();
        await sleep(backoffMs(resp, attempt));
        continue;
      }
      // Gateway hiccup (502/504 and the like): worth another try
      if (resp.status >= 500 && attempt < 2) {
        console.error(`HTTP ${resp.status} ` +
          `${vesselCode}/${voyageNo}, retrying`);
        await sleep(5000 * (attempt + 1));
        continue;
      }
      if (!resp.ok) {
        failedFetches++;
        console.error(`HTTP ${resp.status} ` +
          `${vesselCode}/${voyageNo}`);
        return { ok: false, rows: [] };
      }

      const body = await resp.json();
      // Non-array body = error envelope, not an empty schedule.
      // The gateway also returns its 429 envelope with HTTP 200,
      // so check the payload before giving up.
      if (!Array.isArray(body)) {
        if (isRateLimited(body)) {
          onRateLimited();
          await sleep(backoffMs(resp, attempt));
          continue;
        }
        if (isNoData(body)) { onCleanCall(); return { ok: true, rows: [] }; }
        failedFetches++;
        console.error(`Bad payload ${vesselCode}/${voyageNo}:`,
          JSON.stringify(body).slice(0, 120));
        return { ok: false, rows: [] };
      }
      onCleanCall();
      return { ok: true, rows: body };
    } catch (e) {
      console.error(`API error ${vesselCode}/${voyageNo}:`,
        e.message);
      await sleep(1000 * (attempt + 1));
    }
  }

  failedFetches++;
  console.error(`GIVE UP after ${MAX_RETRIES} retries: ` +
    `${vesselCode}/${voyageNo}`);
  return { ok: false, rows: [] };
}

function fmtDate(d, t) {
  if (!d || d.length !== 8) return null;
  const s = d.substring(0, 4) + '-' +
    d.substring(4, 6) + '-' + d.substring(6, 8);
  if (t && t.length >= 4) {
    return s + 'T' + t.substring(0, 2) + ':' +
      t.substring(2, 4) + ':00+09:00';
  }
  return s + 'T00:00:00+09:00';
}

// Dry dock voyages (ICC route DDR) arrive with direction 'D'. KMTC often
// leaves the yard call's departure as a short placeholder and keeps the
// real dock end only in longTermDeparture (proforma). Use it for the
// voyage's last call when that call is short and the proforma is later.
const DOCK_PLACEHOLDER_DAYS = 20;

function dockEndFix(rows, raw) {
  if (!rows.length || rows[0].direction !== 'D') return rows;
  let last = 0;
  rows.forEach((r, i) => {
    if (r.eta && (!rows[last].eta || r.eta > rows[last].eta)) last = i;
  });
  const r = rows[last];
  const lt = raw[last].longTermDeparture || {};
  const pro = fmtDate(lt.proformaDate, lt.proformaTime);
  const start = new Date(r.etb || r.eta);
  const end = new Date(r.etd);
  if (!pro || isNaN(start) || isNaN(end)) return rows;
  const stay = (end - start) / 86400000;
  if (stay < DOCK_PLACEHOLDER_DAYS && new Date(pro) > end) r.etd = pro;
  return rows;
}

function normalizePortCalls(vesselCode, voyageNo,
  dir, raw) {
  return dockEndFix(raw.map(p => {
    const arr = p.arrival || {};
    const dep = p.departure || {};
    const bth = p.berthing || {};
    return {
      vessel_code: vesselCode,
      voyage_no: voyageNo,
      direction: p.scheduleDirectionCode || dir,
      port_code: p.portCode || '',
      port_name: (p.portName || '').trim(),
      terminal: ((p.tmnlCode || '') + ' ' +
        (p.tmnlName || '')).trim(),
      eta: fmtDate(arr.arrivalDate, arr.arrivalTime),
      etb: fmtDate(bth.berthingDate,
        bth.berthingTime),
      etd: fmtDate(dep.departureDate,
        dep.departureTime),
      arrival_status: arr.arrivalStatusCode || '',
      departure_status: dep.departureStatusCode || '',
      skip: p.skipYn === 'Y'
    };
  }), raw);
}

// ── Supabase Helpers ────────────────────────────────────────────────────────

async function sbGet(table, query) {
  let q = sb.from(table).select('*');
  // Parse simple query params
  if (query) {
    for (const part of query.split('&')) {
      const [field, rest] = part.split('=');
      if (!rest) continue;
      if (rest.startsWith('eq.')) {
        q = q.eq(field, rest.slice(3));
      } else if (rest.startsWith('gte.')) {
        q = q.gte(field, rest.slice(4));
      }
    }
  }
  const { data, error } = await q;
  if (error) {
    console.error('Supabase GET error:', error.message);
    return [];
  }
  return data || [];
}

async function sbPost(table, rows) {
  if (!rows || !rows.length) return true;
  let ok = true;
  // Batch in chunks of 500
  for (let i = 0; i < rows.length; i += 500) {
    const batch = rows.slice(i, i + 500);
    const { error } = await sb.from(table).insert(batch);
    if (error) {
      ok = false;
      console.error('Supabase INSERT error:',
        error.message);
    }
  }
  return ok;
}

async function sbUpsert(table, rows, onConflict) {
  if (!rows || !rows.length) return;
  const { error } = await sb.from(table).upsert(rows, {
    onConflict: onConflict || 'id'
  });
  if (error) {
    console.error('Supabase UPSERT error:',
      error.message);
  }
}

async function sbDelete(table, filters) {
  let q = sb.from(table).delete();
  for (const [field, value] of Object.entries(filters)) {
    q = q.eq(field, value);
  }
  const { error } = await q;
  if (error) {
    console.error('Supabase DELETE error:',
      error.message);
  }
}

const CALL_FIELDS = ['direction', 'port_code', 'port_name', 'terminal',
  'arrival_status', 'departure_status'];

// Same text for the same call, whichever way the timestamp is written
function callSignature(r) {
  const t = v => (v ? Date.parse(v) : 0);
  return JSON.stringify([...CALL_FIELDS.map(f => r[f] || ''),
    t(r.eta), t(r.etb), t(r.etd), !!r.skip]);
}

/**
 * Write one voyage only if it differs from what is stored, so `fetched_at`
 * marks the last change and open apps can ask for changes alone.
 * New rows go in before the old ones leave: a failed insert then keeps the
 * old voyage instead of losing it. Returns 'same', 'saved' or 'failed'.
 */
async function storeVoyage(vesselCode, voyageNo, rows) {
  const { data: old, error } = await sb.from('schedules').select('*')
    .eq('vessel_code', vesselCode).eq('voyage_no', voyageNo);
  if (error) {
    console.error('Supabase GET error:', error.message);
    return 'failed';
  }
  const sig = list => list.map(callSignature).sort().join('\n');
  if (old.length && sig(old) === sig(rows)) return 'same';
  if (!(await sbPost('schedules', rows))) return 'failed';
  if (old.length) {
    const { error: delError } = await sb.from('schedules').delete()
      .in('id', old.map(r => r.id));
    // Leftovers make the voyage differ next time, so it is cleaned then
    if (delError) console.error('Supabase DELETE error:', delError.message);
  }
  return 'saved';
}

// ── Full Fetch (all vessels, ±2.5 years) ────────────────────────────────────

async function initFullFetch() {
  console.log('=== FULL FETCH START ===');
  const { data: ships } = await sb
    .from('ships').select('code');
  if (!ships || !ships.length) {
    console.log('No ships registered.');
    return;
  }

  const now = new Date();
  const yy = now.getFullYear() % 100;
  const prefixes = [];
  for (let y = yy - 2; y <= yy + 2; y++) {
    prefixes.push(y < 10 ? '0' + y : '' + y);
  }

  for (const ship of ships) {
    await fetchSingleVessel(ship.code, prefixes);
    await sleep(100);
  }

  await sbUpsert('config', [{
    key: 'last_update',
    value: new Date().toISOString()
  }], 'key');

  console.log('=== FULL FETCH COMPLETE ===');
}

async function fetchSingleVessel(vesselCode,
  prefixes) {
  if (!prefixes) {
    const yy = new Date().getFullYear() % 100;
    prefixes = [];
    for (let y = yy - 2; y <= yy + 2; y++) {
      prefixes.push(y < 10 ? '0' + y : '' + y);
    }
  }

  const allRows = [];
  let maxSeq = 0, maxPrefix = prefixes[0];
  let incomplete = false;

  for (const pfx of prefixes) {
    let empties = 0, seenData = 0;

    for (let seq = 1; seq <= 50; seq++) {
      let found = false;
      const seqStr = pfx +
        (seq < 10 ? '0' : '') + seq;
      // Sequential, not parallel — 6 concurrent calls trip the
      // gateway rate limit immediately.
      for (const dir of ALL_DIRS) {
        const voy = seqStr + dir;
        const res = await kmtcFetch(vesselCode, voy);
        if (!res.ok) { incomplete = true; continue; }
        if (!res.rows.length) continue;
        found = true;
        allRows.push(...normalizePortCalls(
          vesselCode, voy, dir, res.rows));
      }
      if (found) {
        seenData++;
        empties = 0;
        if (seq > maxSeq || pfx >= maxPrefix) {
          maxSeq = seq;
          maxPrefix = pfx;
        }
      } else {
        if (seenData > 0) {
          empties++;
          if (empties >= 5) break;
        } else if (seq >= 5) {
          // Voyage numbers restart at 01 each year, so a prefix with
          // nothing in 01..05 has no voyages at all — skip the rest.
          break;
        }
      }
    }
  }

  // Never wipe good data on a partial fetch — a rate-limited run
  // would otherwise delete the vessel and re-insert almost nothing.
  if (incomplete || !allRows.length) {
    console.error(`${vesselCode}: fetch incomplete ` +
      `(${allRows.length} rows) — keeping existing data`);
    return 0;
  }

  // Delete existing data for this vessel
  await sbDelete('schedules',
    { vessel_code: vesselCode });

  // Insert all rows
  await sbPost('schedules', allRows);

  // Update voyage cache
  await sbUpsert('voyage_cache', [{
    vessel_code: vesselCode,
    last_prefix: maxPrefix,
    last_seq: maxSeq
  }], 'vessel_code');

  console.log(`${vesselCode}: ${allRows.length} rows,` +
    ` max=${maxPrefix}${maxSeq}`);
  return allRows.length;
}

// ── Incremental Sync ────────────────────────────────────────────────────────

/**
 * opts.discover   probe for voyages past the cached sequence
 * opts.aheadDays  how far ahead to refresh existing voyages
 * opts.fromDays   refresh only voyages starting at least this far ahead
 *                 (weekly long-range sweep). Without it the run refreshes
 *                 the active window: every voyage with a call that has not
 *                 departed yet (3-day grace so actuals settle). Completed
 *                 voyages never change, so re-fetching them wastes quota.
 *
 * The gateway meters total request volume, so the frequent run keeps
 * the horizon short and the wide sweeps run a few times a day.
 */
async function syncSchedules(opts) {
  const discover = opts.discover;
  const aheadDays = opts.aheadDays;
  const fromDays = opts.fromDays || 0;
  console.log(`=== SYNC START (discover=${discover},` +
    ` from=${fromDays}d ahead=${aheadDays}d) ===`);
  let { data: ships } = await sb
    .from('ships').select('code');
  // opts.vessels: comma-separated codes to limit a manual run to
  if (opts.vessels) {
    const want = opts.vessels.split(',').map(s => s.trim());
    ships = (ships || []).filter(s => want.includes(s.code));
  }
  if (!ships || !ships.length) {
    console.log('No ships.');
    return;
  }

  // Get voyage cache
  const { data: cacheRows } = await sb
    .from('voyage_cache').select('*');
  const cache = {};
  (cacheRows || []).forEach(r => {
    cache[r.vessel_code] = {
      prefix: r.last_prefix,
      seq: r.last_seq
    };
  });

  // Get existing schedule keys for dedup. PostgREST caps a plain
  // select at 1000 rows, so page through the table explicitly.
  const existingKeys = new Set();
  if (discover) {
    const PAGE = 1000;
    for (let from = 0; ; from += PAGE) {
      let kq = sb
        .from('schedules')
        .select('vessel_code,voyage_no,port_code');
      if (opts.vessels) kq = kq.in('vessel_code', ships.map(s => s.code));
      const { data: page } = await kq
        .order('id', { ascending: true })
        .range(from, from + PAGE - 1);
      if (!page || !page.length) break;
      page.forEach(r => {
        existingKeys.add(
          `${r.vessel_code}:${r.voyage_no}:${r.port_code}`
        );
      });
      if (page.length < PAGE) break;
    }
    console.log(`dedup keys: ${existingKeys.size}`);
  }

  let totalNew = 0, totalUpdated = 0, totalChanged = 0;
  const horizonStr = new Date(
    Date.now() + HORIZON_DAYS * 24 * 3600 * 1000)
    .toISOString().split('T')[0];
  const purgeStr = new Date(
    Date.now() + PURGE_DAYS * 24 * 3600 * 1000)
    .toISOString().split('T')[0];
  const startsBeyond = rows => rows.every(
    r => !r.eta || r.eta.slice(0, 10) > horizonStr);
  const keyOf = r =>
    `${r.vessel_code}:${r.voyage_no}:${r.port_code}`;

  for (const ship of ships) {
    const vc = ship.code;
    const c = cache[vc];

    if (!c) {
      // Never fetched — run full fetch
      console.log(`${vc}: no cache, full fetch.`);
      await fetchSingleVessel(vc);
      continue;
    }

    // ── Step 1: New voyages (last_seq +1~+3) ──
    const newRows = [];
    let maxSeq = c.seq;

    let discoveryFailed = false;

    // Up to six numbers per sweep: a short-loop feeder publishes
    // eight voyages a month, so three would take a week to catch up
    // when the horizon widens. The probe stops at the first gap.
    for (let ns = c.seq + 1; discover && ns <= c.seq + 6; ns++) {
      let seqFound = false;
      for (const dir of ALL_DIRS) {
        const voy = c.prefix +
          (ns < 10 ? '0' : '') + ns + dir;
        const res = await kmtcFetch(vc, voy);
        // A failed call is not proof the voyage is absent —
        // stop advancing instead of recording a false ceiling.
        if (!res.ok) { discoveryFailed = true; break; }
        if (!res.rows.length) continue;
        const rows = normalizePortCalls(
          vc, voy, dir, res.rows);
        // Not stored yet — the cache stays put, so the next
        // sweep probes this number again as it nears.
        if (startsBeyond(rows)) continue;
        seqFound = true;
        for (const r of rows) {
          const key = keyOf(r);
          if (!existingKeys.has(key)) {
            newRows.push(r);
            existingKeys.add(key);
          }
        }
      }
      if (discoveryFailed) break;
      if (seqFound) maxSeq = ns;
      else break;
    }

    // ── Step 1b: Year rollover ──
    // Some services renumber at the turn of the year: KNH runs
    // 2605E, 2606W, 2606E, 2607D and then jumps straight to 2701S.
    // Discovery only ever walks the cached prefix, so once the old
    // year runs out the vessel looks finished and its horizon stops
    // dead in December — KNH showed 66 days while the fleet showed
    // six months. When the current prefix yields nothing new, try
    // the next year's first few numbers before giving up.
    // Probing costs 18 gateway calls, so only spend them on a vessel that
    // has genuinely run out of numbers. A vessel whose stored schedule
    // already reaches the horizon stopped because of the cap, not the
    // calendar; probing it every sweep burned 468 calls a run fleet-wide
    // and hit once.
    let rolledPrefix = null;
    const ranOutEarly = discover && !discoveryFailed && maxSeq === c.seq
      && await horizonIsShort(vc, horizonStr);
    if (ranOutEarly) {
      const nextPrefix = String(Number(c.prefix) + 1).padStart(2, '0');
      for (let ns = 1; ns <= 3 && !rolledPrefix; ns++) {
        for (const dir of ALL_DIRS) {
          const voy = nextPrefix + '0' + ns + dir;
          const res = await kmtcFetch(vc, voy);
          if (!res.ok) { discoveryFailed = true; break; }
          if (!res.rows.length) continue;
          const rows = normalizePortCalls(vc, voy, dir, res.rows);
          if (startsBeyond(rows)) continue;
          rolledPrefix = { prefix: nextPrefix, seq: ns };
          for (const r of rows) {
            const key = keyOf(r);
            if (!existingKeys.has(key)) {
              newRows.push(r);
              existingKeys.add(key);
            }
          }
        }
        if (discoveryFailed) break;
      }
      if (rolledPrefix) {
        console.log(`${vc}: year rollover ${c.prefix} -> ` +
          `${rolledPrefix.prefix}${String(rolledPrefix.seq).padStart(2, '0')}`);
      }
    }

    if (newRows.length) {
      await sbPost('schedules', newRows);
      totalNew += newRows.length;
    }
    if (!discoveryFailed && (maxSeq > c.seq || rolledPrefix)) {
      await sbUpsert('voyage_cache', [{
        vessel_code: vc,
        last_prefix: rolledPrefix ? rolledPrefix.prefix : c.prefix,
        last_seq: rolledPrefix ? rolledPrefix.seq : maxSeq
      }], 'vessel_code');
    }

    // ── Step 2: Active + Future status updates ──
    // The horizon ahead is short on the frequent run because
    // distant voyages are not firm and cost API quota.
    const dayStr = offsetDays =>
      new Date(Date.now() + offsetDays * 24 * 3600 * 1000)
        .toISOString().split('T')[0];
    const aheadStr = dayStr(aheadDays);

    // Nearest voyages first, so a run cut off by the job timeout
    // leaves only the far tail stale.
    let fq = sb
      .from('schedules')
      .select('id,voyage_no,port_code')
      .eq('vessel_code', vc)
      .lte('eta', aheadStr)
      .order('eta', { ascending: true });
    if (fromDays) {
      fq = fq.gte('eta', dayStr(fromDays));
    } else {
      // Any call not departed yet keeps its voyage in the window,
      // including ships sitting in port or dock past their ETD.
      fq = fq.gte('etd', dayStr(-3));
    }
    const { data: futureRows } = await fq;

    // Group by voyage
    const futureVoys = new Set();
    (futureRows || []).forEach(r => {
      if (opts.skip && opts.skip.has(`${vc}:${r.voyage_no}`)) return;
      futureVoys.add(r.voyage_no);
    });

    let updatedCount = 0, refreshedVoys = 0, skippedVoys = 0;
    let liveVoys = 0;
    const ghostCandidates = [];
    for (const fvoy of futureVoys) {
      const res = await kmtcFetch(vc, fvoy);
      // API failed — keep what we have
      if (!res.ok) { skippedVoys++; continue; }
      // Explicit "no such voyage": the gateway withdrew or renumbered
      // it. Decide after the loop, once we know the gateway answered
      // properly for this vessel at all.
      if (!res.rows.length) { ghostCandidates.push(fvoy); continue; }
      liveVoys++;
      const frows = normalizePortCalls(
        vc, fvoy, '', res.rows);
      if (!frows.length) continue;

      const stored = await storeVoyage(vc, fvoy, frows);
      if (stored === 'failed') { skippedVoys++; continue; }
      if (stored === 'saved') {
        totalChanged++;
        console.log(`${vc}/${fvoy}: changed`);
      }
      refreshedVoys++;
      if (opts.track) opts.track.add(`${vc}:${fvoy}`);
      updatedCount += frows.length;
    }

    // ── Step 3: Drop ghost voyages ──
    // Only when the gateway proved responsive for this vessel, and only
    // voyages with no past calls — a withdrawn future proforma, not
    // history. Lowering the cache lets discovery pick the number up
    // again if KMTC republishes it.
    let purgedVoys = 0;
    if (ghostCandidates.length &&
        (liveVoys > 0 || await gatewayKnowsVessel(vc))) {
      for (const gvoy of ghostCandidates) {
        if (!(await isGhostVoyage(vc, gvoy))) continue;
        await sbDelete('schedules', {
          vessel_code: vc, voyage_no: gvoy
        });
        purgedVoys++;
        console.log(`${vc}/${gvoy}: GHOST purged (gateway has no data)`);
      }
      if (purgedVoys && !rolledPrefix) {
        await lowerVoyageCache(vc, c.prefix, c.seq);
      }
    }

    // ── Step 4: Sibling directions ──
    // A service change renumbers 2608S/N into 2608W/E. The refresh
    // only re-fetches stored keys and discovery never looks below
    // the cached sequence, so probe the other directions of every
    // active sequence. Five probes per active sequence per vessel is
    // the single largest call sink and it fires perhaps once a month,
    // so it runs on the daily sweep rather than on every wide one.
    let siblingVoys = 0;
    if (opts.siblings) {
      const seqs = new Set(
        [...futureVoys].map(v => v.slice(0, -1)));
      for (const sq of seqs) {
        for (const dir of ALL_DIRS) {
          const voy = sq + dir;
          if (futureVoys.has(voy)) continue;
          const res = await kmtcFetch(vc, voy);
          if (!res.ok || !res.rows.length) continue;
          const rows = normalizePortCalls(vc, voy, dir, res.rows)
            .filter(r => !existingKeys.has(keyOf(r)));
          if (!rows.length) continue;
          await sbPost('schedules', rows);
          rows.forEach(r => existingKeys.add(keyOf(r)));
          siblingVoys++;
          console.log(`${vc}/${voy}: sibling direction added` +
            ` (${rows.length} rows)`);
        }
      }
    }

    // ── Step 4b: Fill sequence holes ──
    // Discovery only walks forward from the cache, so a number that sits
    // below it and was never stored stays missing for good. KSL kept
    // 2608N and 2704S.. while 2609 and 2701..2703 (all live on the
    // gateway) never arrived: four months blank around the new year.
    // Probe only the holes, so a vessel with an unbroken run costs nothing.
    let gapVoys = 0;
    if (opts.siblings || opts.holes) {
      for (const sq of sequenceHoles([...futureVoys])) {
        for (const dir of ALL_DIRS) {
          const voy = sq + dir;
          const res = await kmtcFetch(vc, voy);
          if (!res.ok || !res.rows.length) continue;
          const rows = normalizePortCalls(vc, voy, dir, res.rows)
            .filter(r => !existingKeys.has(keyOf(r)));
          if (!rows.length || startsBeyond(rows)) continue;
          await sbPost('schedules', rows);
          rows.forEach(r => existingKeys.add(keyOf(r)));
          gapVoys++;
          console.log(`${vc}/${voy}: sequence hole filled` +
            ` (${rows.length} rows)`);
        }
      }
    }

    // ── Step 5: Drop voyages entirely beyond the purge horizon ──
    // Stale proformas from the old full fetch, or a withdrawn service
    // whose numbers the gateway still answers for.
    let farPurged = 0;
    if (discover) {
      const { data: farRows } = await sb
        .from('schedules')
        .select('voyage_no')
        .eq('vessel_code', vc)
        .gt('eta', purgeStr);
      const { data: nearRows } = await sb
        .from('schedules')
        .select('voyage_no')
        .eq('vessel_code', vc)
        .lte('eta', purgeStr);
      const near = new Set((nearRows || []).map(r => r.voyage_no));
      const far = new Set((farRows || []).map(r => r.voyage_no));
      for (const fv of far) {
        if (near.has(fv)) continue;
        await sbDelete('schedules', {
          vessel_code: vc, voyage_no: fv
        });
        farPurged++;
      }
      if (farPurged && !rolledPrefix) {
        await lowerVoyageCache(vc, c.prefix, c.seq);
      }
    }

    totalUpdated += updatedCount;
    console.log(`${vc}: +${newRows.length} new,` +
      ` ${refreshedVoys}/${futureVoys.size} voys refreshed` +
      (skippedVoys ? `, ${skippedVoys} skipped` : '') +
      (purgedVoys ? `, ${purgedVoys} ghost purged` : '') +
      (siblingVoys ? `, ${siblingVoys} sibling dir added` : '') +
      (gapVoys ? `, ${gapVoys} hole voys filled` : '') +
      (farPurged ? `, ${farPurged} beyond horizon dropped` : ''));

    await sleep(300);
  }

  // Update config
  await sbUpsert('config', [{
    key: 'last_update',
    value: new Date().toISOString()
  }], 'key');

  console.log(`=== SYNC DONE: +${totalNew} new,` +
    ` ${totalUpdated} checked, ${totalChanged} voyages changed ===`);
}

/**
 * A voyage is a ghost when the gateway answers "no data" twice in a row
 * and none of its stored calls lie in the past. One empty answer could be
 * a hiccup; a voyage with actual calls is history we keep regardless.
 */
async function isGhostVoyage(vesselCode, voyageNo) {
  await sleep(5000);
  const again = await kmtcFetch(vesselCode, voyageNo);
  if (!again.ok || again.rows.length) return false;

  const todayStr = new Date().toISOString().split('T')[0];
  const { data, error } = await sb
    .from('schedules')
    .select('id')
    .eq('vessel_code', vesselCode)
    .eq('voyage_no', voyageNo)
    .lt('eta', todayStr)
    .limit(1);
  if (error) return false;
  return !(data && data.length);
}

/**
 * The long-range sweep can hit a vessel whose whole far tail is ghosts,
 * so it sees no live voyage to prove the gateway answers for that vessel.
 * Fetch its nearest upcoming voyage as the health check instead.
 */
async function gatewayKnowsVessel(vesselCode) {
  const recentStr = new Date(Date.now() - 14 * 24 * 3600 * 1000)
    .toISOString().split('T')[0];
  const { data } = await sb
    .from('schedules')
    .select('voyage_no')
    .eq('vessel_code', vesselCode)
    .gte('eta', recentStr)
    .order('eta', { ascending: true })
    .limit(1);
  if (!data || !data.length) return false;
  const res = await kmtcFetch(vesselCode, data[0].voyage_no);
  return res.ok && res.rows.length > 0;
}

/**
 * After purging, the highest voyage still stored may sit below the cached
 * sequence. Discovery probes from the cache, so pull it down or the
 * republished voyage would never be found.
 */
// Called after a purge, with the prefix the sweep started on. A vessel that
// rolled over this same sweep is already on the new prefix, so the caller
// skips it rather than dragging the cache back into the old year.
/**
 * True when a vessel's stored schedule stops well short of the horizon.
 * That is the signature of a service that renumbered — the gateway has
 * more to give but not under the numbers we are asking for. A vessel
 * sitting at the horizon is simply capped and needs no rollover probe.
 */
async function horizonIsShort(vesselCode, horizonStr) {
  const { data } = await sb
    .from('schedules')
    .select('eta')
    .eq('vessel_code', vesselCode)
    .order('eta', { ascending: false })
    .limit(1);
  const last = data && data[0] && data[0].eta;
  if (!last) return true;
  // 30 days of slack: a fortnightly service can sit a couple of sailings
  // below the cap without having renumbered.
  const slack = new Date(
    new Date(horizonStr).getTime() - 30 * 24 * 3600 * 1000)
    .toISOString().split('T')[0];
  return last.slice(0, 10) < slack;
}

/**
 * Sequence numbers ("2609", "2701") missing from a vessel's active voyages.
 * Inside one year: every number between the lowest and highest stored.
 * Across a year change: the old year's next number and the new year's
 * numbers below its lowest stored one. Directions are ignored — a stored
 * 2704S counts the whole 2704.
 */
function sequenceHoles(voyages) {
  const byPrefix = {};
  for (const v of voyages) {
    const m = /^(\d{2})(\d{2})/.exec(String(v || ''));
    if (!m) continue;
    (byPrefix[m[1]] = byPrefix[m[1]] || new Set()).add(Number(m[2]));
  }
  const two = n => String(n).padStart(2, '0');
  const prefixes = Object.keys(byPrefix).sort();
  const holes = [];
  prefixes.forEach((p, i) => {
    const seqs = [...byPrefix[p]];
    const lo = Math.min(...seqs), hi = Math.max(...seqs);
    // Only the first prefix's lower bound is real; a later year
    // starts at 01.
    const from = i === 0 ? lo : 1;
    for (let n = from; n < hi; n++) {
      if (!byPrefix[p].has(n)) holes.push(p + two(n));
    }
    if (i < prefixes.length - 1) {
      // One number only: every vessel crossing the year pays this
      // daily, and the daily sweep is already close to its timeout.
      holes.push(p + two(hi + 1));
    }
  });
  return holes;
}

async function lowerVoyageCache(vesselCode, prefix, cachedSeq) {
  const { data } = await sb
    .from('schedules')
    .select('voyage_no')
    .eq('vessel_code', vesselCode)
    .order('voyage_no', { ascending: false })
    .limit(200);
  let maxSeq = 0;
  (data || []).forEach(r => {
    const v = String(r.voyage_no || '');
    if (!v.startsWith(prefix)) return;
    const n = parseInt(v.slice(prefix.length, prefix.length + 2), 10);
    if (n > maxSeq) maxSeq = n;
  });
  if (!maxSeq || maxSeq >= cachedSeq) return;
  await sbUpsert('voyage_cache', [{
    vessel_code: vesselCode,
    last_prefix: prefix,
    last_seq: maxSeq
  }], 'vessel_code');
  console.log(`${vesselCode}: voyage cache ${cachedSeq} -> ${maxSeq}`);
}

function reportApiHealth() {
  console.log(`API: ${rateLimitHits} rate-limit retries,` +
    ` ${failedFetches} failed fetches,` +
    ` interval ${callInterval}ms (peak ${peakInterval}ms)`);
  if (failedFetches > 0) {
    console.error('WARNING: some voyages could not be ' +
      'fetched — data may be stale. The gateway meters total ' +
      'volume, so cut calls (shorter horizon, fewer runs) ' +
      'rather than slowing them down.');
  }
}

// ── Utilities ───────────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// ── Continuous Loop ─────────────────────────────────────────────────────────

// Measured 2026-12-29 from run logs: the gateway serves about five calls a
// minute (107 voyages in 22.5 min with 88 retries; the daily sweep held the
// same rate for five hours). Spacing calls to match avoids nearly all 429s,
// and the budget of ~300 calls an hour is then spent by urgency:
//   near  voyages calling within 5 days   every hour    (~45 calls)
//   mid   the rest of the next 30 days    every 3 hours (~65 calls)
//   deep  one vessel at a time, 180 days + discovery, about once a day
//   sib   the deep sweep also probes other directions every 4 days: about
//         1,100 calls fleet-wide, which alone made a daily deep impossible
// Deep work used to be one 5-hour run that hit the job timeout every day
// and held up the frequent run meanwhile. Now it yields before every call.
// Hourly since 2026-12-29 by request: well under the quota, four calls a
// minute at most, and idle for much of the day.
const LOOP_INTERVAL_MS = 15000;
const NEAR_LOOP_DAYS = 5;
const NEAR_EVERY_MS = 60 * 60000;
const MID_EVERY_MS = 180 * 60000;
const DEEP_EVERY_MS = 22 * 3600000;
const SIBLING_EVERY_MS = 94 * 3600000;
// One vessel at a time, so the probes never bunch up on a single day
const SIBLING_GAP_MS = 3600000;

async function markDone(key) {
  await sbUpsert('config', [{
    key: 'sync:' + key, value: new Date().toISOString()
  }], 'key');
}

async function runLoop(minutes) {
  const deadline = Date.now() + minutes * 60000;
  callInterval = peakInterval = LOOP_INTERVAL_MS;
  fixedInterval = true;
  const { data: cfg } = await sb
    .from('config').select('key,value').like('key', 'sync:%');
  const done = {};
  (cfg || []).forEach(r => {
    done[r.key.slice(5)] = Date.parse(r.value) || 0;
  });
  const age = k => Date.now() - (done[k] || 0);
  const finish = async k => { done[k] = Date.now(); await markDone(k); };

  let near = new Set();
  let inNear = false;
  class Deadline extends Error {}

  const nearSweep = async () => {
    inNear = true;
    const startedAt = Date.now();
    const seen = new Set();
    try {
      await syncSchedules({
        discover: false, aheadDays: NEAR_LOOP_DAYS, track: seen });
    } finally { inNear = false; }
    near = seen;
    await finish('near');
    // Count the period from the start so the sweep's own length
    // does not stretch it
    done.near = startedAt;
  };

  beforeCall = async () => {
    if (inNear) return;
    if (Date.now() > deadline) throw new Deadline();
    if (age('near') >= NEAR_EVERY_MS) await nearSweep();
  };

  try {
    await nearSweep();
    while (Date.now() < deadline) {
      if (age('near') >= NEAR_EVERY_MS) { await nearSweep(); continue; }
      if (age('mid') >= MID_EVERY_MS) {
        await syncSchedules({
          discover: false, aheadDays: 30, skip: new Set(near) });
        await finish('mid');
        continue;
      }
      const { data: ships } = await sb.from('ships').select('code');
      const next = (ships || []).map(s => s.code)
        .sort((a, b) => age('deep:' + b) - age('deep:' + a))[0];
      if (next && age('deep:' + next) >= DEEP_EVERY_MS) {
        const siblings = age('sib:' + next) >= SIBLING_EVERY_MS
          && ships.every(s => age('sib:' + s.code) >= SIBLING_GAP_MS);
        await syncSchedules({
          discover: true, holes: true, siblings,
          aheadDays: HORIZON_DAYS, vessels: next });
        if (siblings) await finish('sib:' + next);
        await finish('deep:' + next);
        continue;
      }
      // Separate site (ekmtc.com), so it does not touch the gateway budget
      if (age('routes') >= DEEP_EVERY_MS) {
        await syncRoutes(sb, {});
        await finish('routes');
        continue;
      }
      await sleep(20000);
    }
  } catch (e) {
    // Stopping mid-vessel is safe: each voyage is written on its own and
    // the vessel stays due, so the next run picks it up again.
    if (!(e instanceof Deadline)) throw e;
  } finally { beforeCall = null; }
  console.log('=== LOOP END ===');
}

// ── Entry Point ─────────────────────────────────────────────────────────────

async function main() {
  const mode = process.env.SYNC_MODE || 'incremental';
  const vesselCode = process.env.VESSEL_CODE || '';

  console.log(`Mode: ${mode}`);

  if (mode === 'full') {
    await initFullFetch();
    await syncRoutes(sb, {});
  } else if (mode === 'single' && vesselCode) {
    await fetchSingleVessel(vesselCode);
  } else if (mode === 'loop') {
    await runLoop(Number(process.env.LOOP_MINUTES) || 330);
  } else if (mode === 'daily') {
    // Once a day, refresh everything we hold, not just the near window.
    // The far tail used to wait for the twice-weekly long-range sweep, so
    // a revision KMTC made on a Sunday stayed invisible until Wednesday
    // — KSZ's November calls sat 13 hours out for two days. The sweep is
    // roughly three times faster since the probe cleanup, so the whole
    // horizon now fits in the daily run.
    await syncSchedules({
      discover: true, siblings: true, aheadDays: HORIZON_DAYS,
      vessels: vesselCode });
    await syncRoutes(sb, {});
  } else if (mode === 'wide') {
    // Midday and evening, while KMTC is revising: the near window only,
    // so the two extra sweeps stay cheap. The dawn run covers the rest.
    await syncSchedules({
      discover: true, aheadDays: NEAR_DAYS, vessels: vesselCode });
  } else if (mode === 'longrange') {
    // Safety net for the far tail, in case a daily run is cut short.
    // The daily sweep now covers this range too, so this normally finds
    // nothing to change.
    await syncSchedules({
      discover: false, fromDays: NEAR_DAYS, aheadDays: HORIZON_DAYS,
      vessels: vesselCode });
  } else if (mode === 'routes') {
    await syncRoutes(sb, {});
  } else if (mode === 'routes-backfill') {
    // Whole archive in one pass. It needs ~3,300 leg searches, which at the
    // module's 600ms spacing is roughly 35 minutes — inside the job timeout
    // and gentler on ekmtc.com than several truncated passes would be.
    // Neighbour labelling is off: over years of history a vessel changes
    // service repeatedly, so guessing from an adjacent voyage is worse than
    // leaving the call unlabelled.
    await syncRoutes(sb, {
      backDays: 1200, aheadDays: 700,
      maxCalls: 4500, allowNeighbour: false, prune: true
    });
  } else {
    // Frequent run: only the voyages crews actually look at
    await syncSchedules({ discover: false, aheadDays: 30 });
  }

  reportApiHealth();
}

main().catch(err => {
  console.error('FATAL:', err);
  process.exit(1);
});
