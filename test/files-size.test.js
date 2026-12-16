const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getPathSize } = require('../src/collectors/files');

test('getPathSize sums nested files, skips symlinks, blocks outside paths', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'size-'));
  fs.mkdirSync(path.join(root, 'a/b'), { recursive: true });
  fs.writeFileSync(path.join(root, 'a/one.bin'), Buffer.alloc(1000));
  fs.writeFileSync(path.join(root, 'a/b/two.bin'), Buffer.alloc(500));
  fs.symlinkSync(path.join(root, 'a/one.bin'), path.join(root, 'a/link'));
  const dir = await getPathSize(path.join(root, 'a'), [root]);
  assert.equal(dir.sizeBytes, 1500);
  assert.equal(dir.fileCount, 2);
  assert.equal(dir.dirCount, 1);
  const file = await getPathSize(path.join(root, 'a/one.bin'), [root]);
  assert.equal(file.sizeBytes, 1000);
  await assert.rejects(() => getPathSize('/etc', [root]));
});
