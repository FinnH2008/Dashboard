const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const MAX_TELEMETRY_POINTS = 900; // 15 minutes at 1s resolution
const MAX_1M_POINTS = 1440; // 24 hours at 1m resolution
const MAX_5M_POINTS = 2016; // 7 days at 5m resolution
const MAX_1H_POINTS = 720; // 30 days at 1h resolution
const MAX_1D_POINTS = 365; // 365 days at 1d resolution
const MIN_SAMPLE_INTERVAL_MS = 900;
const DISK_FLUSH_INTERVAL_MS = 15_000;
const LONG_FLUSH_INTERVAL_MS = 60_000;

let loadedDir = null;
let points = [];
let points1m = [];
let points5m = [];
let points1h = [];
let points1d = [];
let lastFlushTs = 0;
let lastLongFlushTs = 0;
let dirty = false;
let longDirty = false;
let asyncFlushInFlight = false;

let bucket1m = null;
let bucket5m = null;
let bucket1h = null;
let bucket1d = null;

function getDataDir() {
  return process.env.DATA_DIR || path.join(process.cwd(), 'data');
}

function getTelemetryFile() {
  return path.join(getDataDir(), 'telemetry-history.json');
}

function getLongTelemetryFile() {
  return path.join(getDataDir(), 'telemetry-long.json');
}

function numOrNull(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function normalizePoint(p) {
  const out = {
    ts: Number(p.ts),
    cpu: Number(p.cpu) || 0,
    ram: Number(p.ram) || 0,
    cpuTemp: numOrNull(p.cpuTemp),
    netRxMB: Number(p.netRxMB) || 0,
    netTxMB: Number(p.netTxMB) || 0,
    diskReadMB: Number(p.diskReadMB) || 0,
    diskWriteMB: Number(p.diskWriteMB) || 0,
    powerWatts: numOrNull(p.powerWatts),
    batteryPct: numOrNull(p.batteryPct),
    diskUsedPct: numOrNull(p.diskUsedPct),
    containersRunning: numOrNull(p.containersRunning)
  };
  const optFields = [
    'cpuMax',
    'ramMax',
    'tempMax',
    'powerMax',
    'energyWh',
    'netRxTotalMB',
    'netTxTotalMB',
    'diskReadTotalMB',
    'diskWriteTotalMB',
    'batteryMin',
    'samples'
  ];
  for (const key of optFields) {
    const v = numOrNull(p[key]);
    if (v !== null) out[key] = v;
  }
  return out;
}

function resetTelemetryStoreForTest() {
  loadedDir = null;
  points = [];
  points1m = [];
  points5m = [];
  points1h = [];
  points1d = [];
  lastFlushTs = 0;
  lastLongFlushTs = 0;
  dirty = false;
  longDirty = false;
  bucket1m = null;
  bucket5m = null;
  bucket1h = null;
  bucket1d = null;
}

function sanitizeList(rawList, maxLen) {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter((p) => p && Number.isFinite(Number(p.ts)) && Number(p.ts) > 0)
    .slice(-maxLen)
    .map(normalizePoint);
}

function loadTelemetryHistory() {
  const curDir = getDataDir();
  if (loadedDir === curDir) return points;
  loadedDir = curDir;
  points = [];
  points1m = [];
  points5m = [];
  points1h = [];
  points1d = [];
  bucket1m = null;
  bucket5m = null;
  bucket1h = null;
  bucket1d = null;
  dirty = false;
  longDirty = false;

  const file = getTelemetryFile();
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const rawList = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.points) ? parsed.points : [];
      points = sanitizeList(rawList, MAX_TELEMETRY_POINTS);
    }
  } catch {
    points = [];
  }

  const longFile = getLongTelemetryFile();
  try {
    if (fs.existsSync(longFile)) {
      const parsed = JSON.parse(fs.readFileSync(longFile, 'utf8'));
      points1m = sanitizeList(parsed?.points1m, MAX_1M_POINTS);
      points5m = sanitizeList(parsed?.points5m, MAX_5M_POINTS);
      points1h = sanitizeList(parsed?.points1h, MAX_1H_POINTS);
      points1d = sanitizeList(parsed?.points1d, MAX_1D_POINTS);
    }
  } catch {
    points1m = [];
    points5m = [];
    points1h = [];
    points1d = [];
  }
  return points;
}

function buildShortPayload() {
  return JSON.stringify({ updatedAt: new Date().toISOString(), points });
}

function buildLongPayload() {
  return JSON.stringify({
    updatedAt: new Date().toISOString(),
    points1m,
    points5m,
    points1h,
    points1d
  });
}

function flushTelemetryHistorySync() {
  if (dirty) {
    const file = getTelemetryFile();
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, buildShortPayload(), 'utf8');
      dirty = false;
      lastFlushTs = Date.now();
    } catch {
      // ignore fs errors
    }
  }
  if (longDirty) {
    const longFile = getLongTelemetryFile();
    try {
      fs.mkdirSync(path.dirname(longFile), { recursive: true });
      fs.writeFileSync(longFile, buildLongPayload(), 'utf8');
      longDirty = false;
      lastLongFlushTs = Date.now();
    } catch {
      // ignore fs errors
    }
  }
}

async function writeAtomicJsonAsync(targetFile, content) {
  const dir = path.dirname(targetFile);
  await fsp.mkdir(dir, { recursive: true });
  const tmpFile = `${targetFile}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmpFile, content, 'utf8');
  await fsp.rename(tmpFile, targetFile);
}

async function flushTelemetryHistoryAsync(flushShort, flushLong) {
  if (asyncFlushInFlight) return;
  asyncFlushInFlight = true;
  try {
    if (flushShort && dirty) {
      const payload = buildShortPayload();
      dirty = false;
      lastFlushTs = Date.now();
      await writeAtomicJsonAsync(getTelemetryFile(), payload);
    }
    if (flushLong && longDirty) {
      const payload = buildLongPayload();
      longDirty = false;
      lastLongFlushTs = Date.now();
      await writeAtomicJsonAsync(getLongTelemetryFile(), payload);
    }
  } catch {
    // ignore transient async fs errors
  } finally {
    asyncFlushInFlight = false;
  }
}

function bucketToPoint(bucket, customTs = null) {
  if (!bucket || bucket.count === 0) return null;
  const n = bucket.count;
  return {
    ts: customTs || bucket.bucketTs + bucket.windowMs,
    cpu: Math.round((bucket.cpu / n) * 10) / 10,
    ram: Math.round((bucket.ram / n) * 10) / 10,
    cpuTemp: bucket.tempCount > 0 ? Math.round((bucket.cpuTemp / bucket.tempCount) * 10) / 10 : null,
    netRxMB: Math.round((bucket.netRxMB / n) * 10000) / 10000,
    netTxMB: Math.round((bucket.netTxMB / n) * 10000) / 10000,
    diskReadMB: Math.round((bucket.diskReadMB / n) * 10000) / 10000,
    diskWriteMB: Math.round((bucket.diskWriteMB / n) * 10000) / 10000,
    powerWatts: bucket.powerCount > 0 ? Math.round((bucket.powerWatts / bucket.powerCount) * 10) / 10 : null,
    batteryPct: bucket.batteryCount > 0 ? Math.round((bucket.batteryPct / bucket.batteryCount) * 10) / 10 : null,
    diskUsedPct: bucket.diskCount > 0 ? Math.round((bucket.diskUsedPct / bucket.diskCount) * 10) / 10 : null,
    containersRunning: bucket.containerCount > 0 ? Math.round(bucket.containersRunning / bucket.containerCount) : null,
    cpuMax: Math.round(bucket.cpuMax * 10) / 10,
    ramMax: Math.round(bucket.ramMax * 10) / 10,
    tempMax: bucket.tempMax !== null ? Math.round(bucket.tempMax * 10) / 10 : null,
    powerMax: bucket.powerMax !== null ? Math.round(bucket.powerMax * 10) / 10 : null,
    batteryMin: bucket.batteryMin !== null ? Math.round(bucket.batteryMin * 10) / 10 : null,
    energyWh: Math.round(bucket.energyWh * 1000) / 1000,
    netRxTotalMB: Math.round(bucket.netRxTotalMB * 1000) / 1000,
    netTxTotalMB: Math.round(bucket.netTxTotalMB * 1000) / 1000,
    diskReadTotalMB: Math.round(bucket.diskReadTotalMB * 1000) / 1000,
    diskWriteTotalMB: Math.round(bucket.diskWriteTotalMB * 1000) / 1000,
    samples: n
  };
}

function finalizeBucket(bucket, targetArr, maxLen) {
  const pt = bucketToPoint(bucket);
  if (!pt) return;
  targetArr.push(pt);
  if (targetArr.length > maxLen) {
    targetArr.splice(0, targetArr.length - maxLen);
  }
  longDirty = true;
}

function accumulateBucket(currentBucket, windowMs, point, targetArr, maxLen, deltaSec = 2) {
  const bTs = Math.floor(point.ts / windowMs) * windowMs;
  if (currentBucket && currentBucket.bucketTs !== bTs) {
    finalizeBucket(currentBucket, targetArr, maxLen);
    currentBucket = null;
  }
  if (!currentBucket) {
    currentBucket = {
      bucketTs: bTs,
      windowMs,
      lastTs: point.ts,
      count: 0,
      tempCount: 0,
      powerCount: 0,
      batteryCount: 0,
      diskCount: 0,
      containerCount: 0,
      cpu: 0,
      cpuMax: 0,
      ram: 0,
      ramMax: 0,
      cpuTemp: 0,
      tempMax: null,
      powerWatts: 0,
      powerMax: null,
      energyWh: 0,
      batteryPct: 0,
      batteryMin: null,
      diskUsedPct: 0,
      containersRunning: 0,
      netRxMB: 0,
      netTxMB: 0,
      diskReadMB: 0,
      diskWriteMB: 0,
      netRxTotalMB: 0,
      netTxTotalMB: 0,
      diskReadTotalMB: 0,
      diskWriteTotalMB: 0
    };
  }
  currentBucket.lastTs = point.ts;
  currentBucket.count += 1;
  currentBucket.cpu += point.cpu;
  if (point.cpu > currentBucket.cpuMax) currentBucket.cpuMax = point.cpu;
  currentBucket.ram += point.ram;
  if (point.ram > currentBucket.ramMax) currentBucket.ramMax = point.ram;

  if (point.cpuTemp !== null) {
    currentBucket.cpuTemp += point.cpuTemp;
    currentBucket.tempCount += 1;
    if (currentBucket.tempMax === null || point.cpuTemp > currentBucket.tempMax) {
      currentBucket.tempMax = point.cpuTemp;
    }
  }
  if (point.powerWatts !== null) {
    currentBucket.powerWatts += point.powerWatts;
    currentBucket.powerCount += 1;
    currentBucket.energyWh += point.powerWatts * (deltaSec / 3600);
    if (currentBucket.powerMax === null || point.powerWatts > currentBucket.powerMax) {
      currentBucket.powerMax = point.powerWatts;
    }
  }
  if (point.batteryPct !== null) {
    currentBucket.batteryPct += point.batteryPct;
    currentBucket.batteryCount += 1;
    if (currentBucket.batteryMin === null || point.batteryPct < currentBucket.batteryMin) {
      currentBucket.batteryMin = point.batteryPct;
    }
  }
  if (point.diskUsedPct !== null) {
    currentBucket.diskUsedPct += point.diskUsedPct;
    currentBucket.diskCount += 1;
  }
  if (point.containersRunning !== null) {
    currentBucket.containersRunning += point.containersRunning;
    currentBucket.containerCount += 1;
  }

  currentBucket.netRxMB += point.netRxMB;
  currentBucket.netTxMB += point.netTxMB;
  currentBucket.diskReadMB += point.diskReadMB;
  currentBucket.diskWriteMB += point.diskWriteMB;
  currentBucket.netRxTotalMB += point.netRxMB * deltaSec;
  currentBucket.netTxTotalMB += point.netTxMB * deltaSec;
  currentBucket.diskReadTotalMB += point.diskReadMB * deltaSec;
  currentBucket.diskWriteTotalMB += point.diskWriteMB * deltaSec;
  return currentBucket;
}

function recordTelemetryPoint(snapshot, forceFlush = false) {
  if (!snapshot || !snapshot.system) return null;
  loadTelemetryHistory();

  const now = Date.now();
  const prev = points[points.length - 1];
  if (prev && now - prev.ts < MIN_SAMPLE_INTERVAL_MS) {
    return prev;
  }

  const deltaSec = prev ? Math.max(1, Math.min(60, (now - prev.ts) / 1000)) : 2;
  const rawTemp = snapshot.system?.cpu?.temperatureCelsius;
  const rawPower = snapshot.system?.power?.watts;
  const rawBat = snapshot.system?.battery?.capacityPercent;
  const rawDiskPct = snapshot.storage?.totals?.usedPercent;
  const rawContainers = snapshot.docker?.available ? snapshot.docker?.summary?.running : null;

  const point = {
    ts: now,
    cpu: Math.round((Number(snapshot.system?.cpu?.usagePercent) || 0) * 10) / 10,
    ram: Math.round((Number(snapshot.system?.memory?.usedPercent) || 0) * 10) / 10,
    cpuTemp: rawTemp !== null && rawTemp !== undefined && Number.isFinite(Number(rawTemp)) ? Math.round(Number(rawTemp) * 10) / 10 : null,
    netRxMB: Math.round(((Number(snapshot.system?.network?.rxBytesPerSec) || 0) / (1024 * 1024)) * 10000) / 10000,
    netTxMB: Math.round(((Number(snapshot.system?.network?.txBytesPerSec) || 0) / (1024 * 1024)) * 10000) / 10000,
    diskReadMB: Math.round(((Number(snapshot.storage?.totals?.readBytesPerSec) || 0) / (1024 * 1024)) * 10000) / 10000,
    diskWriteMB: Math.round(((Number(snapshot.storage?.totals?.writeBytesPerSec) || 0) / (1024 * 1024)) * 10000) / 10000,
    powerWatts: rawPower !== null && rawPower !== undefined && Number.isFinite(Number(rawPower)) ? Math.round(Number(rawPower) * 10) / 10 : null,
    batteryPct: rawBat !== null && rawBat !== undefined && Number.isFinite(Number(rawBat)) ? Math.round(Number(rawBat) * 10) / 10 : null,
    diskUsedPct: rawDiskPct !== null && rawDiskPct !== undefined && Number.isFinite(Number(rawDiskPct)) ? Math.round(Number(rawDiskPct) * 10) / 10 : null,
    containersRunning: rawContainers !== null && rawContainers !== undefined && Number.isFinite(Number(rawContainers)) ? Math.round(Number(rawContainers)) : null
  };

  points.push(point);
  if (points.length > MAX_TELEMETRY_POINTS) {
    points.splice(0, points.length - MAX_TELEMETRY_POINTS);
  }
  dirty = true;

  bucket1m = accumulateBucket(bucket1m, 60_000, point, points1m, MAX_1M_POINTS, deltaSec);
  bucket5m = accumulateBucket(bucket5m, 300_000, point, points5m, MAX_5M_POINTS, deltaSec);
  bucket1h = accumulateBucket(bucket1h, 3_600_000, point, points1h, MAX_1H_POINTS, deltaSec);
  bucket1d = accumulateBucket(bucket1d, 86_400_000, point, points1d, MAX_1D_POINTS, deltaSec);

  if (forceFlush) {
    flushTelemetryHistorySync();
  } else {
    const needShort = dirty && now - lastFlushTs >= DISK_FLUSH_INTERVAL_MS;
    const needLong = longDirty && now - lastLongFlushTs >= LONG_FLUSH_INTERVAL_MS;
    if (needShort || needLong) {
      flushTelemetryHistoryAsync(needShort, needLong);
    }
  }

  return point;
}

function getTelemetryHistory(limit = 900, rangeSec = 0) {
  loadTelemetryHistory();
  const r = Number(rangeSec) || 0;
  let source = points;
  let resolution = '1s';
  let liveBucket = null;

  if (r > 2_592_000) {
    if (points1d.length > 0) {
      source = points1d;
      resolution = '1d';
      liveBucket = bucket1d;
    } else if (points1h.length > 0) {
      source = points1h;
      resolution = '1h';
      liveBucket = bucket1h;
    } else if (points5m.length > 0) {
      source = points5m;
      resolution = '5m';
      liveBucket = bucket5m;
    } else if (points1m.length > 0) {
      source = points1m;
      resolution = '1m';
      liveBucket = bucket1m;
    }
  } else if (r > 604_800) {
    if (points1h.length > 0) {
      source = points1h;
      resolution = '1h';
      liveBucket = bucket1h;
    } else if (points5m.length > 0) {
      source = points5m;
      resolution = '5m';
      liveBucket = bucket5m;
    } else if (points1m.length > 0) {
      source = points1m;
      resolution = '1m';
      liveBucket = bucket1m;
    }
  } else if (r > 86_400) {
    if (points5m.length > 0) {
      source = points5m;
      resolution = '5m';
      liveBucket = bucket5m;
    } else if (points1m.length > 0) {
      source = points1m;
      resolution = '1m';
      liveBucket = bucket1m;
    }
  } else if (r > 900) {
    if (points1m.length > 0) {
      source = points1m;
      resolution = '1m';
      liveBucket = bucket1m;
    }
  }

  const max = Math.max(1, Math.min(2500, Number(limit) || 900));
  const cutoff = r > 0 ? Date.now() - r * 1000 : 0;
  let filtered = r > 0 ? source.filter((p) => p.ts >= cutoff) : source.slice();

  if (liveBucket && liveBucket.count > 0) {
    const livePt = bucketToPoint(liveBucket, liveBucket.lastTs || Date.now());
    if (livePt && livePt.ts >= cutoff) {
      const lastFiltered = filtered[filtered.length - 1];
      if (!lastFiltered || livePt.ts > lastFiltered.ts) {
        filtered.push(livePt);
      }
    }
  }

  const sliced = filtered.slice(-max);
  const lastTs = sliced[sliced.length - 1]?.ts || source[source.length - 1]?.ts || points[points.length - 1]?.ts || null;
  return {
    resolution,
    lastSampleAt: lastTs ? new Date(lastTs).toISOString() : null,
    count: sliced.length,
    totalStored: points.length,
    total1m: points1m.length,
    total5m: points5m.length,
    total1h: points1h.length,
    total1d: points1d.length,
    points: sliced
  };
}

function round1(v) {
  return Math.round(v * 10) / 10;
}

function round2(v) {
  return Math.round(v * 100) / 100;
}

function formatHourBucketLabel(ts) {
  const d = new Date(ts);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  return `${dd}.${mm}., ${hh}:00`;
}

function formatDayBucketLabel(ts) {
  const d = new Date(ts);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${dd}.${mm}.${d.getFullYear()}`;
}

function getTelemetrySummary(rangeSec = 86400, kwhPriceEur = 0.32) {
  const r = Math.max(300, Number(rangeSec) || 86400);
  const hist = getTelemetryHistory(2500, r);
  const pts = hist.points || [];
  const price = Number.isFinite(Number(kwhPriceEur)) ? Number(kwhPriceEur) : 0.32;

  if (pts.length === 0) {
    return {
      rangeSec: r,
      resolution: hist.resolution,
      granularity: r <= 86400 ? 'hour' : 'day',
      pointCount: 0,
      lastSampleAt: hist.lastSampleAt,
      stats: {
        cpu: { avg: 0, min: 0, max: 0 },
        ram: { avg: 0, min: 0, max: 0 },
        cpuTemp: null,
        power: null,
        battery: null,
        network: { avgRxMBs: 0, avgTxMBs: 0, peakRxMBs: 0, peakTxMBs: 0, totalRxGB: 0, totalTxGB: 0 },
        diskIo: { avgReadMBs: 0, avgWriteMBs: 0, peakReadMBs: 0, peakWriteMBs: 0, totalReadGB: 0, totalWriteGB: 0 },
        storage: null
      },
      rows: []
    };
  }

  let cpuSum = 0;
  let cpuWeight = 0;
  let cpuMin = Infinity;
  let cpuMax = -Infinity;
  let ramSum = 0;
  let ramMin = Infinity;
  let ramMax = -Infinity;

  let tempSum = 0;
  let tempWeight = 0;
  let tempMin = Infinity;
  let tempMax = -Infinity;

  let pwrSum = 0;
  let pwrWeight = 0;
  let pwrMax = -Infinity;
  let energyWhTotal = 0;

  let batSum = 0;
  let batWeight = 0;
  let batMin = Infinity;
  let batMax = -Infinity;

  let netRxRateSum = 0;
  let netTxRateSum = 0;
  let netRxPeak = 0;
  let netTxPeak = 0;
  let netRxTotalMB = 0;
  let netTxTotalMB = 0;

  let diskRRateSum = 0;
  let diskWRateSum = 0;
  let diskRPeak = 0;
  let diskWPeak = 0;
  let diskReadTotalMB = 0;
  let diskWriteTotalMB = 0;

  let startUsedPct = null;
  let endUsedPct = null;

  const isHourly = r <= 86400;
  const maxRows = isHourly ? 24 : 90;
  const bucketMap = new Map();

  const defaultStepSec =
    hist.resolution === '1d' ? 86400 : hist.resolution === '1h' ? 3600 : hist.resolution === '5m' ? 300 : hist.resolution === '1m' ? 60 : 2;

  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i];
    const w = Math.max(1, Number(p.samples) || 1);
    const dtSec = i > 0 ? Math.max(1, Math.min(86400, (p.ts - pts[i - 1].ts) / 1000)) : defaultStepSec;

    cpuSum += p.cpu * w;
    cpuWeight += w;
    if (p.cpu < cpuMin) cpuMin = p.cpu;
    const pCpuMax = p.cpuMax !== undefined ? p.cpuMax : p.cpu;
    if (pCpuMax > cpuMax) cpuMax = pCpuMax;

    ramSum += p.ram * w;
    if (p.ram < ramMin) ramMin = p.ram;
    const pRamMax = p.ramMax !== undefined ? p.ramMax : p.ram;
    if (pRamMax > ramMax) ramMax = pRamMax;

    if (p.cpuTemp !== null) {
      tempSum += p.cpuTemp * w;
      tempWeight += w;
      if (p.cpuTemp < tempMin) tempMin = p.cpuTemp;
      const pTMax = p.tempMax !== undefined ? p.tempMax : p.cpuTemp;
      if (pTMax > tempMax) tempMax = pTMax;
    }

    const ptEnergyWh = p.energyWh !== undefined ? p.energyWh : (p.powerWatts !== null ? p.powerWatts * (dtSec / 3600) : 0);
    if (p.powerWatts !== null) {
      pwrSum += p.powerWatts * w;
      pwrWeight += w;
      energyWhTotal += ptEnergyWh;
      const pPMax = p.powerMax !== undefined ? p.powerMax : p.powerWatts;
      if (pPMax > pwrMax) pwrMax = pPMax;
    }

    if (p.batteryPct !== null) {
      batSum += p.batteryPct * w;
      batWeight += w;
      const pBMin = p.batteryMin !== undefined ? p.batteryMin : p.batteryPct;
      if (pBMin < batMin) batMin = pBMin;
      if (p.batteryPct > batMax) batMax = p.batteryPct;
    }

    if (p.diskUsedPct !== null) {
      if (startUsedPct === null) startUsedPct = p.diskUsedPct;
      endUsedPct = p.diskUsedPct;
    }

    const ptNetRxMB = p.netRxTotalMB !== undefined ? p.netRxTotalMB : p.netRxMB * dtSec;
    const ptNetTxMB = p.netTxTotalMB !== undefined ? p.netTxTotalMB : p.netTxMB * dtSec;
    const ptDiskRMB = p.diskReadTotalMB !== undefined ? p.diskReadTotalMB : p.diskReadMB * dtSec;
    const ptDiskWMB = p.diskWriteTotalMB !== undefined ? p.diskWriteTotalMB : p.diskWriteMB * dtSec;

    netRxRateSum += p.netRxMB * w;
    netTxRateSum += p.netTxMB * w;
    if (p.netRxMB > netRxPeak) netRxPeak = p.netRxMB;
    if (p.netTxMB > netTxPeak) netTxPeak = p.netTxMB;
    netRxTotalMB += ptNetRxMB;
    netTxTotalMB += ptNetTxMB;

    diskRRateSum += p.diskReadMB * w;
    diskWRateSum += p.diskWriteMB * w;
    if (p.diskReadMB > diskRPeak) diskRPeak = p.diskReadMB;
    if (p.diskWriteMB > diskWPeak) diskWPeak = p.diskWriteMB;
    diskReadTotalMB += ptDiskRMB;
    diskWriteTotalMB += ptDiskWMB;

    // Group into hour or day bucket
    const adjTs = Math.max(0, p.ts - 1);
    let bKey;
    if (isHourly) {
      bKey = Math.floor(adjTs / 3_600_000) * 3_600_000;
    } else {
      const dt = new Date(adjTs);
      bKey = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime();
    }

    let row = bucketMap.get(bKey);
    if (!row) {
      row = {
        bucketTs: bKey,
        periodLabel: isHourly ? formatHourBucketLabel(bKey) : formatDayBucketLabel(bKey),
        samples: 0,
        weight: 0,
        cpuSum: 0,
        cpuMax: 0,
        ramSum: 0,
        ramMax: 0,
        tempMax: null,
        powerSum: 0,
        powerWeight: 0,
        energyWh: 0,
        netRxTotalMB: 0,
        netTxTotalMB: 0,
        diskReadTotalMB: 0,
        diskWriteTotalMB: 0,
        diskUsedPct: null,
        batteryMin: null
      };
      bucketMap.set(bKey, row);
    }

    row.samples += w;
    row.weight += w;
    row.cpuSum += p.cpu * w;
    if (pCpuMax > row.cpuMax) row.cpuMax = pCpuMax;
    row.ramSum += p.ram * w;
    if (pRamMax > row.ramMax) row.ramMax = pRamMax;

    if (p.cpuTemp !== null) {
      const tMax = p.tempMax !== undefined ? p.tempMax : p.cpuTemp;
      if (row.tempMax === null || tMax > row.tempMax) row.tempMax = tMax;
    }
    if (p.powerWatts !== null) {
      row.powerSum += p.powerWatts * w;
      row.powerWeight += w;
      row.energyWh += ptEnergyWh;
    }
    if (p.diskUsedPct !== null) {
      row.diskUsedPct = p.diskUsedPct;
    }
    if (p.batteryPct !== null) {
      const bMin = p.batteryMin !== undefined ? p.batteryMin : p.batteryPct;
      if (row.batteryMin === null || bMin < row.batteryMin) row.batteryMin = bMin;
    }

    row.netRxTotalMB += ptNetRxMB;
    row.netTxTotalMB += ptNetTxMB;
    row.diskReadTotalMB += ptDiskRMB;
    row.diskWriteTotalMB += ptDiskWMB;
  }

  const totalKwh = Math.round((energyWhTotal / 1000) * 1000) / 1000;
  const rows = [...bucketMap.values()]
    .sort((a, b) => b.bucketTs - a.bucketTs)
    .slice(0, maxRows)
    .map((row) => ({
      bucketTs: row.bucketTs,
      periodLabel: row.periodLabel,
      samples: row.samples,
      cpuAvg: round1(row.cpuSum / row.weight),
      cpuMax: round1(row.cpuMax),
      ramAvg: round1(row.ramSum / row.weight),
      ramMax: round1(row.ramMax),
      tempMax: row.tempMax !== null ? round1(row.tempMax) : null,
      powerAvgW: row.powerWeight > 0 ? round1(row.powerSum / row.powerWeight) : null,
      energyKwh: row.powerWeight > 0 ? Math.round((row.energyWh / 1000) * 1000) / 1000 : null,
      netRxGB: round2(row.netRxTotalMB / 1024),
      netTxGB: round2(row.netTxTotalMB / 1024),
      diskReadGB: round2(row.diskReadTotalMB / 1024),
      diskWriteGB: round2(row.diskWriteTotalMB / 1024),
      diskUsedPct: row.diskUsedPct !== null ? round1(row.diskUsedPct) : null,
      batteryMin: row.batteryMin !== null ? round1(row.batteryMin) : null
    }));

  return {
    rangeSec: r,
    resolution: hist.resolution,
    granularity: isHourly ? 'hour' : 'day',
    pointCount: pts.length,
    lastSampleAt: hist.lastSampleAt,
    stats: {
      cpu: {
        avg: round1(cpuSum / cpuWeight),
        min: round1(cpuMin === Infinity ? 0 : cpuMin),
        max: round1(cpuMax === -Infinity ? 0 : cpuMax)
      },
      ram: {
        avg: round1(ramSum / cpuWeight),
        min: round1(ramMin === Infinity ? 0 : ramMin),
        max: round1(ramMax === -Infinity ? 0 : ramMax)
      },
      cpuTemp:
        tempWeight > 0
          ? {
              avg: round1(tempSum / tempWeight),
              min: round1(tempMin),
              max: round1(tempMax)
            }
          : null,
      power:
        pwrWeight > 0
          ? {
              avgWatts: round1(pwrSum / pwrWeight),
              maxWatts: round1(pwrMax),
              totalKwh,
              estimatedCostEur: round2(totalKwh * price)
            }
          : null,
      battery:
        batWeight > 0
          ? {
              avg: round1(batSum / batWeight),
              min: round1(batMin),
              max: round1(batMax)
            }
          : null,
      network: {
        avgRxMBs: round2(netRxRateSum / cpuWeight),
        avgTxMBs: round2(netTxRateSum / cpuWeight),
        peakRxMBs: round2(netRxPeak),
        peakTxMBs: round2(netTxPeak),
        totalRxGB: round2(netRxTotalMB / 1024),
        totalTxGB: round2(netTxTotalMB / 1024)
      },
      diskIo: {
        avgReadMBs: round2(diskRRateSum / cpuWeight),
        avgWriteMBs: round2(diskWRateSum / cpuWeight),
        peakReadMBs: round2(diskRPeak),
        peakWriteMBs: round2(diskWPeak),
        totalReadGB: round2(diskReadTotalMB / 1024),
        totalWriteGB: round2(diskWriteTotalMB / 1024)
      },
      storage:
        startUsedPct !== null && endUsedPct !== null
          ? {
              startUsedPct: round1(startUsedPct),
              endUsedPct: round1(endUsedPct),
              deltaPct: round1(endUsedPct - startUsedPct)
            }
          : null
    },
    rows
  };
}

function getLastSampleAgeMs() {
  loadTelemetryHistory();
  const last = points[points.length - 1];
  return last ? Date.now() - last.ts : Infinity;
}

module.exports = {
  loadTelemetryHistory,
  recordTelemetryPoint,
  flushTelemetryHistorySync,
  getTelemetryHistory,
  getTelemetrySummary,
  getLastSampleAgeMs,
  resetTelemetryStoreForTest
};
