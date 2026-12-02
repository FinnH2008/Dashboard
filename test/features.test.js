const test = require('node:test');
const assert = require('node:assert/strict');
const { extractLifetimeMetrics } = require('../src/collectors/storage');
const { collectHostProcessesDetailed, signalHostProcess } = require('../src/collectors/host');

test('extractLifetimeMetrics berechnet NVMe-Restlebensdauer und TBW korrekt', () => {
  const res = extractLifetimeMetrics({
    power_on_time: { hours: 8760 },
    power_cycle_count: 42,
    nvme_smart_health_information_log: {
      percentage_used: 7,
      data_units_written: 10_000_000, // 5.12 TB
      data_units_read: 20_000_000,
      available_spare: 100,
      unsafe_shutdowns: 2,
      media_errors: 0
    }
  });
  assert.equal(res.remainingLifePct, 93);
  assert.equal(res.wearSource, 'nvme');
  assert.equal(res.powerOnHours, 8760);
  assert.equal(res.powerOnYears, 1);
  assert.equal(res.powerCycles, 42);
  assert.equal(res.tbwBytes, 5_120_000_000_000);
  assert.equal(res.estimatedRemainingLabel, 'Sehr gut');
});

test('extractLifetimeMetrics erkennt ATA-SSD-Wear und Sektorfehler', () => {
  const res = extractLifetimeMetrics({
    power_on_time: { hours: 10000 },
    ata_smart_attributes: {
      table: [
        { id: 231, name: 'SSD_Life_Left', value: 62, raw: { value: 62 } },
        { id: 5, name: 'Reallocated_Sector_Ct', value: 100, raw: { value: 3 } },
        { id: 241, name: 'Total_LBAs_Written', value: 100, raw: { value: 2_000_000_000 } }
      ]
    }
  });
  assert.equal(res.remainingLifePct, 62);
  assert.equal(res.wearSource, 'ata-wear');
  assert.equal(res.reallocatedSectors, 3);
  assert.equal(res.tbwBytes, 1_024_000_000_000);
});

test('collectHostProcessesDetailed liefert Summary, User und Sortierung', async () => {
  const res = await collectHostProcessesDetailed({ sort: 'mem', dir: 'desc', limit: 20 });
  assert.ok(res.summary.total > 0);
  assert.ok(res.summary.threads >= res.summary.total);
  assert.ok(res.processes.length > 0);
  assert.ok(res.processes[0].user);
  for (let i = 1; i < res.processes.length; i += 1) {
    assert.ok(res.processes[i - 1].rssBytes >= res.processes[i].rssBytes);
  }
});

test('signalHostProcess schützt PID 1, eigene PID und ungültige Signale', () => {
  const prev = process.env.ALLOW_DOCKER_CONTROL;
  process.env.ALLOW_DOCKER_CONTROL = 'true';
  try {
    assert.throws(() => signalHostProcess(1, 'SIGTERM'), /geschützte PID/);
    assert.throws(() => signalHostProcess(process.pid, 'SIGTERM'), /geschützte PID/);
    assert.throws(() => signalHostProcess(999999, 'SIGFOO'), /Nicht unterstütztes Signal/);
  } finally {
    if (prev === undefined) delete process.env.ALLOW_DOCKER_CONTROL;
    else process.env.ALLOW_DOCKER_CONTROL = prev;
  }
});

const { getPowerEstimate } = require('../src/collectors/system');

test('getPowerEstimate liefert bei 3.5% CPU keinen unrealistischen Takt-Aufschlag mehr', () => {
  const res = getPowerEstimate(3.5, { idleWatts: 8, maxWatts: 45, kwhPriceEur: 0.32 });
  assert.ok(res.watts >= 6 && res.watts <= 12, `Erwartet 6..12 W, bekam ${res.watts} W`);
});
