const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-vapid-'));
const { loadOrCreateVapidKeys, createVapidAuthHeader, encryptWebPushPayload } = require('../src/webpush');

test('VAPID-Schlüssel werden erzeugt, gespeichert und sind 65-Byte P-256', () => {
  const k1 = loadOrCreateVapidKeys();
  const k2 = loadOrCreateVapidKeys();
  assert.equal(k1.publicKey, k2.publicKey);
  const raw = Buffer.from(k1.publicKey, 'base64url');
  assert.equal(raw.length, 65);
  assert.equal(raw[0], 0x04);
});

test('createVapidAuthHeader erzeugt gültiges ES256-JWT', () => {
  const keys = loadOrCreateVapidKeys();
  const hdr = createVapidAuthHeader('https://web.push.apple.com/QABCD123', keys);
  assert.match(hdr, /^vapid t=[^.]+\.[^.]+\.[^,]+, k=/);
  const token = hdr.match(/t=([^,]+)/)[1];
  const [h, c, sig] = token.split('.');
  const claims = JSON.parse(Buffer.from(c, 'base64url').toString('utf8'));
  assert.equal(claims.aud, 'https://web.push.apple.com');
  assert.equal(Buffer.from(sig, 'base64url').length, 64);
  assert.equal(JSON.parse(Buffer.from(h, 'base64url').toString('utf8')).alg, 'ES256');
});

test('encryptWebPushPayload lässt sich nach RFC 8291 aes128gcm entschlüsseln', () => {
  const ua = crypto.createECDH('prime256v1');
  const uaPub = ua.generateKeys();
  const authSecret = crypto.randomBytes(16);

  const sub = {
    endpoint: 'https://web.push.apple.com/test',
    keys: { p256dh: uaPub.toString('base64url'), auth: authSecret.toString('base64url') }
  };

  const payload = JSON.stringify({ title: 'Akku kritisch', body: '10% verbleibend' });
  const packet = encryptWebPushPayload(sub, payload);

  // Header parsen: salt(16) + rs(4) + idlen(1) + asPub(65)
  const salt = packet.subarray(0, 16);
  const idLen = packet[20];
  assert.equal(idLen, 65);
  const asPub = packet.subarray(21, 21 + idLen);
  const cipherAndTag = packet.subarray(21 + idLen);
  const ciphertext = cipherAndTag.subarray(0, cipherAndTag.length - 16);
  const tag = cipherAndTag.subarray(cipherAndTag.length - 16);

  const shared = ua.computeSecret(asPub);
  const ikm = Buffer.from(
    crypto.hkdfSync('sha256', shared, authSecret, Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]), 32)
  );
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));

  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  assert.equal(plain[plain.length - 1], 0x02);
  assert.equal(plain.subarray(0, plain.length - 1).toString('utf8'), payload);
});

const http = require('node:http');
const { spawn } = require('node:child_process');

test('Server Web-Push Endpunkte (VAPID-Key, Subscribe, Unsubscribe) funktionieren End-to-End', async () => {
  const port = 3198;
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-wp-srv-'));
  const proc = spawn('node', ['src/server.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, PORT: String(port), DATA_DIR: tmpData, MEDIA_PATHS: tmpData },
    stdio: 'ignore'
  });
  const req = (method, pth, body) =>
    new Promise((resolve, reject) => {
      const r = http.request(
        { host: '127.0.0.1', port, method, path: pth, headers: body ? { 'Content-Type': 'application/json' } : {} },
        (res) => {
          let d = '';
          res.on('data', (c) => (d += c));
          res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(d || '{}') }));
        }
      );
      r.on('error', reject);
      if (body) r.write(JSON.stringify(body));
      r.end();
    });
  try {
    for (let i = 0; i < 60; i += 1) {
      try {
        if ((await req('GET', '/api/health')).status === 200) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    const keyRes = await req('GET', '/api/notifications/push/vapid-public-key');
    assert.equal(keyRes.status, 200);
    assert.ok(keyRes.json.publicKey.length > 40);

    const ep = 'https://web.push.apple.com/QTEST123';
    const subRes = await req('POST', '/api/notifications/push/subscribe', {
      endpoint: ep,
      keys: { p256dh: 'BOr7', auth: 'abc' }
    });
    assert.equal(subRes.status, 200);
    assert.equal(subRes.json.ok, true);
    assert.equal(subRes.json.count, 1);

    const unsubRes = await req('POST', '/api/notifications/push/unsubscribe', { endpoint: ep });
    assert.equal(unsubRes.status, 200);
    assert.equal(unsubRes.json.count, 0);
  } finally {
    proc.kill('SIGTERM');
  }
});
