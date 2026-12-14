const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const {
  loadTelemetryHistory,
  recordTelemetryPoint,
  getTelemetryHistory,
  getTelemetrySummary,
  resetTelemetryStoreForTest
} = require('../src/store/telemetry');
const { getStorageHistory } = require('../src/collectors/storage');
const { listLiveDirectory } = require('../src/collectors/files');

test('Telemetry store supports legacy long history files and computes 1h/1d rollups and summary', () => {
  const prevDataDir = process.env.DATA_DIR;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-telemetry-test-'));
  try {
    process.env.DATA_DIR = tmpDir;
    resetTelemetryStoreForTest();

    const now = Date.now();
    // 1) Legacy telemetry-long.json containing only points1m and points5m without extended metrics
    const legacyLong = {
      updatedAt: new Date(now).toISOString(),
      points1m: [
        { ts: now - 3600_000, cpu: 12.5, ram: 41.2, cpuTemp: 44, netRxMB: 0.5, netTxMB: 0.2, diskReadMB: 0.1, diskWriteMB: 0.05 },
        { ts: now - 1800_000, cpu: 18.0, ram: 42.0, cpuTemp: 46, netRxMB: 1.0, netTxMB: 0.4, diskReadMB: 0.2, diskWriteMB: 0.1 }
      ],
      points5m: [
        { ts: now - 3 * 86400_000, cpu: 20.0, ram: 45.0, cpuTemp: 48, netRxMB: 0.4, netTxMB: 0.1, diskReadMB: 0.3, diskWriteMB: 0.2 }
      ]
    };
    fs.writeFileSync(path.join(tmpDir, 'telemetry-long.json'), JSON.stringify(legacyLong), 'utf8');

    loadTelemetryHistory();
    const legacyHist = getTelemetryHistory(2000, 604800);
    assert.equal(legacyHist.resolution, '5m');
    assert.equal(legacyHist.points.length, 1);

    // 2) Full telemetry-long.json with points1h (48h) and points1d (40d) + power/battery/diskUsedPct
    resetTelemetryStoreForTest();
    const points1h = [];
    for (let i = 48; i >= 1; i--) {
      points1h.push({
        ts: now - i * 3600_000,
        cpu: 15 + (i % 10),
        cpuMax: 28 + (i % 10),
        ram: 52 + (i % 5),
        ramMax: 58 + (i % 5),
        cpuTemp: 47 + (i % 4),
        tempMax: 53 + (i % 4),
        powerWatts: 38.5,
        powerMax: 50,
        energyWh: 38.5,
        batteryPct: 98,
        batteryMin: 95,
        diskUsedPct: 61.5,
        netRxMB: 1.2,
        netTxMB: 0.4,
        netRxTotalMB: 512,
        netTxTotalMB: 128,
        diskReadMB: 0.8,
        diskWriteMB: 0.3,
        diskReadTotalMB: 256,
        diskWriteTotalMB: 102.4,
        samples: 300
      });
    }
    const points1d = [];
    for (let d = 40; d >= 1; d--) {
      points1d.push({
        ts: now - d * 86400_000,
        cpu: 22,
        cpuMax: 60,
        ram: 54,
        ramMax: 65,
        cpuTemp: 49,
        tempMax: 61,
        powerWatts: 40,
        energyWh: 960,
        batteryPct: 100,
        batteryMin: 90,
        diskUsedPct: 60 + (40 - d) * 0.1,
        netRxMB: 1.0,
        netTxMB: 0.5,
        netRxTotalMB: 2048,
        netTxTotalMB: 1024,
        diskReadMB: 0.6,
        diskWriteMB: 0.4,
        diskReadTotalMB: 1024,
        diskWriteTotalMB: 512,
        samples: 24
      });
    }
    fs.writeFileSync(
      path.join(tmpDir, 'telemetry-long.json'),
      JSON.stringify({ updatedAt: new Date(now).toISOString(), points1m: legacyLong.points1m, points5m: legacyLong.points5m, points1h, points1d }),
      'utf8'
    );

    loadTelemetryHistory();
    const h30d = getTelemetryHistory(2000, 2_592_000);
    assert.equal(h30d.resolution, '1h');
    assert.equal(h30d.total1h, 48);

    const h90d = getTelemetryHistory(2000, 7_776_000);
    assert.equal(h90d.resolution, '1d');
    assert.equal(h90d.total1d, 40);

    const summary = getTelemetrySummary(2_592_000, 0.35);
    assert.equal(summary.rangeSec, 2_592_000);
    assert.equal(summary.resolution, '1h');
    assert.equal(summary.granularity, 'day');
    assert.ok(summary.pointCount >= 48);
    assert.ok(summary.stats.power);
    assert.ok(summary.stats.power.totalKwh > 1.5);
    assert.ok(summary.stats.power.estimatedCostEur > 0.5);
    assert.ok(summary.rows.length >= 2);
    assert.ok(summary.rows[0].netRxGB > 0);

    // 3) Live fallback on first sample (1s) and live open-bucket preview when 1m buckets exist
    resetTelemetryStoreForTest();
    fs.rmSync(path.join(tmpDir, 'telemetry-long.json'), { force: true });
    recordTelemetryPoint(
      {
        system: {
          cpu: { usagePercent: 33.3, temperatureCelsius: 51.2 },
          memory: { usedPercent: 48.8 },
          power: { watts: 42.1 },
          battery: { capacityPercent: 99 },
          network: { rxBytesPerSec: 1024 * 1024, txBytesPerSec: 256 * 1024 }
        },
        storage: { totals: { usedPercent: 55.4, readBytesPerSec: 512 * 1024, writeBytesPerSec: 128 * 1024 } },
        docker: { available: true, summary: { running: 6 } }
      },
      true
    );
    const liveHistFallback = getTelemetryHistory(2000, 86_400);
    assert.equal(liveHistFallback.resolution, '1s');
    assert.equal(liveHistFallback.points.length, 1);
    assert.equal(liveHistFallback.points[0].powerWatts, 42.1);

    const liveSummary = getTelemetrySummary(86_400, 0.35);
    assert.equal(liveSummary.pointCount, 1);
    assert.equal(liveSummary.rows.length, 1);
    assert.equal(liveSummary.stats.cpu.avg, 33.3);

    // Pre-seed one closed 1m bucket and record a live point to verify live open bucket inclusion
    resetTelemetryStoreForTest();
    fs.rmSync(path.join(tmpDir, 'telemetry-history.json'), { force: true });
    fs.writeFileSync(
      path.join(tmpDir, 'telemetry-long.json'),
      JSON.stringify({
        updatedAt: new Date(now).toISOString(),
        points1m: [{ ts: now - 120_000, cpu: 10, ram: 40, cpuTemp: 40, powerWatts: 25, netRxMB: 0.1, netTxMB: 0.1, diskReadMB: 0.1, diskWriteMB: 0.1 }],
        points5m: [],
        points1h: [],
        points1d: []
      }),
      'utf8'
    );
    loadTelemetryHistory();
    recordTelemetryPoint(
      {
        system: {
          cpu: { usagePercent: 44.4, temperatureCelsius: 52.0 },
          memory: { usedPercent: 49.0 },
          power: { watts: 45.0 },
          network: { rxBytesPerSec: 512 * 1024, txBytesPerSec: 128 * 1024 }
        },
        storage: { totals: { usedPercent: 56.0, readBytesPerSec: 128 * 1024, writeBytesPerSec: 64 * 1024 } },
        docker: { available: false }
      },
      true
    );
    const liveHistBucket = getTelemetryHistory(2000, 86_400);
    assert.equal(liveHistBucket.resolution, '1m');
    assert.equal(liveHistBucket.points.length, 2);
    assert.equal(liveHistBucket.points[1].cpu, 44.4);
  } finally {
    resetTelemetryStoreForTest();
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Storage history computes deltaUsedBytes and 30d growth forecast summary', () => {
  const prevDataDir = process.env.DATA_DIR;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-storage-hist-test-'));
  try {
    process.env.DATA_DIR = tmpDir;
    const now = Date.now();
    const totalBytes = 1000 * 1024 * 1024 * 1024; // ~1000 GiB
    const day = 86400 * 1000;
    const gb = 1000 * 1000 * 1000;
    // Ordered newest -> oldest as recorded by recordStorageHistory
    const entries = [
      { ts: new Date(now).toISOString(), totalBytes, usedBytes: 580 * gb, availableBytes: totalBytes - 580 * gb, usedPercent: 58.0, disks: [] },
      { ts: new Date(now - 1 * day).toISOString(), totalBytes, usedBytes: 570 * gb, availableBytes: totalBytes - 570 * gb, usedPercent: 57.0, disks: [] },
      { ts: new Date(now - 3 * day).toISOString(), totalBytes, usedBytes: 550 * gb, availableBytes: totalBytes - 550 * gb, usedPercent: 55.0, disks: [] },
      { ts: new Date(now - 7 * day).toISOString(), totalBytes, usedBytes: 510 * gb, availableBytes: totalBytes - 510 * gb, usedPercent: 51.0, disks: [] },
      { ts: new Date(now - 8 * day).toISOString(), totalBytes, usedBytes: 500 * gb, availableBytes: totalBytes - 500 * gb, usedPercent: 50.0, disks: [] }
    ];
    fs.writeFileSync(path.join(tmpDir, 'storage-history.json'), JSON.stringify(entries), 'utf8');

    const res = getStorageHistory(20);
    assert.equal(res.count, 5);
    assert.equal(res.entries[0].deltaUsedBytes, 10 * gb);
    assert.equal(res.entries[4].deltaUsedBytes, 0);
    assert.ok(res.summary);
    assert.equal(res.summary.delta24hBytes, 10 * gb);
    assert.equal(res.summary.delta7dBytes, 70 * gb);
    assert.ok(res.summary.avgDailyGrowthBytes > 9 * gb);
    assert.ok(res.summary.estimatedDaysTo95Pct > 0);
  } finally {
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Files listLiveDirectory handles 500 files quickly without lag', async () => {
  const tmpMedia = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-files-perf-test-'));
  try {
    for (let i = 0; i < 500; i++) {
      fs.writeFileSync(path.join(tmpMedia, `sample_${String(i).padStart(3, '0')}.txt`), `line ${i}\n`);
    }
    const start = Date.now();
    const listing = await listLiveDirectory(tmpMedia, [tmpMedia]);
    const elapsedMs = Date.now() - start;

    assert.equal(listing.items.length, 500);
    assert.ok(elapsedMs < 800, `Expected listLiveDirectory(500 files) < 800ms, got ${elapsedMs}ms`);
  } finally {
    fs.rmSync(tmpMedia, { recursive: true, force: true });
  }
});

test('GET /api/telemetry/summary HTTP endpoint returns summary schema', async () => {
  const port = 3196;
  const baseUrl = `http://127.0.0.1:${port}`;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-telemetry-http-'));
  const dataDir = path.join(tmpRoot, 'data');
  const mediaDir = path.join(tmpRoot, 'media');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(mediaDir, { recursive: true });

  const now = Date.now();
  fs.writeFileSync(
    path.join(dataDir, 'telemetry-long.json'),
    JSON.stringify({
      updatedAt: new Date(now).toISOString(),
      points1m: [
        { ts: now - 120_000, cpu: 25, ram: 50, cpuTemp: 46, powerWatts: 30, netRxMB: 0.2, netTxMB: 0.1, diskReadMB: 0.1, diskWriteMB: 0.05 }
      ],
      points5m: [],
      points1h: [],
      points1d: []
    }),
    'utf8'
  );

  const proc = spawn('node', ['src/server.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      MEDIA_PATHS: mediaDir,
      ALLOW_FILE_WRITE: 'true'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    const start = Date.now();
    let healthy = false;
    while (Date.now() - start < 10_000) {
      try {
        const h = await fetch(`${baseUrl}/api/health`);
        if (h.ok) {
          healthy = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(healthy, 'Test server failed to become healthy');

    const res = await fetch(`${baseUrl}/api/telemetry/summary?rangeSec=86400`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.rangeSec, 86400);
    assert.ok(['1s', '1m', '5m', '1h', '1d'].includes(body.resolution));
    assert.ok(body.granularity === 'hour' || body.granularity === 'day');
    assert.ok(body.stats && body.stats.cpu && body.stats.ram);
    assert.ok(Array.isArray(body.rows));
    assert.ok(body.rows.length >= 1);
  } finally {
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 250));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
