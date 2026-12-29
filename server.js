'use strict';

// Dhool API: builds a TV guide from tamildhool.tech (via Bloodbrowser to pass
// Cloudflare) and hands the TV app ready-to-play, edge-proxied stream sources.

const http = require('http');
const path = require('path');
const { execFile } = require('child_process');

const PORT = process.env.PORT || 10000;
const WP = 'https://www.tamildhool.tech/wp-json/wp/v2';
const EDGE = (process.env.EDGE_BASE || 'https://dhool-api.xelevate.workers.dev').replace(/\/+$/, '');
const BB_BIN = path.join(__dirname, 'node_modules', '.bin', 'blood-browser');

const HOME_TTL_MS = 4 * 60 * 1000;
const CATS_TTL_MS = 6 * 60 * 60 * 1000;
const BB_TIMEOUT_MS = 45000;
const POSTS_PER_CHANNEL = 24;
const MAX_DATES = 5;
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const CHANNELS = [
  { key: 'sun', name: 'Sun TV', root: 29, serialRoot: 30, showRoot: 83 },
  { key: 'vijay', name: 'Vijay TV', root: 2, serialRoot: 3, showRoot: 26 },
  { key: 'zee', name: 'Zee Tamil', root: 16, serialRoot: 17, showRoot: 88 },
  { key: 'sony', name: 'Sony Vizha', root: 633, serialRoot: 635, showRoot: 636 },
];

// ---------------------------------------------------------------------------
// Small helpers

class Limiter {
  constructor(max) {
    this.max = max;
    this.active = 0;
    this.queue = [];
  }
  run(fn) {
    return new Promise((resolve, reject) => {
      this.queue.push({ fn, resolve, reject });
      this.drain();
    });
  }
  drain() {
    while (this.active < this.max && this.queue.length) {
      const job = this.queue.shift();
      this.active++;
      Promise.resolve()
        .then(job.fn)
        .then(job.resolve, job.reject)
        .finally(() => {
          this.active--;
          this.drain();
        });
    }
  }
}

const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  laquo: '\u00ab',
  raquo: '\u00bb',
};

function decodeEntities(input) {
  return String(input || '')
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => {
      try {
        return String.fromCodePoint(parseInt(n, 16));
      } catch {
        return m;
      }
    })
    .replace(/&#(\d+);/g, (m, n) => {
      try {
        return String.fromCodePoint(parseInt(n, 10));
      } catch {
        return m;
      }
    })
    .replace(/&([a-z]+);/gi, (m, n) => {
      const v = ENTITIES[n.toLowerCase()];
      return v === undefined ? m : v;
    });
}

function istToday() {
  return new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
}

function send(res, status, body, extraHeaders) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store',
  };
  if (extraHeaders) Object.assign(headers, extraHeaders);
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, headers);
  res.end(payload);
}

// ---------------------------------------------------------------------------
// Bloodbrowser (headless browser that clears Cloudflare)

const bbLimit = new Limiter(1);

function runBB(format, target, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      BB_BIN,
      [format, target],
      { timeout: timeoutMs || BB_TIMEOUT_MS, maxBuffer: 48 * 1024 * 1024, killSignal: 'SIGKILL', env: process.env },
      (err, stdout, stderr) => {
        if (err) {
          const why = err.killed ? 'blood-browser timeout' : `blood-browser exit ${err.code}`;
          return reject(new Error(`${why}: ${String(stderr || err.message || '').trim().slice(0, 160)}`));
        }
        resolve(String(stdout || ''));
      }
    );
  });
}

function parseJsonLoose(raw) {
  let text = String(raw || '').trim();
  if (!text) throw new Error('empty blood-browser output');
  if (text[0] !== '[' && text[0] !== '{') {
    const m = text.match(/<pre[^>]*>([\s\S]*?)<\/pre>/i);
    if (m) text = decodeEntities(m[1]).trim();
  }
  try {
    return JSON.parse(text);
  } catch {
    const start = text.search(/[[{]/);
    if (start > 0) {
      const end = Math.max(text.lastIndexOf(']'), text.lastIndexOf('}'));
      if (end > start) return JSON.parse(text.slice(start, end + 1));
    }
    throw new Error('blood-browser returned non-JSON');
  }
}

async function bbJson(target, opts) {
  const timeoutMs = (opts && opts.timeout) || BB_TIMEOUT_MS;
  const retries = opts && typeof opts.retries === 'number' ? opts.retries : 1;
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const raw = await bbLimit.run(() => runBB('text', target, timeoutMs));
      return parseJsonLoose(raw);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// Guide builder

const state = {
  data: null,
  at: 0,
  building: null,
  lastError: null,
  channelCache: {}, // last good raw posts per channel
  catInfo: null,
  catAt: 0,
  posterCache: new Map(), // media id -> source_url
  skipped: 0,
  warnings: [],
};

function hlsProxy(upstream, tag) {
  return `${EDGE}/hls?u=${encodeURIComponent(upstream)}&t=${tag}`;
}

function imageProxy(upstream) {
  return `${EDGE}/img?u=${encodeURIComponent(upstream)}`;
}

async function loadCategories() {
  if (state.catInfo && Date.now() - state.catAt < CATS_TTL_MS) return state.catInfo;

  const all = [];
  for (let page = 1; page <= 8; page++) {
    const url = `${WP}/categories?per_page=100&page=${page}&orderby=id&order=asc&_fields=id,name,slug,parent,count`;
    let batch;
    try {
      batch = await bbJson(url, { timeout: 40000, retries: 1 });
    } catch (e) {
      if (page === 1) throw e;
      break;
    }
    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    if (batch.length < 100) break;
  }
  if (!all.length) throw new Error('category list empty');

  const byParent = new Map();
  for (const c of all) {
    if (!c || !c.id) continue;
    if (!byParent.has(c.parent)) byParent.set(c.parent, []);
    byParent.get(c.parent).push(c);
  }
  const catById = new Map(all.map((c) => [c.id, c]));

  const channelCats = {};
  for (const ch of CHANNELS) {
    const ids = new Set([ch.root]);
    const stack = [ch.root];
    while (stack.length) {
      const id = stack.pop();
      for (const child of byParent.get(id) || []) {
        if (!ids.has(child.id)) {
          ids.add(child.id);
          stack.push(child.id);
        }
      }
    }
    channelCats[ch.key] = { ch, ids: [...ids], byParent, catById };
  }

  state.catInfo = { all, byParent, catById, channelCats };
  state.catAt = Date.now();
  return state.catInfo;
}

function deriveMeta(post, ch, info) {
  const cats = Array.isArray(post.categories) ? post.categories : [];
  const catOf = (id) => info.catById.get(id);

  let showCat = null;
  let kind = '';
  for (const id of cats) {
    const c = catOf(id);
    if (c && c.parent === ch.showRoot) {
      showCat = c;
      kind = 'Show';
      break;
    }
  }
  if (!showCat) {
    for (const id of cats) {
      const c = catOf(id);
      if (c && c.parent === ch.serialRoot) {
        showCat = c;
        kind = 'Serial';
        break;
      }
    }
  }

  const title = decodeEntities((post.title && post.title.rendered) || '');
  const parts = title.split('|').map((s) => s.trim()).filter(Boolean);
  const show = showCat ? decodeEntities(showCat.name) : parts[0] || 'Untitled';
  if (!kind) kind = /show/i.test(parts[parts.length - 1] || '') ? 'Show' : 'Serial';
  return { show, kind };
}

function extractSources(html) {
  const out = [];
  if (!html) return out;

  let jw = null;
  for (const re of [
    /vibrantpulselab\.com\/thumbs\/([0-9a-f]{16})/i,
    /media\.vibrantpulselab\.com\/([0-9a-f]{16})\//i,
    /PBVIDEO[\s\S]{0,1500}?[?&]video=([0-9a-f]{16})\b/i,
    /[?&]video=([0-9a-f]{16})(?![0-9a-f-])/i,
  ]) {
    const m = html.match(re);
    if (m) {
      jw = m[1].toLowerCase();
      break;
    }
  }

  let bunny = null;
  for (const re of [
    /vz-[a-z0-9-]+\.b-cdn\.net\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
    /mediadelivery\.net\/(?:embed\/\d+\/)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
    /BUNNY-AUTODL[\s\S]{0,1500}?[?&]video=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
    /[?&]video=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i,
  ]) {
    const m = html.match(re);
    if (m) {
      bunny = m[1].toLowerCase();
      break;
    }
  }

  // Prefer 720p Vibrantpulse first, fall back to Bunny stream.
  if (jw) {
    out.push({
      url: hlsProxy(`https://media.vibrantpulselab.com/${jw}/playlist.m3u8`, 'jw'),
      provider: 'Vibrant',
      quality: '720p',
    });
  }
  if (bunny) {
    out.push({
      url: hlsProxy(`https://vz-8cf4325c-bc5.b-cdn.net/${bunny}/playlist.m3u8`, 'bunny'),
      provider: 'Bunny',
      quality: '480p',
    });
  }
  return out;
}

async function attachPosters(mediaIds) {
  const missing = [...new Set(mediaIds)].filter((id) => id && !state.posterCache.has(id));
  for (let i = 0; i < missing.length; i += 80) {
    const chunk = missing.slice(i, i + 80);
    try {
      const res = await bbJson(`${WP}/media?include=${chunk.join(',')}&per_page=100&_fields=id,source_url`, {
        timeout: 40000,
        retries: 1,
      });
      if (Array.isArray(res)) {
        for (const m of res) {
          if (m && m.id) state.posterCache.set(m.id, m.source_url || '');
        }
        for (const id of chunk) if (!state.posterCache.has(id)) state.posterCache.set(id, '');
      }
    } catch (e) {
      state.warnings.push(`media: ${String(e.message || e).slice(0, 100)}`);
    }
  }
}

async function buildHome() {
  const info = await loadCategories();
  const warnings = [];

  const postsByChannel = {};
  await Promise.all(
    CHANNELS.map(async (ch) => {
      const ids = info.channelCats[ch.key].ids;
      const url = `${WP}/posts?categories=${ids.join(',')}&per_page=${POSTS_PER_CHANNEL}&_fields=id,date,title,link,featured_media,categories,content`;
      try {
        const posts = await bbJson(url, { timeout: 50000, retries: 1 });
        if (!Array.isArray(posts)) throw new Error('posts response was not a list');
        postsByChannel[ch.key] = posts;
        state.channelCache[ch.key] = posts;
      } catch (e) {
        warnings.push(`${ch.key}: ${String(e.message || e).slice(0, 100)}`);
        postsByChannel[ch.key] = Array.isArray(state.channelCache[ch.key]) ? state.channelCache[ch.key] : [];
      }
    })
  );

  const rawEpisodes = [];
  const mediaIds = [];
  let skipped = 0;

  for (const ch of CHANNELS) {
    const posts = postsByChannel[ch.key] || [];
    for (const p of posts) {
      if (!p || !p.id) continue;
      const date = String(p.date || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      const html = (p.content && p.content.rendered) || '';
      const sources = extractSources(html);
      if (!sources.length) {
        skipped++;
        continue;
      }
      const meta = deriveMeta(p, ch, info.channelCats[ch.key]);
      const title = decodeEntities((p.title && p.title.rendered) || '');
      const mediaId = Number(p.featured_media) || 0;
      if (mediaId) mediaIds.push(mediaId);
      rawEpisodes.push({
        channel: ch.key,
        ts: String(p.date || ''),
        mediaId,
        ep: {
          id: p.id,
          title,
          show: meta.show,
          kind: meta.kind,
          date,
          poster: null,
          sources,
          link: p.link || null,
        },
      });
    }
  }

  try {
    await attachPosters(mediaIds);
  } catch (e) {
    warnings.push(`posters: ${String(e.message || e).slice(0, 100)}`);
  }

  const allDates = [...new Set(rawEpisodes.map((e) => e.ep.date))].sort().reverse();
  const dateChannels = new Map();
  for (const row of rawEpisodes) {
    if (!dateChannels.has(row.ep.date)) dateChannels.set(row.ep.date, new Set());
    dateChannels.get(row.ep.date).add(row.channel);
  }
  // Older days only have one channel because each channel fetch is capped;
  // keep days that look complete, falling back to raw dates if none qualify.
  const coveredDates = allDates.filter((d) => dateChannels.get(d).size >= 2);
  const dates = (coveredDates.length ? coveredDates : allDates).slice(0, MAX_DATES);
  const allowedDates = new Set(dates);
  const today = istToday();
  const defaultDate = dates.includes(today) ? today : dates[0] || today;

  const days = {};
  for (const d of dates) {
    days[d] = {};
    for (const ch of CHANNELS) days[d][ch.key] = [];
  }
  for (const row of rawEpisodes) {
    if (!allowedDates.has(row.ep.date)) continue;
    const posterSrc = row.mediaId ? state.posterCache.get(row.mediaId) : '';
    row.ep.poster = posterSrc ? imageProxy(posterSrc) : null;
    row.ep._ts = row.ts;
    days[row.ep.date][row.channel].push(row.ep);
  }
  for (const d of dates) {
    for (const ch of CHANNELS) {
      days[d][ch.key].sort((a, b) => (a._ts < b._ts ? 1 : a._ts > b._ts ? -1 : 0));
      for (const ep of days[d][ch.key]) delete ep._ts;
    }
  }

  state.skipped = skipped;
  state.warnings = warnings;

  return {
    updatedAt: new Date().toISOString(),
    today,
    defaultDate,
    dates,
    channels: CHANNELS.map((c) => ({ key: c.key, name: c.name })),
    days,
    warnings: warnings.length ? warnings : undefined,
  };
}

async function getHome() {
  const now = Date.now();
  if (state.data && now - state.at < HOME_TTL_MS) return state.data;
  if (state.building) return state.building;

  state.building = (async () => {
    try {
      const data = await buildHome();
      state.data = data;
      state.at = Date.now();
      state.lastError = null;
      return data;
    } catch (e) {
      state.lastError = String(e.message || e).slice(0, 200);
      if (state.data) return { ...state.data, stale: true };
      throw e;
    } finally {
      state.building = null;
    }
  })();
  return state.building;
}

// ---------------------------------------------------------------------------
// HTTP server

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return send(res, 405, { error: 'method_not_allowed' });
  }

  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return send(res, 400, { error: 'bad_request' });
  }

  if (url.pathname === '/' || url.pathname === '/api') {
    return send(res, 200, {
      service: 'dhool-api',
      endpoints: ['/api/home', '/api/health'],
      source: 'https://www.tamildhool.tech',
    });
  }

  if (url.pathname === '/api/health') {
    return send(res, 200, {
      ok: true,
      service: 'dhool-api',
      time: new Date().toISOString(),
      cached: !!state.data,
      cacheAgeSec: state.data ? Math.round((Date.now() - state.at) / 1000) : null,
      lastError: state.lastError,
      today: state.data ? state.data.today : istToday(),
      dates: state.data ? state.data.dates : [],
      skipped: state.skipped,
      warnings: state.warnings.slice(0, 4),
      edge: EDGE,
    });
  }

  if (url.pathname === '/api/_probe') {
    const t0 = Date.now();
    try {
      const r = await fetch('https://video.maskr.blog/F8hHxDCQLgifHxZOeaPI', {
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
        redirect: 'manual',
      });
      const loc = r.headers.get('location') || '';
      const out = { status: r.status, host: loc ? new URL(loc).hostname : null, ms: Date.now() - t0 };
      if (loc) {
        const r2 = await fetch(loc, { headers: { 'User-Agent': UA, Referer: 'https://www.google.com/' }, redirect: 'manual' });
        out.step2 = { status: r2.status, loc: (r2.headers.get('location') || '').slice(0, 60), cookies: r2.headers.getSetCookie ? r2.headers.getSetCookie().length : 0 };
      }
      return send(res, 200, out);
    } catch (e) {
      return send(res, 200, { error: String((e && e.cause && e.cause.code) || e.message || e), ms: Date.now() - t0 });
    }
  }

  if (url.pathname === '/api/home') {
    try {
      const data = await getHome();
      return send(res, 200, data);
    } catch (e) {
      return send(res, 502, {
        error: 'guide_unavailable',
        message: 'Could not load the TV guide right now.',
        detail: String(e.message || e).slice(0, 180),
      });
    }
  }

  return send(res, 404, { error: 'not_found' });
});

server.requestTimeout = 120000;
server.headersTimeout = 30000;

server.listen(PORT, () => {
  console.log(`dhool-api listening on ${PORT} (edge: ${EDGE}, UA: ${UA.slice(0, 24)})`);
});
