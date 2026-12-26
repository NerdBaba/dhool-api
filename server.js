const http = require('http');
const path = require('path');
const { execFile } = require('child_process');

const PORT = process.env.PORT || 10000;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function send(res, status, body, type) {
  res.writeHead(status, {
    'Content-Type': type || 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store'
  });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

async function probe(url, headers) {
  const t = Date.now();
  try {
    const r = await fetch(url, { headers: Object.assign({ 'User-Agent': UA, 'Accept': '*/*' }, headers || {}), redirect: 'follow' });
    const text = await r.text();
    return { status: r.status, ms: Date.now() - t, ct: r.headers.get('content-type'), len: text.length, head: text.slice(0, 260) };
  } catch (e) {
    return { err: String(e), ms: Date.now() - t };
  }
}

function runBB(format, target, timeout) {
  return new Promise((resolve) => {
    const bin = path.join(__dirname, 'node_modules', '.bin', 'blood-browser');
    const t = Date.now();
    execFile(bin, [format, target], { timeout: timeout || 60000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ms: Date.now() - t, code: err ? (err.code || String(err)) : 0, killed: !!(err && err.killed), stdout: String(stdout), stderr: String(stderr) });
    });
  });
}
function probeBB(target) {
  return runBB('html', target, 50000).then((r) => ({ ms: r.ms, code: r.code, killed: r.killed, stdout: r.stdout.slice(0, 900), stderr: r.stderr.slice(0, 900) }));
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    return res.end();
  }
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/bb' && url.searchParams.get('key') === 'dhool-dev') {
    const target = url.searchParams.get('url');
    const format = url.searchParams.get('format') || 'text';
    const r = await runBB(format, target, 60000);
    return send(res, 200, { ms: r.ms, code: r.code, killed: r.killed, len: r.stdout.length, stdout: r.stdout.slice(0, 2500), stderr: r.stderr.slice(0, 1200) });
  }
  if (url.pathname === '/api/imgtest' && url.searchParams.get('key') === 'dhool-dev') {
    const target = url.searchParams.get('url');
    const t = Date.now();
    try {
      const r = await fetch(target, { headers: { 'User-Agent': UA, 'Accept': 'image/avif,image/webp,image/*,*/*;q=0.8', 'Referer': 'https://www.tamildhool.tech/' } });
      const buf = Buffer.from(await r.arrayBuffer());
      return send(res, 200, { status: r.status, ms: Date.now() - t, ct: r.headers.get('content-type'), bytes: buf.length });
    } catch (e) { return send(res, 200, { err: String(e), ms: Date.now() - t }); }
  }
  if (url.pathname === '/api/health') {
    const [wp, home, bunny] = await Promise.all([
      probe('https://www.tamildhool.tech/wp-json/wp/v2/posts?per_page=1&_fields=id,date,title,link'),
      probe('https://www.tamildhool.tech/'),
      probe('https://vz-8cf4325c-bc5.b-cdn.net/cc43d109-72af-4a30-bce2-e6e5299c536a/playlist.m3u8', { Referer: 'https://player.mediadelivery.net/' })
    ]);
    const out = { ok: true, t: new Date().toISOString(), region: process.env.RENDER_REGION || null, checks: { wp, home, bunny } };
    if (url.searchParams.get('bb')) {
      out.bb = await probeBB('https://www.tamildhool.tech/wp-json/wp/v2/posts?per_page=1&_fields=id,date,title,link');
    }
    return send(res, 200, out);
  }
  send(res, 404, { error: 'not_found' });
});

server.listen(PORT, () => console.log('dhool-api listening on ' + PORT));
