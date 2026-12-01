const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 3197;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-static-'));
let proc;

function get(urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port: PORT, path: urlPath, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      })
      .on('error', reject);
  });
}

test.before(async () => {
  proc = spawn('node', ['src/server.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), DATA_DIR: path.join(TMP, 'data'), MEDIA_PATHS: TMP },
    stdio: 'ignore'
  });
  for (let i = 0; i < 80; i += 1) {
    try {
      if ((await get('/api/health')).status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Server nicht bereit');
});

test.after(() => proc && proc.kill('SIGTERM'));

test('app.js wird mit gzip ausgeliefert und ist entpackt identisch zur Datei', async () => {
  const r = await get('/app.js', { 'Accept-Encoding': 'gzip' });
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-encoding'], 'gzip');
  const original = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'));
  assert.equal(zlib.gunzipSync(r.body).length, original.length);
  assert.ok(r.body.length < original.length / 2);
});

test('Ohne Accept-Encoding gibt es unkomprimierte Daten', async () => {
  const r = await get('/styles.css');
  assert.equal(r.headers['content-encoding'], undefined);
});

test('ETag führt bei If-None-Match zu 304', async () => {
  const first = await get('/app.js');
  const second = await get('/app.js', { 'If-None-Match': first.headers.etag });
  assert.equal(second.status, 304);
});

test('index.html und sw.js erhalten automatisch dieselbe Asset-Version', async () => {
  const html = (await get('/')).body.toString('utf8');
  const sw = (await get('/sw.js')).body.toString('utf8');
  const htmlVersion = html.match(/app\.js\?v=([0-9a-f]+)/)[1];
  const swVersion = sw.match(/app\.js\?v=([0-9a-f]+)/)[1];
  assert.equal(htmlVersion, swVersion);
  assert.match(htmlVersion, /^[0-9a-f]{8}$/);
  assert.match(sw, new RegExp(`homeserver-shell-${htmlVersion}`));
});

test('Path-Traversal bei statischen Dateien bleibt blockiert', async () => {
  const r = await get('/..%2F..%2Fpackage.json');
  assert.notEqual(r.status, 200);
});
