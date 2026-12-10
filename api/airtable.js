// 505getfree.org Airtable proxy.
//
// GET /api/airtable?table=news&limit=3   -> published news posts, newest first
// GET /api/airtable?table=resources      -> active resource directory entries
//
// The Airtable token lives only in the Vercel environment variable
// AIRTABLE_TOKEN and is used here, on the server. It is never sent to the
// browser. Only the two fixed queries below can be run; visitors cannot
// choose the base, table, fields or filter.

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
  },
};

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

  // Cache at Vercel's edge for 5 minutes so Airtable isn't hit on every visit.
  res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
  return res.status(200).json({ records: records.slice(0, limit) });
};
