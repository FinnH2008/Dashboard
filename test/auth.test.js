const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Muss vor dem require von auth.js gesetzt werden (Konfiguration wird beim Laden gelesen).
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-auth-'));
process.env.DATA_DIR = DATA_DIR;
process.env.SESSION_SECRET = 'x'.repeat(48);
process.env.DASHBOARD_PASSWORD = 'geheim-123';

const auth = require('../src/auth');

function fakeReq(ip = '8.8.8.8', headers = {}) {
  return { headers, socket: { remoteAddress: ip } };
}

test('Auth ist aktiv, wenn ein Passwort gesetzt ist', () => {
  assert.equal(auth.isAuthEnabled(), true);
});

test('verifyPassword akzeptiert nur das richtige Passwort', () => {
  assert.equal(auth.verifyPassword('geheim-123'), true);
  assert.equal(auth.verifyPassword('falsch'), false);
  assert.equal(auth.verifyPassword(''), false);
  assert.equal(auth.verifyPassword(undefined), false);
});

test('Token: Signatur, Manipulation und Ablauf', () => {
  const token = auth.signToken({ exp: Date.now() + 60_000 });
  assert.ok(auth.verifyToken(token));

  const [payload, sig] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ exp: Date.now() + 9e9 })).toString('base64url');
  assert.equal(auth.verifyToken(`${forged}.${sig}`), null);
  assert.equal(auth.verifyToken(`${payload}.abc`), null);
  assert.equal(auth.verifyToken('kein-token'), null);
  assert.equal(auth.verifyToken(''), null);

  const expired = auth.signToken({ exp: Date.now() - 1 });
  assert.equal(auth.verifyToken(expired), null);
});

test('isAuthenticated prüft das Session-Cookie', () => {
  assert.equal(auth.isAuthenticated(fakeReq()), false);
  const cookie = auth.createSessionCookie(fakeReq());
  const value = cookie.split(';')[0];
  assert.equal(auth.isAuthenticated(fakeReq('8.8.8.8', { cookie: value })), true);
});

test('Session-Cookie hat HttpOnly und SameSite, Secure nur über HTTPS', () => {
  const plain = auth.createSessionCookie(fakeReq());
  assert.match(plain, /HttpOnly/);
  assert.match(plain, /SameSite=Lax/);
  assert.doesNotMatch(plain, /Secure/);

  const https = auth.createSessionCookie(fakeReq('8.8.8.8', { 'x-forwarded-proto': 'https' }));
  assert.match(https, /Secure/);
  assert.match(auth.clearSessionCookie(fakeReq()), /Max-Age=0/);
});

test('parseCookies liest mehrere Cookies und ignoriert kaputte Einträge', () => {
  const out = auth.parseCookies({ headers: { cookie: 'a=1; b=hallo%20welt; kaputt; c=%E0%A4%A' } });
  assert.equal(out.a, '1');
  assert.equal(out.b, 'hallo welt');
  assert.equal(out.c, '%E0%A4%A');
});

test('Login-Rate-Limit sperrt nach 10 Fehlversuchen und lässt sich zurücksetzen', () => {
  const req = fakeReq('203.0.113.7');
  for (let i = 0; i < 10; i += 1) {
    assert.doesNotThrow(() => auth.checkLoginRateLimit(req));
    auth.recordLoginFailure(req);
  }
  assert.throws(() => auth.checkLoginRateLimit(req), (err) => err.statusCode === 429);

  // Anderer Client ist nicht betroffen
  assert.doesNotThrow(() => auth.checkLoginRateLimit(fakeReq('203.0.113.8')));

  auth.clearLoginFailures(req);
  assert.doesNotThrow(() => auth.checkLoginRateLimit(req));
});

test('X-Forwarded-For wird nur von per TRUST_PROXY vertrauten Adressen akzeptiert', () => {
  const viaProxy = fakeReq('192.168.1.2', { 'x-forwarded-for': '198.51.100.9' });
  delete process.env.TRUST_PROXY;
  assert.equal(auth.getClientKey(viaProxy), '192.168.1.2');
  process.env.TRUST_PROXY = '192.168.1.2';
  assert.equal(auth.getClientKey(viaProxy), '198.51.100.9');
  // Nicht vertrauter Absender kann den Header nicht fälschen
  assert.equal(auth.getClientKey(fakeReq('192.168.1.99', { 'x-forwarded-for': '1.1.1.1' })), '192.168.1.99');
  delete process.env.TRUST_PROXY;
});

test('isSameOrigin vergleicht Origin mit Host', () => {
  assert.equal(auth.isSameOrigin({ headers: { host: 'nas.local:3080' } }), true);
  assert.equal(auth.isSameOrigin({ headers: { host: 'nas.local:3080', origin: 'http://nas.local:3080' } }), true);
  assert.equal(auth.isSameOrigin({ headers: { host: 'nas.local:3080', origin: 'http://evil.example' } }), false);
  assert.equal(auth.isSameOrigin({ headers: { host: 'nas.local:3080', origin: 'kaputt' } }), false);
  assert.equal(
    auth.isSameOrigin({ headers: { host: 'intern:3080', 'x-forwarded-host': 'dash.example.com', origin: 'https://dash.example.com' } }),
    true
  );
});
