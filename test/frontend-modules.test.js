const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = (rel) => import(pathToFileURL(path.join(__dirname, '..', 'public', rel)).href);

test('escapeHtml maskiert alle gefährlichen Zeichen', async () => {
  const { escapeHtml } = await load('js/core/dom.js');
  assert.equal(escapeHtml(`<img src=x onerror="a('b')">&`), '&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;&amp;');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml(42), '42');
});

test('safeHref erlaubt nur http(s) und relative Pfade', async () => {
  const { safeHref } = await load('js/core/dom.js');
  assert.equal(safeHref('javascript:alert(1)'), '#');
  assert.equal(safeHref('data:text/html,x'), '#');
  assert.equal(safeHref(''), '#');
  assert.equal(safeHref('/api/x'), '/api/x');
  assert.equal(safeHref('https://example.com/a'), 'https://example.com/a');
});

test('Byte-Formatierung dezimal und binär', async () => {
  const { formatBytesDecimal, formatBytesBinary } = await load('js/core/format.js');
  assert.equal(formatBytesDecimal(0), '0 B');
  assert.equal(formatBytesDecimal(1500), '1.50 KB');
  assert.equal(formatBytesDecimal(2_000_000_000), '2.00 GB');
  assert.equal(formatBytesBinary(1024), '1.00 KiB');
  assert.equal(formatBytesBinary(NaN), '0 B');
});

test('Rate, Laufzeit und Zahlen', async () => {
  const { formatRate, formatUptime, formatNumber } = await load('js/core/format.js');
  assert.equal(formatRate(0), '0 B/s');
  assert.equal(formatRate(2 * 1024 * 1024), '2.0 MB/s');
  assert.equal(formatUptime(90061), '1d 1h 1m');
  assert.equal(formatUptime(3600), '1h 0m');
  assert.equal(formatUptime(-1), '—');
  assert.equal(formatNumber(1234567), '1.234.567');
});

test('Zeitformatierung liefert für ungültige Werte einen Strich', async () => {
  const { formatTimeShort, formatDateTimeShort } = await load('js/core/format.js');
  assert.equal(formatTimeShort(null), '—');
  assert.equal(formatTimeShort('kaputt'), '—');
  assert.equal(formatDateTimeShort(''), '—');
  assert.match(formatTimeShort('2026-01-01T12:34:56Z'), /\d{2}:\d{2}:\d{2}/);
});
