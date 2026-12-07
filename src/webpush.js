// VAPID Web-Push (RFC 8291 aes128gcm + RFC 8292 VAPID ES256) rein mit Node crypto, ohne externe Pakete.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const VAPID_FILE = path.join(DATA_DIR, 'vapid.json');

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function loadOrCreateVapidKeys() {
  try {
    if (fs.existsSync(VAPID_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
      if (parsed?.publicKey && parsed?.privateKeyPem && parsed?.publicKeyPem) {
        return parsed;
      }
    }
  } catch {
    // neu erzeugen
  }

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  // Unkomprimierter P-256 Punkt (0x04 || X || Y) = 65 Bytes für applicationServerKey
  const rawPub = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url')
  ]);
  const keys = {
    publicKey: b64url(rawPub),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' })
  };
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(VAPID_FILE, JSON.stringify(keys, null, 2), { mode: 0o600 });
  } catch {
    // falls DATA_DIR schreibgeschützt
  }
  return keys;
}

function derToRawEcdsa(derSig) {
  // ASN.1 DER SEQUENCE { INTEGER r, INTEGER s } -> 64 Byte (r || s)
  let offset = 2;
  if (derSig[1] & 0x80) offset += derSig[1] & 0x7f;
  const rLen = derSig[offset + 1];
  const rBytes = derSig.subarray(offset + 2, offset + 2 + rLen);
  offset += 2 + rLen;
  const sLen = derSig[offset + 1];
  const sBytes = derSig.subarray(offset + 2, offset + 2 + sLen);

  const pad32 = (buf) => {
    const clean = buf[0] === 0 && buf.length > 32 ? buf.subarray(buf.length - 32) : buf;
    if (clean.length === 32) return clean;
    const out = Buffer.alloc(32);
    clean.copy(out, 32 - clean.length);
    return out;
  };
  return Buffer.concat([pad32(rBytes), pad32(sBytes)]);
}

function createVapidAuthHeader(endpoint, keys, subject = 'mailto:homeserver@example.com') {
  const url = new URL(endpoint);
  const audience = `${url.protocol}//${url.host}`;
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64url(JSON.stringify({ aud: audience, exp, sub: subject }));
  const unsigned = `${header}.${claims}`;

  const sign = crypto.createSign('SHA256');
  sign.update(unsigned);
  sign.end();
  const rawSig = sign.sign({ key: keys.privateKeyPem, dsaEncoding: 'ieee-p1363' });
  const jwt = `${unsigned}.${b64url(rawSig)}`;
  return `vapid t=${jwt}, k=${keys.publicKey}`;
}

function encryptWebPushPayload(subscription, payloadString) {
  const fromB64 = (v) => Buffer.from(String(v || '').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''), 'base64url');
  const clientPub = fromB64(subscription.keys.p256dh);
  const authSecret = fromB64(subscription.keys.auth);

  const ecdh = crypto.createECDH('prime256v1');
  const serverPub = ecdh.generateKeys();
  const sharedSecret = ecdh.computeSecret(clientPub);

  const salt = crypto.randomBytes(16);

  // RFC 8291 Section 3.3: IKM = HKDF(salt=authSecret, ikm=sharedSecret, info="WebPush: info\0" || ua_pub || as_pub, 32)
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), clientPub, serverPub]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32));

  // Content Encryption Key & Nonce (RFC 8188 / RFC 8291)
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12));

  const plaintext = Buffer.concat([Buffer.from(payloadString, 'utf8'), Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

  // RFC 8188 aes128gcm Header: salt(16) || rs(4) || idlen(1) || keyid(65)
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096, 0);
  const idLen = Buffer.from([serverPub.length]);
  return Buffer.concat([salt, rs, idLen, serverPub, encrypted]);
}

async function sendWebPush(subscription, payloadObj, keys = loadOrCreateVapidKeys(), subject = undefined) {
  if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
    throw new Error('Ungültige Push-Subscription');
  }
  const body = encryptWebPushPayload(subscription, JSON.stringify(payloadObj));
  const authHeader = createVapidAuthHeader(subscription.endpoint, keys, subject || process.env.VAPID_SUBJECT || 'mailto:homeserver@example.com');

  const res = await fetch(subscription.endpoint, {
    method: 'POST',
    headers: {
      Authorization: authHeader,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '3600',
      Urgency: payloadObj.level === 'crit' ? 'high' : 'normal'
    },
    body,
    signal: AbortSignal.timeout(8000)
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    const clean = detail.replace(/\s+/g, ' ').trim().slice(0, 160);
    const err = new Error(`Web-Push HTTP ${res.status}${clean ? `: ${clean}` : ''}`);
    err.statusCode = res.status;
    throw err;
  }
  return { ok: true, status: res.status };
}

module.exports = {
  loadOrCreateVapidKeys,
  createVapidAuthHeader,
  encryptWebPushPayload,
  sendWebPush
};
