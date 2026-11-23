const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const PORT = 3195;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'homeserver-test-'));
const DATA_DIR = path.join(TMP_ROOT, 'data');
const MEDIA_DIR = path.join(TMP_ROOT, 'media');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(MEDIA_DIR, { recursive: true });

let serverProc;

async function waitForHealth(timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE_URL}/api/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Server did not become healthy in time');
}

test.before(async () => {
  serverProc = spawn('node', ['src/server.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR,
      ALLOW_FILE_WRITE: 'true',
      MEDIA_PATHS: MEDIA_DIR
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  await waitForHealth();
});

test.after(async () => {
  if (serverProc) serverProc.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 250));
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
});

test('Security headers include CSP and nosniff', async () => {
  const res = await fetch(`${BASE_URL}/api/health`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('content-security-policy') || '', /default-src 'self'/);
});

test('Streaming file upload writes directly to disk', async () => {
  const payload = Buffer.alloc(256 * 1024, 0x41);
  const res = await fetch(
    `${BASE_URL}/api/files/upload?dir=${encodeURIComponent(MEDIA_DIR)}&name=stream_test.bin`,
    { method: 'POST', body: payload }
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.sizeBytes, payload.length);
  const onDisk = fs.readFileSync(path.join(MEDIA_DIR, 'stream_test.bin'));
  assert.equal(onDisk.length, payload.length);
});

test('Trash retention syncs with scheduler and enforces 409 conflict', async () => {
  const schedRes = await fetch(`${BASE_URL}/api/automation/schedules`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      schedules: [{ id: 't1', name: 'Trash 14d', type: 'trash-cleanup', target: '14', time: '03:00', enabled: true }]
    })
  });
  assert.equal(schedRes.status, 200);

  const f = path.join(MEDIA_DIR, 'retention.txt');
  fs.writeFileSync(f, 'original');
  const delRes = await fetch(`${BASE_URL}/api/files/delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths: [f] })
  });
  assert.equal(delRes.status, 200);

  const trash = await (await fetch(`${BASE_URL}/api/files/trash`)).json();
  assert.equal(trash.retentionDays, 14);
  assert.equal(trash.items[0].retentionDays, 14);

  fs.writeFileSync(f, 'replacement');
  const conflictRes = await fetch(`${BASE_URL}/api/files/trash/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trashKeys: [trash.items[0].trashKey], conflictMode: 'check' })
  });
  assert.equal(conflictRes.status, 409);
});

test('LAN Speedtest endpoints (ping, download, upload)', async () => {
  const ping = await fetch(`${BASE_URL}/api/net/ping`);
  assert.equal(ping.status, 200);
  const pingData = await ping.json();
  assert.equal(pingData.ok, true);

  const dl = await fetch(`${BASE_URL}/api/net/download?mb=1`);
  assert.equal(dl.status, 200);
  const dlBuf = await dl.arrayBuffer();
  assert.equal(dlBuf.byteLength, 1024 * 1024);

  const ul = await fetch(`${BASE_URL}/api/net/upload`, {
    method: 'POST',
    body: new Uint8Array(512 * 1024)
  });
  assert.equal(ul.status, 200);
  const ulData = await ul.json();
  assert.equal(ulData.receivedBytes, 512 * 1024);
});

test('SSE stream delivers live snapshot and closes cleanly', async () => {
  const ac = new AbortController();
  const res = await fetch(`${BASE_URL}/api/stream`, { signal: ac.signal });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let text = '';
  while (!text.includes('data: {')) {
    const { done, value } = await reader.read();
    if (done) break;
    text += dec.decode(value, { stream: true });
  }
  assert.match(text, /data: \{/);
  ac.abort();
});

test('Auth cookie sets Secure flag behind HTTPS proxy', async () => {
  const auth = require('../src/auth');
  const httpCookie = auth.createSessionCookie({ headers: {}, socket: { encrypted: false } });
  const httpsCookie = auth.createSessionCookie({ headers: { 'x-forwarded-proto': 'https' }, socket: { encrypted: false } });
  assert.equal(httpCookie.includes('; Secure'), false);
  assert.equal(httpsCookie.includes('; Secure'), true);
});

test('Docker updates cache endpoint returns structured payload', async () => {
  const res = await fetch(`${BASE_URL}/api/docker/updates`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(Array.isArray(data.results), true);
  assert.equal(typeof data.updatesAvailable, 'number');
  assert.equal(typeof data.checkedImages, 'number');
});

test('Client network context detects Tailscale vs LAN access', async () => {
  const tsRes = await fetch(`${BASE_URL}/api/client/context`, {
    headers: { 'X-Forwarded-For': '100.64.41.81' }
  });
  assert.equal(tsRes.status, 200);
  const tsData = await tsRes.json();
  assert.equal(tsData.network, 'tailscale');
  assert.equal(tsData.viaTailscale, true);
  assert.equal(tsData.viaLan, false);

  const lanRes = await fetch(`${BASE_URL}/api/client/context`, {
    headers: { 'X-Forwarded-For': '192.168.178.25' }
  });
  assert.equal(lanRes.status, 200);
  const lanData = await lanRes.json();
  assert.equal(lanData.network, 'lan');
  assert.equal(lanData.viaLan, true);
  assert.equal(lanData.viaTailscale, false);
});

test('Drive Tester inspect & 4-phase benchmark execution', async () => {
  const inspRes = await fetch(`${BASE_URL}/api/storage/inspect?target=${encodeURIComponent('/')}`);
  assert.equal(inspRes.status, 200);
  const inspData = await inspRes.json();
  assert.equal(typeof inspData.smart?.healthScore, 'number');
  assert.equal(typeof inspData.hardware?.queue?.physicalBlockSize, 'number');

  const startRes = await fetch(`${BASE_URL}/api/storage/benchmark`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: '/', sizeMb: 16 })
  });
  assert.equal(startRes.status, 200);

  let statusData = null;
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 120));
    const stRes = await fetch(`${BASE_URL}/api/storage/benchmark/status`);
    assert.equal(stRes.status, 200);
    statusData = await stRes.json();
    if (!statusData.running) break;
  }

  assert(statusData && !statusData.running, 'Benchmark must finish');
  assert.equal(statusData.error, null);
  assert(statusData.result, 'Benchmark result must be present');
  assert(statusData.result.seqWrite.mbPerSec > 0, 'seqWrite.mbPerSec must be > 0');
  assert(statusData.result.seqRead.mbPerSec > 0, 'seqRead.mbPerSec must be > 0');
  assert(statusData.result.rand4kRead.iops > 0, 'rand4kRead.iops must be > 0');
  assert(statusData.result.rand4kWrite.iops > 0, 'rand4kWrite.iops must be > 0');
  assert(Array.isArray(statusData.result.rand4kRead.latency.histogram));
});
