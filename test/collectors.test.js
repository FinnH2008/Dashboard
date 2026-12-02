const test = require('node:test');
const assert = require('node:assert/strict');
const { parseImageRef, parseWwwAuthenticate } = require('../src/collectors/docker');
const { parseSmartAttributeStatus } = require('../src/collectors/storage');
const { decodeHexIpv4, decodeHexIpv6 } = require('../src/collectors/host');

test('parseImageRef zerlegt Docker-Hub-, Custom-Registry- und Port-Images', () => {
  assert.deepEqual(parseImageRef('nginx:alpine'), {
    registry: 'registry-1.docker.io',
    repo: 'library/nginx',
    tag: 'alpine'
  });
  assert.deepEqual(parseImageRef('ghcr.io/finnh2008/dashboard:latest'), {
    registry: 'ghcr.io',
    repo: 'finnh2008/dashboard',
    tag: 'latest'
  });
  assert.deepEqual(parseImageRef('localhost:5000/myapp'), {
    registry: 'localhost:5000',
    repo: 'myapp',
    tag: 'latest'
  });
});

test('parseWwwAuthenticate liest Bearer-Parameter', () => {
  const res = parseWwwAuthenticate('Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/nginx:pull"');
  assert.equal(res.realm, 'https://auth.docker.io/token');
  assert.equal(res.service, 'registry.docker.io');
  assert.equal(res.scope, 'repository:library/nginx:pull');
});

test('parseSmartAttributeStatus erkennt ok, warn und crit zuverlässig', () => {
  assert.equal(parseSmartAttributeStatus({ id: 5, value: 100, thresh: 10, raw: { value: 0 } }), 'ok');
  assert.equal(parseSmartAttributeStatus({ id: 5, value: 100, thresh: 10, raw: { value: 12 } }), 'crit');
  assert.equal(parseSmartAttributeStatus({ id: 5, value: 100, thresh: 10, raw: { value: 2 } }), 'warn');
  assert.equal(parseSmartAttributeStatus({ id: 194, value: 35, thresh: 0, raw: { value: 66 } }), 'crit');
});

test('decodeHexIpv4 und decodeHexIpv6 dekodieren /proc/net/tcp-Adressen', () => {
  assert.equal(decodeHexIpv4('0100007F'), '127.0.0.1');
  assert.equal(decodeHexIpv4('00000000'), '0.0.0.0');
  assert.equal(decodeHexIpv6('0000000000000000FFFF00000100007F'), '0000:0000:0000:0000:0000:FFFF:7F00:0001');
});
