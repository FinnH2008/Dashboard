const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BASE = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hs-files-')));
const ROOT = path.join(BASE, 'a');
const SIBLING = path.join(BASE, 'ab'); // gleiches Präfix wie ROOT
const OUTSIDE = path.join(BASE, 'outside');
for (const d of [ROOT, SIBLING, OUTSIDE]) fs.mkdirSync(d);
fs.writeFileSync(path.join(ROOT, 'ok.txt'), 'ok');
fs.writeFileSync(path.join(SIBLING, 'geheim.txt'), 'nein');
fs.writeFileSync(path.join(OUTSIDE, 'passwd'), 'nein');
fs.symlinkSync(OUTSIDE, path.join(ROOT, 'link-raus'));

process.env.MEDIA_PATHS = ROOT;
const files = require('../src/collectors/files');

const roots = () => files.getAllowedRoots();
const code = (fn) => {
  try {
    fn();
  } catch (e) {
    return e.statusCode;
  }
  return null;
};

test('getAllowedRoots enthält die konfigurierten Ordner', () => {
  assert.ok(roots().includes(ROOT));
});

test('Pfad innerhalb des Roots ist erlaubt', () => {
  assert.equal(files.assertAllowedPath(path.join(ROOT, 'ok.txt'), roots()), path.join(ROOT, 'ok.txt'));
  assert.equal(files.assertAllowedPath(ROOT, roots()), ROOT);
});

test('Noch nicht existierende Datei in erlaubtem Ordner ist erlaubt', () => {
  const p = path.join(ROOT, 'neu.txt');
  assert.equal(files.assertAllowedPath(p, roots()), p);
});

test('Path-Traversal mit ../ wird blockiert', () => {
  assert.equal(code(() => files.assertAllowedPath(path.join(ROOT, '..', 'outside', 'passwd'), roots())), 403);
  // Existierendes Ziel außerhalb: 403. Nicht existierendes Ziel: darf nie als erlaubt durchgehen.
  assert.notEqual(code(() => files.assertAllowedPath(path.join(ROOT, '..', '..', '..', '..', 'etc', 'passwd'), roots())), null);
  assert.equal(code(() => files.assertAllowedPath('/etc/passwd', roots())), 403);
});

test('Geschwister-Ordner mit gleichem Präfix (a gegen ab) wird blockiert', () => {
  assert.equal(code(() => files.assertAllowedPath(path.join(SIBLING, 'geheim.txt'), roots())), 403);
});

test('Symlink aus dem Root heraus wird blockiert', () => {
  assert.equal(code(() => files.assertAllowedPath(path.join(ROOT, 'link-raus', 'passwd'), roots())), 403);
});

test('Ungültige Eingaben ergeben 400 bzw. 404', () => {
  assert.equal(code(() => files.assertAllowedPath('', roots())), 400);
  assert.equal(code(() => files.assertAllowedPath(null, roots())), 400);
  assert.equal(code(() => files.assertAllowedPath(path.join(ROOT, 'fehlt', 'x.txt'), roots())), 404);
});

test('classifyFileKind erkennt gängige Typen', () => {
  assert.equal(files.classifyFileKind('.jpg'), 'image');
  assert.equal(files.classifyFileKind('.mkv'), 'video');
  assert.equal(files.classifyFileKind('.mp3'), 'audio');
  assert.equal(files.classifyFileKind('.pdf'), 'pdf');
  assert.equal(files.classifyFileKind('.unbekannt'), 'other');
});
