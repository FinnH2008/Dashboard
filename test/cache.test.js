const test = require('node:test');
const assert = require('node:assert/strict');
const { cached, invalidate } = require('../src/cache');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('parallele Aufrufe teilen sich eine Berechnung (Single-Flight)', async () => {
  invalidate();
  let calls = 0;
  const producer = async () => {
    calls += 1;
    await sleep(30);
    return 'wert';
  };
  const results = await Promise.all([cached('k', 1000, producer), cached('k', 1000, producer), cached('k', 1000, producer)]);
  assert.deepEqual(results, ['wert', 'wert', 'wert']);
  assert.equal(calls, 1);
});

test('Ergebnis wird innerhalb der TTL wiederverwendet und danach neu berechnet', async () => {
  invalidate();
  let calls = 0;
  const producer = async () => ++calls;
  assert.equal(await cached('ttl', 40, producer), 1);
  assert.equal(await cached('ttl', 40, producer), 1);
  await sleep(60);
  assert.equal(await cached('ttl', 40, producer), 2);
});

test('Fehler werden nicht gecacht', async () => {
  invalidate();
  let calls = 0;
  const producer = async () => {
    calls += 1;
    if (calls === 1) throw new Error('kaputt');
    return 'ok';
  };
  await assert.rejects(cached('err', 1000, producer), /kaputt/);
  assert.equal(await cached('err', 1000, producer), 'ok');
});

test('invalidate verwirft einen Eintrag', async () => {
  invalidate();
  let calls = 0;
  const producer = async () => ++calls;
  await cached('inv', 1000, producer);
  invalidate('inv');
  assert.equal(await cached('inv', 1000, producer), 2);
});
