// Dhool edge proxy: HLS relay + poster image cache.
// Only allowlisted upstream hosts are proxied; no open-proxy use.

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const HLS_HOSTS = {
  'vz-8cf4325c-bc5.b-cdn.net': { referer: 'https://player.mediadelivery.net/', tag: 'bunny' },
  'media.vibrantpulselab.com': { referer: 'https://player.vibrantpulselab.com/', tag: 'jw' },
};

const IMG_HOSTS = {
  'www.tamildhool.tech': { referer: 'https://www.tamildhool.tech/', path: /^\/wp-content\/uploads\// },
  'media.vibrantpulselab.com': { referer: 'https://player.vibrantpulselab.com/', path: /^\/thumbs\// },
  'vz-8cf4325c-bc5.b-cdn.net': { referer: 'https://player.mediadelivery.net/', path: /\/thumbnail\.jpg$/ },
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS },
  });
}

function safeUrl(raw) {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return null;
    return u;
  } catch {
    return null;
  }
}

function rewritePlaylist(text, baseUrl, tag) {
  const wrap = (abs) => `/hls?u=${encodeURIComponent(abs)}&t=${tag}`;
  return text
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (m, uri) => {
          try {
            const abs = new URL(uri, baseUrl);
            if (HLS_HOSTS[abs.hostname]) return `URI="${wrap(abs.href)}"`;
          } catch {}
          return m;
        });
      }
      try {
        const abs = new URL(t, baseUrl);
        if (HLS_HOSTS[abs.hostname]) return wrap(abs.href);
      } catch {}
      return line;
    })
    .join('\n');
}

async function handleHls(request, url) {
  const target = safeUrl(url.searchParams.get('u'));
  if (!target) return json({ error: 'bad_url' }, 400);
  const cfg = HLS_HOSTS[target.hostname];
  if (!cfg) return json({ error: 'host_not_allowed' }, 403);

  const headers = {
    'User-Agent': UA,
    'Referer': cfg.referer,
    'Accept': '*/*',
  };
  const range = request.headers.get('Range');
  if (range) headers['Range'] = range;

  let up;
  try {
    up = await fetch(target.href, { headers, redirect: 'follow' });
  } catch (e) {
    return json({ error: 'upstream_unreachable' }, 502);
  }
  if (!up.ok && up.status !== 206) {
    return json({ error: `upstream_${up.status}` }, 502);
  }

  const ct = up.headers.get('content-type') || '';
  const isPlaylist = /mpegurl/i.test(ct) || target.pathname.toLowerCase().endsWith('.m3u8');
  if (isPlaylist) {
    const text = await up.text();
    const body = rewritePlaylist(text, target, cfg.tag);
    return new Response(body, {
      status: 200,
      headers: {
        ...CORS,
        'content-type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'cache-control': 'public, max-age=10',
      },
    });
  }

  const outHeaders = {
    ...CORS,
    'content-type': ct || 'video/mp2t',
    'cache-control': 'public, max-age=31536000, immutable',
  };
  const len = up.headers.get('content-length');
  if (len) outHeaders['content-length'] = len;
  return new Response(up.body, { status: 200, headers: outHeaders });
}

async function handleImg(request, url, ctx) {
  const target = safeUrl(url.searchParams.get('u'));
  if (!target) return json({ error: 'bad_url' }, 400);
  const cfg = IMG_HOSTS[target.hostname];
  if (!cfg || !cfg.path.test(target.pathname)) return json({ error: 'host_not_allowed' }, 403);

  const cache = caches.default;
  const cacheKey = new Request(`${url.origin}/img?u=${encodeURIComponent(target.href)}`, { method: 'GET' });
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  let up;
  try {
    up = await fetch(target.href, {
      headers: {
        'User-Agent': UA,
        'Referer': cfg.referer,
        'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      },
      redirect: 'follow',
    });
  } catch (e) {
    return json({ error: 'upstream_unreachable' }, 502);
  }
  if (!up.ok) return json({ error: `upstream_${up.status}` }, 502);

  const ct = up.headers.get('content-type') || 'image/jpeg';
  const resp = new Response(up.body, {
    status: 200,
    headers: {
      ...CORS,
      'content-type': ct,
      'cache-control': 'public, max-age=604800, immutable',
    },
  });
  ctx.waitUntil(cache.put(cacheKey, resp.clone()).catch(() => {}));
  return resp;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return json({ error: 'method_not_allowed' }, 405);
    }

    if (url.pathname === '/hls') return handleHls(request, url);
    if (url.pathname === '/img') return handleImg(request, url, ctx);
    if (url.pathname === '/health') {
      return json({ ok: true, service: 'dhool-edge', time: new Date().toISOString() });
    }
    return json({ service: 'dhool-edge', endpoints: ['/hls?u=&t=', '/img?u=', '/health'] }, 200);
  },
};
