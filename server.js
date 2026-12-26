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

function probeBB(target) {
  return new Promise((resolve) => {
    const bin = path.join(__dirname, 'node_modules', '.bin', 'blood-browser');
    const t = Date.now();
    execFile(bin, ['html', target], { timeout: 50000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ms: Date.now() - t, code: err ? (err.code || String(err)) : 0, killed: !!(err && err.killed), stdout: String(stdout).slice(0, 900), stderr: String(stderr).slice(0, 900) });
    });
  });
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
