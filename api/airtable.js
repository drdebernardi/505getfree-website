// 505getfree.org Airtable proxy.
//
// GET /api/airtable?table=news&limit=3   -> published news posts, newest first
// GET /api/airtable?table=resources      -> active resource directory entries
//
// The Airtable token lives only in the Vercel environment variable
// AIRTABLE_TOKEN and is used here, on the server. It is never sent to the
// browser. Only the two fixed queries below can be run; visitors cannot
// choose the base, table, fields or filter.
//
// Map pins: for resources, Latitude/Longitude come from Airtable when they are
// current. When a resource has an address but no coordinates, or its address has
// changed since its coordinates were entered, the pin is looked up from the
// address with the free U.S. Census geocoder. Lookups and a per-record record of
// "which address these coordinates belong to" are kept in the site's Upstash
// Redis database, so each address is looked up only once.

const BASE = 'appQ20I7mwqYDEiMo';

const QUERIES = {
  news: {
    table: 'tbloePfkHukdQr6FS',
    fields: ['Headline', 'Date', 'Body/Content', 'Photo', 'Published Status'],
    filter: '{Published Status}=1',
    sort: { field: 'Date', direction: 'desc' },
    maxRecords: 100,
  },
  resources: {
    table: 'tblebhPFf3Yl34TcO',
    fields: [
      'Organization Name', 'Description', 'Phone Number', 'Address',
      'Organization Website', 'Service Tags', 'Active Status', 'City',
      'Latitude', 'Longitude',
    ],
    filter: '{Active Status}=1',
    maxRecords: 1000,
    geocode: true,
  },
};

/* ─── Redis (Upstash REST) ─────────────────────────────────────── */
const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

async function redisPipeline(commands) {
  if (!REDIS_URL || !REDIS_TOKEN || !commands.length) return null;
  const res = await fetch(REDIS_URL.replace(/\/$/, '') + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + REDIS_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
  });
  if (!res.ok) throw new Error('Redis HTTP ' + res.status);
  return (await res.json()).map(r => (r && 'result' in r ? r.result : null));
}

/* ─── Geocoding ────────────────────────────────────────────────── */
const MAX_LOOKUPS_PER_REQUEST = 10; // keeps the function well under Vercel's time limit
const NOT_FOUND_TTL = 60 * 60 * 24; // retry addresses the Census couldn't find after a day

function cleanAddress(a) {
  return String(a || '')
    .replace(/[‘’]/g, "'")
    .replace(/,?\s*\b(suite|ste|unit|bldg|building)\b\.?\s*[\w-]+/ig, '')
    .replace(/,?\s*#\s*[\w-]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Try the address as written, then spelling variants the Census database uses
// (it stores "St. Michael's Dr" as "Saint Michaels Dr").
async function censusLookup(address) {
  const noApostrophe = address.replace(/'/g, '');
  const saint = noApostrophe.replace(/^(\d+\s+(?:[NSEW]\.?\s+)?)St\.?\s+/i, '$1Saint ');
  const variants = [...new Set([address, noApostrophe, saint])];
  for (const v of variants) {
    const g = await censusQuery(v);
    if (g) return g;
  }
  return null;
}

async function censusQuery(address) {
  const url = 'https://geocoding.geo.census.gov/geocoder/locations/onelineaddress'
    + '?benchmark=Public_AR_Current&format=json&address=' + encodeURIComponent(address);
  const r = await fetch(url, { signal: AbortSignal.timeout(3500) });
  if (!r.ok) throw new Error('Census HTTP ' + r.status);
  const j = await r.json();
  const m = j && j.result && j.result.addressMatches && j.result.addressMatches[0];
  if (!m) return null;
  return { lat: Math.round(m.coordinates.y * 1e6) / 1e6, lng: Math.round(m.coordinates.x * 1e6) / 1e6 };
}

function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }

// Returns true if every pin that needed a lookup got one (so the response can be cached normally).
async function applyPins(records) {
  const withAddr = records.filter(r => cleanAddress(r.fields.Address));
  if (!withAddr.length) return true;

  let stored = null;
  try {
    const keys = [];
    withAddr.forEach(r => keys.push('pin:' + r.id, 'geo2:' + cleanAddress(r.fields.Address).toLowerCase()));
    stored = (await redisPipeline([['MGET', ...keys]]))?.[0] || null;
  } catch (e) { console.error('Redis read failed', e); }

  const writes = [];
  const lookups = []; // { rec, addr, geoKey }

  withAddr.forEach((rec, i) => {
    const addr = cleanAddress(rec.fields.Address);
    const geoKey = 'geo2:' + addr.toLowerCase();
    const lat = num(rec.fields.Latitude), lng = num(rec.fields.Longitude);
    const baseline = stored ? parse(stored[i * 2]) : null;
    const cachedGeo = stored ? stored[i * 2 + 1] : null;

    if (lat !== null && lng !== null) {
      if (!stored) return; // no Redis: trust Airtable coordinates
      const coordsEdited = !baseline || baseline.lat !== lat || baseline.lng !== lng;
      if (coordsEdited) {
        // First time seen, or someone entered coordinates by hand: trust them.
        writes.push(['SET', 'pin:' + rec.id, JSON.stringify({ a: addr, lat, lng })]);
        return;
      }
      if (baseline.a === addr) return; // coordinates still match this address
      // Address changed but coordinates didn't: they point to the old location.
    }

    if (cachedGeo === 'none') { dropPin(rec); return; }
    const g = parse(cachedGeo);
    if (g) { setPin(rec, g); return; }
    lookups.push({ rec, addr, geoKey });
  });

  const todo = lookups.slice(0, MAX_LOOKUPS_PER_REQUEST);
  lookups.slice(MAX_LOOKUPS_PER_REQUEST).forEach(l => dropPin(l.rec));

  let complete = lookups.length <= MAX_LOOKUPS_PER_REQUEST;
  for (let i = 0; i < todo.length; i += 5) {
    await Promise.all(todo.slice(i, i + 5).map(async ({ rec, addr, geoKey }) => {
      try {
        const g = await censusLookup(addr);
        if (g) { setPin(rec, g); writes.push(['SET', geoKey, JSON.stringify(g)]); }
        else { dropPin(rec); writes.push(['SET', geoKey, 'none', 'EX', NOT_FOUND_TTL]); }
      } catch (e) {
        console.error('Geocode failed for', rec.id, e.message);
        dropPin(rec);
        complete = false;
      }
    }));
  }

  try { await redisPipeline(writes); } catch (e) { console.error('Redis write failed', e); }
  return complete;
}

function parse(v) { try { return v ? JSON.parse(v) : null; } catch (e) { return null; } }
function setPin(rec, g) { rec.fields.Latitude = g.lat; rec.fields.Longitude = g.lng; }
function dropPin(rec) { delete rec.fields.Latitude; delete rec.fields.Longitude; }

/* ─── Handler ──────────────────────────────────────────────────── */
module.exports = async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const token = process.env.AIRTABLE_TOKEN;
  const q = QUERIES[req.query.table];
  if (!q) return res.status(400).json({ error: 'Unknown table' });
  if (!token) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(503).json({ error: 'Not configured' });
  }

  const limit = Math.min(parseInt(req.query.limit, 10) || q.maxRecords, q.maxRecords);
  const records = [];
  let offset = null;

  try {
    do {
      const params = new URLSearchParams();
      q.fields.forEach(f => params.append('fields[]', f));
      params.set('filterByFormula', q.filter);
      params.set('pageSize', String(Math.min(100, limit)));
      if (q.sort) {
        params.set('sort[0][field]', q.sort.field);
        params.set('sort[0][direction]', q.sort.direction);
      }
      if (offset) params.set('offset', offset);

      const r = await fetch(`https://api.airtable.com/v0/${BASE}/${q.table}?${params}`, {
        headers: { Authorization: 'Bearer ' + token },
      });
      if (!r.ok) {
        console.error('Airtable error', r.status, await r.text());
        res.setHeader('Cache-Control', 'no-store');
        return res.status(502).json({ error: 'Upstream error' });
      }
      const data = await r.json();
      records.push(...(data.records || []));
      offset = data.offset || null;
    } while (offset && records.length < limit);
  } catch (e) {
    console.error('Airtable fetch failed', e);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(502).json({ error: 'Upstream error' });
  }

  const out = records.slice(0, limit);
  let pinsComplete = true;
  if (q.geocode) {
    try { pinsComplete = await applyPins(out); }
    catch (e) { console.error('Pin lookup failed', e); pinsComplete = false; }
  }

  // Cache at Vercel's edge for 5 minutes so Airtable isn't hit on every visit.
  // If some pins are still being looked up, cache briefly so they appear soon.
  res.setHeader('Cache-Control', pinsComplete
    ? 'public, s-maxage=300, stale-while-revalidate=600'
    : 'public, s-maxage=30');
  return res.status(200).json({ records: out });
};
