const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 3196;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-sec-'));
let proc;
let logs = '';

function request(method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: PORT, method, path: urlPath, headers },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, body: data, headers: res.headers }));
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function waitHealth() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const r = await request('GET', '/api/health');
      if (r.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Server nicht bereit');
}

test.before(async () => {
  proc = spawn('node', ['src/server.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR: path.join(TMP, 'data'),
      DASHBOARD_PASSWORD: '',
      ALLOW_DOCKER_CONTROL: 'true',
      ALLOW_FILE_WRITE: 'true',
      MEDIA_PATHS: TMP
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  proc.stdout.on('data', (d) => (logs += d));
  proc.stderr.on('data', (d) => (logs += d));
  await waitHealth();
});

test.after(() => proc && proc.kill('SIGTERM'));

const json = { 'Content-Type': 'application/json' };

test('POST mit fremder Origin wird mit 403 abgelehnt', async () => {
  const r = await request('POST', '/api/files/mkdir', {
    headers: { ...json, Origin: 'http://evil.example' },
    body: JSON.stringify({ path: TMP, name: 'x' })
  });
  assert.equal(r.status, 403);
});

test('POST mit passender Origin und ohne Origin wird nicht per Origin-Check geblockt', async () => {
  const same = await request('POST', '/api/files/mkdir', {
    headers: { ...json, Origin: `http://127.0.0.1:${PORT}` },
    body: JSON.stringify({ path: TMP, name: 'same-origin' })
  });
  assert.notEqual(same.status, 403);
  const none = await request('POST', '/api/files/mkdir', {
    headers: json,
    body: JSON.stringify({ path: TMP, name: 'no-origin' })
  });
  assert.notEqual(none.status, 403);
});

test('GET mit fremder Origin bleibt erlaubt (nur schreibende Methoden geprüft)', async () => {
  const r = await request('GET', '/api/auth/status', { headers: { Origin: 'http://evil.example' } });
  assert.equal(r.status, 200);
});

test('WebSocket-Upgrade mit fremder Origin wird abgelehnt', async () => {
  const status = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: PORT,
      path: '/ws/terminal',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': Buffer.from('0123456789abcdef').toString('base64'),
        Origin: 'http://evil.example'
      }
    });
    req.on('response', (res) => resolve(res.statusCode));
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 403);
});

test('Ohne Passwort aber mit aktiver Steuerung: Warnung im Log und Flag im Status', async () => {
  assert.match(logs, /\[SICHERHEIT\]/);
  const r = await request('GET', '/api/auth/status');
  const data = JSON.parse(r.body);
  assert.equal(data.authEnabled, false);
  assert.equal(data.insecureControls, true);
});
