const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const PROC_DIR = fs.existsSync('/host/proc') ? '/host/proc' : '/proc';

let prevDiskStats = null;
let smartCache = { timestamp: 0, byDevice: {} };
const SMART_CACHE_TTL_MS = 120_000; // 2 minutes to avoid spinning up idle HDDs

const IGNORED_FS = new Set([
  'tmpfs',
  'devtmpfs',
  'sysfs',
  'proc',
  'devpts',
  'cgroup',
  'cgroup2',
  'pstore',
  'securityfs',
  'debugfs',
  'tracefs',
  'fusectl',
  'configfs',
  'squashfs',
  'overlay',
  'efivarfs',
  'hugetlbfs',
  'mqueue',
  'autofs',
  'rpc_pipefs',
  'nsfs',
  'ramfs'
]);

const IGNORED_MOUNT_PREFIXES = [
  '/proc',
  '/sys',
  '/dev',
  '/run',
  '/etc/',
  '/usr/',
  '/var/lib/docker/',
  '/var/lib/apt',
  '/var/lib/dpkg',
  '/snap/'
];

function getConfiguredMountAllowlist() {
  const raw = process.env.DISK_MOUNTS || '';
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

let dfCache = { timestamp: 0, data: null };
const DF_CACHE_TTL_MS = 5000;
let smartCacheLoadedFile = '';

function getSmartCacheFile() {
  const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
  return path.join(dataDir, 'storage-smart-cache.json');
}

function loadSmartCache() {
  const file = getSmartCacheFile();
  if (smartCacheLoadedFile === file) return;
  smartCacheLoadedFile = file;
  try {
    if (!fs.existsSync(file)) return;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.byDevice) {
      const ts = parsed.checkedAt ? new Date(parsed.checkedAt).getTime() : Number(parsed.timestamp) || 0;
      smartCache = {
        timestamp: Number.isFinite(ts) ? ts : 0,
        byDevice: parsed.byDevice || {}
      };
    }
  } catch {
    // ignore corrupt cache
  }
}

function saveSmartCache(timestamp, byDevice) {
  const file = getSmartCacheFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          checkedAt: new Date(timestamp).toISOString(),
          timestamp,
          byDevice
        },
        null,
        2
      ),
      'utf8'
    );
  } catch {
    // non-fatal
  }
}

async function runDf() {
  if (dfCache.data && Date.now() - dfCache.timestamp < DF_CACHE_TTL_MS) {
    return dfCache.data;
  }
  // -P ensures POSIX single-line output, -k uses 1K blocks (works in Alpine & Debian), -T prints fs type
  const attempts = [
    ['-P', '-k', '-T'],
    ['-P', '-k']
  ];

  for (const args of attempts) {
    try {
      const { stdout } = await execFileAsync('df', args, { timeout: 3000 });
      const lines = stdout.trim().split('\n').slice(1);
      const hasType = args.includes('-T');
      const entries = [];

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parts = trimmed.split(/\s+/);
        // Handle edge case where filesystem name might be missing/blank in container df
        if (hasType && parts.length >= 7) {
          const filesystem = parts[0];
          const fsType = parts[1];
          const totalBytes = (Number(parts[2]) || 0) * 1024;
          const usedBytes = (Number(parts[3]) || 0) * 1024;
          const availBytes = (Number(parts[4]) || 0) * 1024;
          const mountpoint = parts.slice(6).join(' ');
          entries.push({ filesystem, fsType, totalBytes, usedBytes, availBytes, mountpoint });
        } else if (!hasType && parts.length >= 6) {
          const filesystem = parts[0];
          const totalBytes = (Number(parts[1]) || 0) * 1024;
          const usedBytes = (Number(parts[2]) || 0) * 1024;
          const availBytes = (Number(parts[3]) || 0) * 1024;
          const mountpoint = parts.slice(5).join(' ');
          entries.push({ filesystem, fsType: 'unknown', totalBytes, usedBytes, availBytes, mountpoint });
        }
      }
      dfCache = { timestamp: Date.now(), data: entries };
      return entries;
    } catch {
      // try next flag set
    }
  }
  return dfCache.data || [];
}

let lsblkCache = { timestamp: 0, data: null };
const LSBLK_CACHE_TTL_MS = 30_000;
let smartRefreshInFlight = false;

async function runLsblk() {
  if (lsblkCache.data && Date.now() - lsblkCache.timestamp < LSBLK_CACHE_TTL_MS) {
    return lsblkCache.data;
  }
  try {
    const { stdout } = await execFileAsync(
      'lsblk',
      ['-J', '-b', '-o', 'NAME,KNAME,SIZE,TYPE,MOUNTPOINT,FSTYPE,MODEL,SERIAL,TRAN,ROTA'],
      { timeout: 2500 }
    );
    const parsed = JSON.parse(stdout);
    const flat = [];

    function walk(nodes, parentInfo = null) {
      if (!Array.isArray(nodes)) return;
      for (const node of nodes) {
        const info = {
          name: node.name,
          kname: node.kname || node.name,
          devPath: `/dev/${node.kname || node.name}`,
          sizeBytes: Number(node.size) || 0,
          type: node.type || 'disk',
          mountpoint: node.mountpoint || null,
          fstype: node.fstype || null,
          model: (node.model || parentInfo?.model || '').trim() || null,
          serial: (node.serial || parentInfo?.serial || '').trim() || null,
          tran: node.tran || parentInfo?.tran || null,
          rota: node.rota !== undefined && node.rota !== null ? Boolean(node.rota) : parentInfo?.rota ?? null,
          parentName: parentInfo ? parentInfo.name : node.name
        };
        flat.push(info);
        if (Array.isArray(node.children)) {
          walk(node.children, info);
        }
      }
    }

    walk(parsed.blockdevices || []);
    lsblkCache = { timestamp: Date.now(), data: flat };
    return flat;
  } catch {
    return lsblkCache.data || [];
  }
}

function getDiskIoRates() {
  const now = Date.now();
  let raw = '';
  try {
    raw = fs.readFileSync(path.join(PROC_DIR, 'diskstats'), 'utf8');
  } catch {
    return {};
  }

  const current = {};
  for (const line of raw.split('\n')) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 14) continue;
    const devName = cols[2];
    if (!devName || devName.startsWith('loop') || devName.startsWith('ram')) continue;
    const sectorsRead = Number(cols[5]) || 0;
    const sectorsWritten = Number(cols[9]) || 0;
    current[devName] = { sectorsRead, sectorsWritten };
  }

  const rates = {};
  if (prevDiskStats && now > prevDiskStats.timestamp) {
    const dtSec = (now - prevDiskStats.timestamp) / 1000;
    if (dtSec > 0.1) {
      for (const [devName, stats] of Object.entries(current)) {
        const prev = prevDiskStats.devices[devName];
        if (prev) {
          // Standard Linux sector size is 512 bytes
          const readBytesPerSec = Math.max(0, ((stats.sectorsRead - prev.sectorsRead) * 512) / dtSec);
          const writeBytesPerSec = Math.max(0, ((stats.sectorsWritten - prev.sectorsWritten) * 512) / dtSec);
          rates[devName] = {
            readBytesPerSec: Math.round(readBytesPerSec),
            writeBytesPerSec: Math.round(writeBytesPerSec)
          };
        }
      }
    }
  }

  prevDiskStats = { timestamp: now, devices: current };
  return rates;
}


function extractLifetimeMetrics(smartData, diskInfo = {}) {
  const nvme = smartData?.nvme_smart_health_information_log || null;
  const table = smartData?.ata_smart_attributes?.table || [];
  const byId = new Map(table.map((a) => [Number(a.id), a]));

  const powerOnHours =
    smartData?.power_on_time?.hours ??
    nvme?.power_on_hours ??
    (Number.isFinite(diskInfo.powerOnHours) ? diskInfo.powerOnHours : null);
  const powerOnYears = Number.isFinite(powerOnHours) ? Math.round((powerOnHours / 8760) * 10) / 10 : null;
  const powerCycles = smartData?.power_cycle_count ?? nvme?.power_cycles ?? null;

  let remainingLifePct = null;
  let wearSource = null;
  let tbwBytes = null;
  let tbrBytes = null;

  if (nvme) {
    if (Number.isFinite(nvme.percentage_used)) {
      remainingLifePct = Math.max(0, Math.min(100, 100 - Number(nvme.percentage_used)));
      wearSource = 'nvme';
    }
    if (Number.isFinite(nvme.data_units_written)) tbwBytes = Number(nvme.data_units_written) * 512_000;
    if (Number.isFinite(nvme.data_units_read)) tbrBytes = Number(nvme.data_units_read) * 512_000;
  } else if (table.length > 0) {
    // Gängige SSD-Restlebensdauer-Attribute (normalisierter value 0..100)
    for (const id of [231, 177, 233, 202, 169]) {
      const a = byId.get(id);
      if (a && Number.isFinite(a.value) && a.value >= 0 && a.value <= 100) {
        remainingLifePct = id === 202 && /used/i.test(a.name || '') ? 100 - a.value : a.value;
        wearSource = 'ata-wear';
        break;
      }
    }
    // Geschriebene Daten (Total_LBAs_Written #241 / #246 oder NAND_Writes_1GiB #249)
    const lbaW = byId.get(241) || byId.get(246);
    if (lbaW && Number.isFinite(lbaW.raw?.value)) {
      tbwBytes = Number(lbaW.raw.value) * 512;
    } else if (byId.get(249) && Number.isFinite(byId.get(249).raw?.value)) {
      tbwBytes = Number(byId.get(249).raw.value) * 1024 * 1024 * 1024;
    }
    const lbaR = byId.get(242);
    if (lbaR && Number.isFinite(lbaR.raw?.value)) {
      tbrBytes = Number(lbaR.raw.value) * 512;
    }
  }

  const rawNum = (id) => {
    const a = byId.get(id);
    return a && Number.isFinite(a.raw?.value) ? Number(a.raw.value) : null;
  };
  const reallocatedSectors = rawNum(5);
  const pendingSectors = rawNum(197);
  const uncorrectableSectors = rawNum(198);
  const crcErrors = rawNum(199);

  // Für klassische HDDs ohne Wear-Attribut: Richtwert 45.000 h Design-Lebensdauer minus Sektor-Abzug
  if (remainingLifePct === null && Number.isFinite(powerOnHours)) {
    const base = Math.max(5, Math.round((1 - Math.min(1, powerOnHours / 45000)) * 100));
    const penalty = ((reallocatedSectors || 0) > 0 ? 15 : 0) + ((pendingSectors || 0) > 0 ? 20 : 0) + ((uncorrectableSectors || 0) > 0 ? 25 : 0);
    remainingLifePct = Math.max(0, base - penalty);
    wearSource = 'hdd-hours';
  }

  let estimatedRemainingLabel = null;
  if (Number.isFinite(remainingLifePct)) {
    if (remainingLifePct >= 80) estimatedRemainingLabel = 'Sehr gut';
    else if (remainingLifePct >= 50) estimatedRemainingLabel = 'Gut (normaler Verschleiß)';
    else if (remainingLifePct >= 25) estimatedRemainingLabel = 'Alternd (Backup prüfen)';
    else estimatedRemainingLabel = 'Bald tauschen';
  }

  return {
    powerOnHours: Number.isFinite(powerOnHours) ? powerOnHours : null,
    powerOnYears,
    powerCycles: Number.isFinite(powerCycles) ? powerCycles : null,
    remainingLifePct,
    wearSource,
    tbwBytes,
    tbrBytes,
    reallocatedSectors,
    pendingSectors,
    uncorrectableSectors,
    crcErrors,
    unsafeShutdowns: nvme?.unsafe_shutdowns ?? null,
    availableSparePct: nvme?.available_spare ?? null,
    mediaErrors: nvme?.media_errors ?? null,
    estimatedRemainingLabel
  };
}

function querySmartInfo(blockDevices) {
  loadSmartCache();
  const now = Date.now();
  if (now - smartCache.timestamp < SMART_CACHE_TTL_MS || smartRefreshInFlight) {
    return smartCache.byDevice;
  }

  const physicalDisks = blockDevices.filter(
    (d) => d.type === 'disk' && !d.name.startsWith('loop') && !d.name.startsWith('ram') && !d.name.startsWith('zram')
  );

  if (physicalDisks.length === 0) {
    smartCache = { timestamp: now, byDevice: {} };
    saveSmartCache(now, {});
    return smartCache.byDevice;
  }

  smartRefreshInFlight = true;
  (async () => {
    const results = {};
    try {
      await Promise.all(
        physicalDisks.slice(0, 12).map(async (disk) => {
          let powerState = null;
          if (!disk.name.startsWith('nvme')) {
            try {
              const { stdout: hdOut } = await execFileAsync('hdparm', ['-C', disk.devPath], { timeout: 1500 });
              if (/standby/i.test(hdOut)) powerState = 'standby';
              else if (/active\/idle/i.test(hdOut)) powerState = 'active';
            } catch {
              // hdparm not installed or unsupported
            }
          }
          try {
            const { stdout } = await execFileAsync('smartctl', ['-n', 'standby', '-H', '-A', '-j', disk.devPath], { timeout: 2500 });
            const data = JSON.parse(stdout);
            const passed = data.smart_status?.passed;
            const temp = data.temperature?.current ?? null;
            const powerOnHours = data.power_on_time?.hours ?? null;
            const lifetime = extractLifetimeMetrics(data, { powerOnHours });
            results[disk.name] = {
              status: passed === true ? 'Gesund' : passed === false ? 'Warnung' : 'Unbekannt',
              healthy: passed !== false,
              temperatureCelsius: Number.isFinite(temp) ? temp : null,
              powerOnHours: Number.isFinite(powerOnHours) ? powerOnHours : null,
              powerState,
              lifetime
            };
          } catch {
            if (powerState) {
              results[disk.name] = {
                status: powerState === 'standby' ? 'Standby' : 'Unbekannt',
                healthy: true,
                temperatureCelsius: null,
                powerOnHours: null,
                powerState
              };
            }
          }
        })
      );
      const tsNow = Date.now();
      smartCache = { timestamp: tsNow, byDevice: results };
      saveSmartCache(tsNow, results);
    } finally {
      smartRefreshInFlight = false;
    }
  })();

  return smartCache.byDevice;
}

function classifyDiskType(lsblkMatch, fsType, mountpoint) {
  if (fsType === 'fuse.mergerfs' || fsType === 'mergerfs' || fsType === 'fuse.unionfs') return 'MergerFS Pool';
  if (fsType === 'zfs' || fsType === 'btrfs') return fsType.toUpperCase();
  if (fsType === 'nfs' || fsType === 'nfs4' || fsType === 'cifs' || fsType === 'smb3') return 'Netzwerk-Share';
  if (lsblkMatch) {
    if (lsblkMatch.tran === 'nvme' || lsblkMatch.name.startsWith('nvme')) return 'NVMe SSD';
    if (lsblkMatch.tran === 'usb') return 'USB-Laufwerk';
    if (lsblkMatch.rota === false) return 'SATA SSD';
    if (lsblkMatch.rota === true) return 'SATA HDD';
  }
  if (/nvme/i.test(mountpoint)) return 'NVMe SSD';
  return 'Datenträger';
}

const ALLOW_STORAGE_ADMIN = String(process.env.ALLOW_STORAGE_ADMIN || 'false').toLowerCase() === 'true';

function invalidateStorageCache() {
  dfCache = { timestamp: 0, data: null };
  lsblkCache = { timestamp: 0, data: null };
}

async function mountHostDevice(devPath, mountPoint, persistFstab = true) {
  if (!ALLOW_STORAGE_ADMIN) {
    throw new Error('Festplatten-Verwaltung erfordert ALLOW_STORAGE_ADMIN=true und privileged: true in docker-compose.yml.');
  }
  if (!/^\/dev\/[a-zA-Z0-9_-]+$/.test(devPath)) throw new Error('Ungültiger Gerätepfad');
  if (!/^\/mnt\/[a-zA-Z0-9_-]+$/.test(mountPoint)) throw new Error('Mountpoint muss unter /mnt/<name> liegen.');

  fs.mkdirSync(mountPoint, { recursive: true });
  await execFileAsync('mount', [devPath, mountPoint], { timeout: 10000 });
  invalidateStorageCache();

  if (persistFstab && fs.existsSync('/host/etc/fstab')) {
    const fstab = fs.readFileSync('/host/etc/fstab', 'utf8');
    const alreadyMounted = fstab
      .split('\n')
      .some((line) => !line.trim().startsWith('#') && line.trim().split(/\s+/)[1] === mountPoint);
    if (!alreadyMounted) {
      fs.appendFileSync('/host/etc/fstab', `\n${devPath} ${mountPoint} auto defaults,nofail 0 2\n`);
    }
  }
  return { ok: true, devPath, mountPoint };
}

async function unmountHostPath(mountPoint) {
  if (!ALLOW_STORAGE_ADMIN) {
    throw new Error('Festplatten-Verwaltung erfordert ALLOW_STORAGE_ADMIN=true.');
  }
  if (!/^\/(mnt|media)\/[a-zA-Z0-9_/-]+$/.test(mountPoint)) {
    throw new Error('Nur Mountpoints unter /mnt oder /media können ausgehängt werden.');
  }
  await execFileAsync('umount', [mountPoint], { timeout: 10000 });
  invalidateStorageCache();
  return { ok: true };
}

async function formatHostDevice(devPath, fsType = 'ext4', label = 'homeserver') {
  if (!ALLOW_STORAGE_ADMIN) {
    throw new Error('Formatierung erfordert ALLOW_STORAGE_ADMIN=true und privileged: true.');
  }
  if (!/^\/dev\/[a-zA-Z0-9_-]+$/.test(devPath)) throw new Error('Ungültiger Gerätepfad');
  if (!['ext4', 'xfs'].includes(fsType)) throw new Error('Nur ext4 oder xfs unterstützt.');
  const cleanLabel = String(label || 'data').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16);
  const args = fsType === 'ext4' ? ['-F', '-L', cleanLabel, devPath] : ['-f', '-L', cleanLabel, devPath];
  await execFileAsync(`mkfs.${fsType}`, args, { timeout: 60000 });
  invalidateStorageCache();
  return { ok: true, devPath, fsType };
}

function guessDefaultLabel(mountpoint) {
  if (mountpoint === '/' || mountpoint === '/host') return 'System & Root';
  const base = path.basename(mountpoint);
  if (/foto|photo|immich|pic/i.test(base)) return 'Fotos & Mediathek';
  if (/video|film|movie|jellyfin|plex|serien|media/i.test(base)) return 'Videos & Medien';
  if (/music|musik|audio/i.test(base)) return 'Musik & Audio';
  if (/backup|sicherung|timemachine|duplicati/i.test(base)) return 'Backups & Archiv';
  if (/cloud|nextcloud|data|daten/i.test(base)) return 'Daten & Cloud';
  return base ? base.charAt(0).toUpperCase() + base.slice(1) : 'Datenträger';
}

function detectHostMntMounts() {
  const mountsFile = fs.existsSync('/host/proc/1/mounts')
    ? '/host/proc/1/mounts'
    : fs.existsSync('/host/proc/mounts')
    ? '/host/proc/mounts'
    : '/proc/mounts';
  try {
    const raw = fs.readFileSync(mountsFile, 'utf8');
    const found = [];
    for (const line of raw.split('\n')) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) continue;
      const fsType = (parts[2] || '').toLowerCase();
      if (IGNORED_FS.has(fsType)) continue;
      const mp = parts[1].replace(/\\040/g, ' ');
      if (/^\/(mnt|media|disks)\/.+/i.test(mp)) {
        found.push(mp);
      }
    }
    return [...new Set(found)];
  } catch {
    return [];
  }
}

async function collectStorageMetrics(customLabels = {}) {
  const [dfEntries, blockDevices] = await Promise.all([runDf(), runLsblk()]);
  const ioRates = getDiskIoRates();
  const smartByDevice = await querySmartInfo(blockDevices);
  const allowlist = getConfiguredMountAllowlist();

  const seenMounts = new Set();
  const seenFilesystems = new Set();
  const disks = [];

  for (const entry of dfEntries) {
    const mp = entry.mountpoint;
    const fsType = (entry.fsType || '').toLowerCase();

    if (!mp || entry.totalBytes <= 0) continue;
    if (seenMounts.has(mp)) continue;

    const explicitlyAllowed = allowlist.some((prefix) => mp === prefix || mp.startsWith(prefix + '/'));
    const isMediaSubmount = /^\/(mnt|media|disks|storage|pool|data|host\/mnt|host\/media)\/.+/i.test(mp);

    if (!explicitlyAllowed && !(isMediaSubmount && !IGNORED_FS.has(fsType))) {
      if (IGNORED_FS.has(fsType)) continue;
      if (IGNORED_MOUNT_PREFIXES.some((p) => mp.startsWith(p))) continue;
      if (fsType === 'virtiofs' && mp === '/shared') continue;
    }

    // Deduplicate identical physical filesystems mounted multiple times unless explicitly requested
    const dedupKey = `${entry.filesystem}:${entry.totalBytes}`;
    if (!explicitlyAllowed && !isMediaSubmount && entry.filesystem.startsWith('/dev/') && seenFilesystems.has(dedupKey)) {
      continue;
    }

    seenMounts.add(mp);
    seenFilesystems.add(dedupKey);

    const devBase = path.basename(entry.filesystem);
    const lsblkMatch = blockDevices.find(
      (b) => b.devPath === entry.filesystem || b.name === devBase || b.mountpoint === mp
    );

    const parentName = lsblkMatch?.parentName || devBase.replace(/p?\d+$/, '');
    const io = ioRates[devBase] || ioRates[parentName] || { readBytesPerSec: 0, writeBytesPerSec: 0 };
    const smart = smartByDevice[parentName] || smartByDevice[devBase] || null;

    const usedPercent = entry.totalBytes > 0
      ? Math.round((entry.usedBytes / entry.totalBytes) * 1000) / 10
      : 0;

    const labelKey = mp;
    const label = customLabels[labelKey] || customLabels[entry.filesystem] || guessDefaultLabel(mp);

    disks.push({
      id: mp,
      label,
      device: entry.filesystem,
      mountpoint: mp,
      fsType: entry.fsType || lsblkMatch?.fstype || 'ext4',
      diskType: classifyDiskType(lsblkMatch, fsType, mp),
      model: lsblkMatch?.model || null,
      totalBytes: entry.totalBytes,
      usedBytes: entry.usedBytes,
      availableBytes: entry.availBytes,
      usedPercent,
      readBytesPerSec: io.readBytesPerSec,
      writeBytesPerSec: io.writeBytesPerSec,
      temperatureCelsius: smart?.temperatureCelsius ?? null,
      smartStatus: smart?.status ?? 'Aktiv',
      healthy: smart?.healthy ?? usedPercent < 95,
      powerOnHours: smart?.powerOnHours ?? null,
      powerState: smart?.powerState ?? null,
      lifetime: smart?.lifetime ?? null
    });
  }

  // Sort: System root first, then mounted media drives by capacity descending
  disks.sort((a, b) => {
    if (a.mountpoint === '/' || a.mountpoint === '/host') return -1;
    if (b.mountpoint === '/' || b.mountpoint === '/host') return 1;
    return b.totalBytes - a.totalBytes;
  });

  const totals = disks.reduce(
    (acc, d) => {
      acc.totalBytes += d.totalBytes;
      acc.usedBytes += d.usedBytes;
      acc.availableBytes += d.availableBytes;
      acc.readBytesPerSec += d.readBytesPerSec;
      acc.writeBytesPerSec += d.writeBytesPerSec;
      return acc;
    },
    { totalBytes: 0, usedBytes: 0, availableBytes: 0, readBytesPerSec: 0, writeBytesPerSec: 0 }
  );

  totals.usedPercent = totals.totalBytes > 0
    ? Math.round((totals.usedBytes / totals.totalBytes) * 1000) / 10
    : 0;

  const visibleMountSet = new Set(disks.map((d) => d.mountpoint));
  const missingHostMounts = detectHostMntMounts().filter((mp) => !visibleMountSet.has(mp));

  const unmountedDevices = blockDevices
    .filter((d) => {
      if (d.type !== 'disk') return false;
      if (d.name.startsWith('loop') || d.name.startsWith('ram') || d.name.startsWith('zram')) return false;
      const hasAnyMount = blockDevices.some(
        (child) => (child.name === d.name || child.parentName === d.name) && Boolean(child.mountpoint)
      );
      return !hasAnyMount && d.sizeBytes > 0;
    })
    .map((d) => ({
      name: d.name,
      devPath: d.devPath,
      sizeBytes: d.sizeBytes,
      model: d.model || 'Unbekanntes Laufwerk',
      diskType: classifyDiskType(d, '', ''),
      tran: d.tran || 'sata'
    }));

  const nowIso = new Date().toISOString();
  const smartCheckedAt = smartCache.timestamp > 0 ? new Date(smartCache.timestamp).toISOString() : null;

  const result = {
    allowAdmin: ALLOW_STORAGE_ADMIN,
    collectedAt: nowIso,
    smartCheckedAt,
    disks,
    unmountedDevices,
    missingHostMounts,
    totals,
    diskCount: disks.length,
    healthyCount: disks.filter((d) => d.healthy && d.usedPercent < 90).length,
    warningCount: disks.filter((d) => !d.healthy || d.usedPercent >= 90).length
  };

  recordStorageHistory(result, false);
  return result;
}

const STORAGE_HISTORY_INTERVAL_MS = 15 * 60 * 1000;
const MAX_STORAGE_HISTORY = 2880;
let lastStorageHistoryWriteTs = 0;

function getStorageHistoryFile() {
  const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
  return path.join(dataDir, 'storage-history.json');
}

function readStorageHistoryRaw() {
  const file = getStorageHistoryFile();
  try {
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function recordStorageHistory(storageData, force = false) {
  if (!storageData || !Array.isArray(storageData.disks) || storageData.disks.length === 0) {
    return null;
  }
  const now = Date.now();
  if (!force && now - lastStorageHistoryWriteTs < STORAGE_HISTORY_INTERVAL_MS) {
    return null;
  }

  const history = readStorageHistoryRaw();
  const latest = history[0];
  if (!force && latest?.ts) {
    const lastTs = new Date(latest.ts).getTime();
    const diffMs = now - (Number.isFinite(lastTs) ? lastTs : 0);
    const totalDelta = Math.abs((storageData.totals?.usedBytes || 0) - (latest.usedBytes || 0));
    if (diffMs < STORAGE_HISTORY_INTERVAL_MS && totalDelta < 500 * 1024 * 1024) {
      lastStorageHistoryWriteTs = lastTs;
      return null;
    }
  }

  const entry = {
    ts: new Date(now).toISOString(),
    totalBytes: Number(storageData.totals?.totalBytes) || 0,
    usedBytes: Number(storageData.totals?.usedBytes) || 0,
    availableBytes: Number(storageData.totals?.availableBytes) || 0,
    usedPercent: Number(storageData.totals?.usedPercent) || 0,
    disks: storageData.disks.map((d) => ({
      mountpoint: d.mountpoint,
      label: d.label || d.mountpoint,
      filesystem: d.filesystem,
      totalBytes: Number(d.totalBytes) || 0,
      usedBytes: Number(d.usedBytes) || 0,
      availableBytes: Number(d.availableBytes) || 0,
      usedPercent: Number(d.usedPercent) || 0
    }))
  };

  history.unshift(entry);
  if (history.length > MAX_STORAGE_HISTORY) history.length = MAX_STORAGE_HISTORY;
  lastStorageHistoryWriteTs = now;

  try {
    const file = getStorageHistoryFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(history, null, 2), 'utf8');
  } catch {
    // non-fatal if storage unavailable
  }
  return entry;
}

function findHistoryBaseline(history, cutoffTs) {
  let candidate = null;
  for (let i = 0; i < history.length; i += 1) {
    const t = new Date(history[i]?.ts || 0).getTime();
    if (!Number.isFinite(t)) continue;
    candidate = history[i];
    if (t <= cutoffTs) break;
  }
  return candidate;
}

function getStorageHistory(limit = 100) {
  const history = readStorageHistoryRaw();
  const max = Math.max(1, Math.min(MAX_STORAGE_HISTORY, Number(limit) || 100));
  const sliced = history.slice(0, max).map((entry, idx) => {
    const prevOlder = history[idx + 1] || null;
    const deltaUsedBytes = prevOlder ? (Number(entry.usedBytes) || 0) - (Number(prevOlder.usedBytes) || 0) : 0;
    return {
      ...entry,
      deltaUsedBytes
    };
  });

  const latest = history[0] || null;
  let summary = null;
  if (latest) {
    const latestTs = new Date(latest.ts || Date.now()).getTime();
    const latestUsed = Number(latest.usedBytes) || 0;
    const latestTotal = Number(latest.totalBytes) || 0;
    const latestPct = Number(latest.usedPercent) || 0;

    const base24h = findHistoryBaseline(history, latestTs - 24 * 3600 * 1000);
    const base7d = findHistoryBaseline(history, latestTs - 7 * 24 * 3600 * 1000);
    const oldest = history[history.length - 1] || latest;
    const oldestTs = new Date(oldest.ts || latestTs).getTime();
    const spanDays = Math.max(0, (latestTs - oldestTs) / (24 * 3600 * 1000));
    const avgDailyGrowthBytes = spanDays >= 0.25 ? Math.round((latestUsed - (Number(oldest.usedBytes) || 0)) / spanDays) : null;

    let estimatedDaysTo95Pct = null;
    if (avgDailyGrowthBytes !== null && avgDailyGrowthBytes > 1024 * 1024 && latestTotal > 0) {
      const target95 = latestTotal * 0.95;
      if (latestUsed < target95) {
        estimatedDaysTo95Pct = Math.max(1, Math.round((target95 - latestUsed) / avgDailyGrowthBytes));
      } else {
        estimatedDaysTo95Pct = 0;
      }
    }

    summary = {
      latestUsedBytes: latestUsed,
      latestTotalBytes: latestTotal,
      latestUsedPercent: latestPct,
      delta24hBytes: base24h ? latestUsed - (Number(base24h.usedBytes) || 0) : null,
      delta7dBytes: base7d ? latestUsed - (Number(base7d.usedBytes) || 0) : null,
      avgDailyGrowthBytes,
      estimatedDaysTo95Pct
    };
  }

  return {
    lastRecordedAt: history[0]?.ts || null,
    count: history.length,
    entries: sliced,
    summary
  };
}

// ==================== DRIVE TESTER: DEEP SMART ANALYSIS & 4-PHASE BENCHMARK ====================
const crypto = require('node:crypto');
const fsp = fs.promises;

const CRITICAL_SMART_IDS = new Set([5, 10, 184, 187, 188, 196, 197, 198, 201]);
const WARN_SMART_IDS = new Set([1, 7, 177, 179, 180, 181, 182, 183, 190, 194, 199, 231, 232, 233]);

function getBenchmarkHistoryFile() {
  const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
  return path.join(dataDir, 'storage-benchmarks.json');
}

function loadDriveBenchmarkHistory(limit = 30) {
  const file = getBenchmarkHistoryFile();
  try {
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.slice(0, Math.max(1, Math.min(100, Number(limit) || 30)));
  } catch {
    return [];
  }
}

function saveDriveBenchmarkResult(entry) {
  const file = getBenchmarkHistoryFile();
  try {
    const existing = loadDriveBenchmarkHistory(100);
    existing.unshift(entry);
    if (existing.length > 60) existing.length = 60;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(existing, null, 2), 'utf8');
  } catch {
    // ignore write error
  }
}

function parseSmartAttributeStatus(attr) {
  const id = Number(attr.id);
  const value = Number(attr.value);
  const thresh = Number(attr.thresh);
  const rawVal = Number(attr.raw?.value ?? 0);
  if (attr.when_failed && String(attr.when_failed).trim() && String(attr.when_failed).trim() !== '-') {
    return 'crit';
  }
  if (Number.isFinite(thresh) && thresh > 0 && Number.isFinite(value) && value <= thresh) {
    return 'crit';
  }
  if (CRITICAL_SMART_IDS.has(id) && rawVal > 0) {
    return rawVal >= 10 ? 'crit' : 'warn';
  }
  if ((id === 190 || id === 194) && rawVal >= 55) {
    return rawVal >= 65 ? 'crit' : 'warn';
  }
  if (WARN_SMART_IDS.has(id) && thresh > 0 && value - thresh <= 5) {
    return 'warn';
  }
  return 'ok';
}

function readSysBlockQueueInfo(devBase) {
  const sysRoot = fs.existsSync('/host/sys/block') ? '/host/sys/block' : '/sys/block';
  const base = String(devBase || '').replace(/^\/dev\//, '');
  const cleanDisk = base.startsWith('nvme')
    ? base.replace(/p\d+$/, '')
    : base.replace(/\d+$/, '');
  const dir = path.join(sysRoot, cleanDisk, 'queue');
  const readVal = (name) => {
    try {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8').trim();
    } catch {}
    return null;
  };
  const schedulerRaw = readVal('scheduler');
  let scheduler = schedulerRaw;
  if (schedulerRaw && schedulerRaw.includes('[')) {
    const m = schedulerRaw.match(/\[([^\]]+)\]/);
    if (m) scheduler = m[1];
  }
  return {
    blockDevice: cleanDisk || base,
    rotational: readVal('rotational') === '1',
    scheduler: scheduler || 'default',
    physicalBlockSize: Number(readVal('physical_block_size')) || 4096,
    logicalBlockSize: Number(readVal('logical_block_size')) || 512,
    readAheadKb: Number(readVal('read_ahead_kb')) || null,
    nrRequests: Number(readVal('nr_requests')) || null,
    discardGranularity: Number(readVal('discard_granularity')) || 0
  };
}

async function inspectDriveDetailed(targetMountOrDev, customLabels = {}) {
  const storage = await collectStorageMetrics(customLabels);
  const disk =
    storage.disks.find((d) => d.mountpoint === targetMountOrDev || d.device === targetMountOrDev || d.id === targetMountOrDev) ||
    storage.disks[0];

  if (!disk) {
    const err = new Error('Kein passendes Laufwerk gefunden.');
    err.statusCode = 404;
    throw err;
  }

  const devPath = disk.device && disk.device.startsWith('/dev/') ? disk.device : null;
  const parentDev = devPath
    ? devPath.startsWith('/dev/nvme')
      ? devPath.replace(/p\d+$/, '')
      : devPath.replace(/\d+$/, '')
    : null;

  const queueInfo = readSysBlockQueueInfo(parentDev || devPath || disk.device);

  let smartData = null;
  let smartAvailable = false;
  let smartNote = null;

  for (const candidate of [parentDev, devPath].filter(Boolean)) {
    try {
      const { stdout } = await execFileAsync('smartctl', ['-i', '-H', '-A', '-l', 'selftest', '-l', 'error', '-j', candidate], {
        timeout: 4500
      });
      smartData = JSON.parse(stdout);
      smartAvailable = true;
      break;
    } catch (err) {
      if (err?.stdout) {
        try {
          smartData = JSON.parse(err.stdout);
          smartAvailable = Boolean(smartData?.model_name || smartData?.ata_smart_attributes || smartData?.nvme_smart_health_information_log);
          if (smartAvailable) break;
        } catch {}
      }
      smartNote = 'Direkter SMART-Hardwarezugriff im Container eingeschränkt oder virtuelles Blockgerät — Kernel-/Queue-Diagnose aktiv.';
    }
  }

  const attributes = [];
  const rawAttrs = smartData?.ata_smart_attributes?.table || [];
  for (const a of rawAttrs) {
    attributes.push({
      id: a.id,
      name: a.name || `Attr_${a.id}`,
      value: a.value,
      worst: a.worst,
      thresh: a.thresh,
      rawValue: a.raw?.value ?? 0,
      rawString: a.raw?.string || String(a.raw?.value ?? 0),
      flags: a.flags?.string || '',
      status: parseSmartAttributeStatus(a)
    });
  }

  let nvmeHealth = null;
  const nvmeLog = smartData?.nvme_smart_health_information_log;
  if (nvmeLog) {
    nvmeHealth = {
      criticalWarning: nvmeLog.critical_warning ?? 0,
      temperatureCelsius: nvmeLog.temperature ?? disk.temperatureCelsius,
      availableSparePct: nvmeLog.available_spare ?? null,
      availableSpareThresholdPct: nvmeLog.available_spare_threshold ?? null,
      percentageUsed: nvmeLog.percentage_used ?? null,
      dataUnitsRead: nvmeLog.data_units_read ?? null,
      dataUnitsWritten: nvmeLog.data_units_written ?? null,
      hostReads: nvmeLog.host_reads ?? null,
      hostWrites: nvmeLog.host_writes ?? null,
      powerCycles: nvmeLog.power_cycles ?? null,
      powerOnHours: nvmeLog.power_on_hours ?? disk.powerOnHours,
      unsafeShutdowns: nvmeLog.unsafe_shutdowns ?? null,
      mediaErrors: nvmeLog.media_errors ?? 0,
      numErrLogEntries: nvmeLog.num_err_log_entries ?? 0
    };
  }

  const selfTests = (smartData?.ata_smart_self_test_log?.standard?.table || []).slice(0, 8).map((t) => ({
    type: t.type?.string || 'Self-Test',
    status: t.status?.string || 'Abgeschlossen',
    passed: t.status?.passed !== false,
    lifetimeHours: t.lifetime_hours ?? null,
    remainingPercent: t.status?.remaining_percent ?? 0
  }));

  let healthScore = 100;
  const warnings = [];
  if (disk.healthy === false || smartData?.smart_status?.passed === false) {
    healthScore -= 45;
    warnings.push('SMART meldet kritischen Gesamtzustand');
  }
  for (const attr of attributes) {
    if (attr.status === 'crit') {
      healthScore -= 25;
      warnings.push(`Kritisches SMART-Attribut #${attr.id} (${attr.name}): ${attr.rawString}`);
    } else if (attr.status === 'warn') {
      healthScore -= 10;
      warnings.push(`Auffälliges SMART-Attribut #${attr.id} (${attr.name}): ${attr.rawString}`);
    }
  }
  if (nvmeHealth) {
    if (nvmeHealth.mediaErrors > 0) {
      healthScore -= 30;
      warnings.push(`NVMe Media Errors: ${nvmeHealth.mediaErrors}`);
    }
    if (Number(nvmeHealth.percentageUsed) >= 90) {
      healthScore -= 15;
      warnings.push(`NVMe Abnutzung (Percentage Used): ${nvmeHealth.percentageUsed}%`);
    }
  }
  if (typeof disk.temperatureCelsius === 'number') {
    if (disk.temperatureCelsius >= 60) {
      healthScore -= 20;
      warnings.push(`Hohe Laufwerkstemperatur (${disk.temperatureCelsius} °C)`);
    } else if (disk.temperatureCelsius >= 50) {
      healthScore -= 8;
      warnings.push(`Erhöhte Laufwerkstemperatur (${disk.temperatureCelsius} °C)`);
    }
  }
  if (disk.usedPercent >= 95) {
    healthScore -= 12;
    warnings.push(`Speicherplatz fast erschöpft (${disk.usedPercent}%)`);
  } else if (disk.usedPercent >= 88) {
    healthScore -= 5;
    warnings.push(`Hohe Speicherbelegung (${disk.usedPercent}%)`);
  }
  healthScore = Math.max(0, Math.min(100, Math.round(healthScore)));

  const history = loadDriveBenchmarkHistory(30).filter(
    (b) => b.mountpoint === disk.mountpoint || b.device === disk.device
  );

  return {
    inspectedAt: new Date().toISOString(),
    disk,
    hardware: {
      device: parentDev || devPath || disk.device,
      partition: disk.device,
      model: smartData?.model_name || disk.model || `${disk.diskType} (${disk.fsType})`,
      family: smartData?.model_family || null,
      serialNumber: smartData?.serial_number || null,
      firmwareVersion: smartData?.firmware_version || null,
      rotationRate: smartData?.rotation_rate ?? (queueInfo.rotational ? 7200 : 0),
      formFactor: smartData?.form_factor?.name || null,
      interfaceSpeed: smartData?.interface_speed?.current?.string || smartData?.nvme_pci_vendor ? 'PCIe / NVMe' : null,
      powerCycles: smartData?.power_cycle_count ?? nvmeHealth?.powerCycles ?? null,
      powerOnHours: smartData?.power_on_time?.hours ?? nvmeHealth?.powerOnHours ?? disk.powerOnHours,
      temperatureCelsius: smartData?.temperature?.current ?? nvmeHealth?.temperatureCelsius ?? disk.temperatureCelsius,
      trimSupported: queueInfo.discardGranularity > 0,
      queue: queueInfo
    },
    smart: {
      available: smartAvailable,
      passed: smartData?.smart_status?.passed ?? disk.healthy,
      note: smartNote,
      healthScore,
      warnings,
      attributes,
      nvmeHealth,
      selfTests,
      lifetime: extractLifetimeMetrics(smartData, disk)
    },
    benchmarks: history.slice(0, 12)
  };
}

async function triggerSmartSelfTest(targetDevice, testType = 'short') {
  const mode = testType === 'long' ? 'long' : 'short';
  const rawDev = String(targetDevice || '').trim();
  if (!/^\/dev\/[a-zA-Z0-9_-]+$/.test(rawDev)) {
    const err = new Error('Für einen Hardware-SMART-Selbsttest wird ein physisches Blockgerät (/dev/sdX oder /dev/nvmeXn1) benötigt.');
    err.statusCode = 400;
    throw err;
  }
  const parentDev = rawDev.startsWith('/dev/nvme') ? rawDev.replace(/p\d+$/, '') : rawDev.replace(/\d+$/, '');
  try {
    const { stdout } = await execFileAsync('smartctl', ['-t', mode, parentDev], { timeout: 6000 });
    return {
      ok: true,
      device: parentDev,
      testType: mode,
      message: `SMART-${mode === 'long' ? 'Langzeittest' : 'Kurztest'} auf ${parentDev} gestartet.`,
      output: String(stdout || '').trim().slice(0, 500)
    };
  } catch (err) {
    const out = String(err?.stdout || err?.stderr || err?.message || '').trim();
    const error = new Error(
      `SMART-Selbsttest auf ${parentDev} konnte nicht gestartet werden (ggf. privileged: true erforderlich): ${out.slice(0, 220)}`
    );
    error.statusCode = 400;
    throw error;
  }
}

let activeDriveBenchmark = {
  running: false,
  id: null,
  mountpoint: null,
  label: null,
  device: null,
  diskType: null,
  sizeMb: 128,
  phase: 'idle',
  phaseLabel: 'Bereit',
  percent: 0,
  startedAt: null,
  finishedAt: null,
  error: null,
  liveMetrics: {},
  result: null
};

function computeStatsFromLatencies(samplesMs) {
  if (!Array.isArray(samplesMs) || samplesMs.length === 0) {
    return { avgMs: 0, minMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, histogram: [0, 0, 0, 0, 0, 0] };
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const n = sorted.length;
  const sum = sorted.reduce((a, b) => a + b, 0);
  const pick = (q) => sorted[Math.min(n - 1, Math.max(0, Math.floor(q * (n - 1))))];

  // 6 buckets: <0.1ms, 0.1-0.5ms, 0.5-1ms, 1-5ms, 5-15ms, >15ms
  const buckets = [0, 0, 0, 0, 0, 0];
  for (const ms of sorted) {
    if (ms < 0.1) buckets[0] += 1;
    else if (ms < 0.5) buckets[1] += 1;
    else if (ms < 1.0) buckets[2] += 1;
    else if (ms < 5.0) buckets[3] += 1;
    else if (ms < 15.0) buckets[4] += 1;
    else buckets[5] += 1;
  }

  return {
    avgMs: Math.round((sum / n) * 1000) / 1000,
    minMs: Math.round(sorted[0] * 1000) / 1000,
    p50Ms: Math.round(pick(0.5) * 1000) / 1000,
    p95Ms: Math.round(pick(0.95) * 1000) / 1000,
    p99Ms: Math.round(pick(0.99) * 1000) / 1000,
    maxMs: Math.round(sorted[n - 1] * 1000) / 1000,
    histogram: buckets
  };
}

function resolveWritableBenchDir(mountpoint) {
  const candidates = [];
  if (mountpoint && mountpoint !== '/') {
    candidates.push(mountpoint);
  }
  const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
  if (mountpoint === '/' || !mountpoint) {
    candidates.push(dataDir, '/tmp');
  } else {
    candidates.push(dataDir, '/tmp');
  }

  for (const dir of candidates) {
    try {
      if (!fs.existsSync(dir)) continue;
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    } catch {}
  }
  throw new Error(`Kein Schreibzugriff auf ${mountpoint || '/'} für Benchmark-Testdatei.`);
}

function computeBenchmarkGrade(seqWriteMBs, seqReadMBs, randReadIops, randWriteIops) {
  const seqAvg = (seqWriteMBs + seqReadMBs) / 2;
  const iopsAvg = (randReadIops + randWriteIops) / 2;
  const seqScore = Math.min(60, Math.round((Math.log10(1 + seqAvg) / Math.log10(3500)) * 60));
  const iopsScore = Math.min(40, Math.round((Math.log10(1 + iopsAvg) / Math.log10(60000)) * 40));
  const score = Math.max(10, Math.min(100, seqScore + iopsScore));

  let tier = 'SATA HDD / Basis-Speicher';
  let grade = 'B';
  if (seqAvg >= 1200 || iopsAvg >= 15000) {
    tier = 'NVMe High-Speed SSD';
    grade = 'S+';
  } else if (seqAvg >= 380 || iopsAvg >= 4500) {
    tier = 'Performance SSD';
    grade = 'A+';
  } else if (seqAvg >= 180 || iopsAvg >= 1200) {
    tier = 'SATA SSD / Fast Pool';
    grade = 'A';
  } else if (seqAvg >= 80) {
    tier = 'NAS HDD / Array';
    grade = 'B';
  } else {
    tier = 'Langsamer Datenträger / USB';
    grade = 'C';
  }
  return { score, grade, tier };
}

async function executeDriveBenchmarkJob(disk, sizeMb) {
  const benchDir = resolveWritableBenchDir(disk.mountpoint);
  const benchFile = path.join(benchDir, `.hs-drive-bench-${process.pid}-${Date.now()}.tmp`);
  const totalBytes = sizeMb * 1024 * 1024;
  const seqBlockSize = 1024 * 1024; // 1 MiB
  const randBlockSize = 4096; // 4 KiB
  const totalBlocks = Math.max(16, Math.floor(totalBytes / seqBlockSize));
  const randSampleCount = Math.min(600, Math.max(200, sizeMb * 3));

  const seqBuf = crypto.randomBytes(seqBlockSize);
  const randBuf = crypto.randomBytes(randBlockSize);
  const readSeqBuf = Buffer.allocUnsafe(seqBlockSize);
  const readRandBuf = Buffer.allocUnsafe(randBlockSize);

  let fh = null;
  try {
    // ==================== PHASE 1: SEQUENTIAL WRITE (1 MiB Blocks + fsync) ====================
    activeDriveBenchmark.phase = 'seq_write';
    activeDriveBenchmark.phaseLabel = `Phase 1/4: Sequenzielles Schreiben (${sizeMb} MB, 1 MiB Blöcke + fsync)…`;
    activeDriveBenchmark.percent = 4;

    fh = await fsp.open(benchFile, 'w+');
    const seqWriteSamplesMs = [];
    const seqWriteCurve = [];
    const tSeqWriteStart = process.hrtime.bigint();

    for (let i = 0; i < totalBlocks; i += 1) {
      const t0 = process.hrtime.bigint();
      await fh.write(seqBuf, 0, seqBlockSize, i * seqBlockSize);
      if ((i + 1) % 8 === 0 || i === totalBlocks - 1) {
        await fh.datasync();
      }
      const dtMs = Number(process.hrtime.bigint() - t0) / 1e6;
      seqWriteSamplesMs.push(dtMs);
      const elapsedSec = Math.max(0.001, Number(process.hrtime.bigint() - tSeqWriteStart) / 1e9);
      const curMBs = Math.round(((i + 1) / elapsedSec) * 10) / 10;
      if (i % Math.max(1, Math.floor(totalBlocks / 16)) === 0 || i === totalBlocks - 1) {
        seqWriteCurve.push(curMBs);
      }
      activeDriveBenchmark.percent = 4 + Math.round(((i + 1) / totalBlocks) * 24);
      activeDriveBenchmark.liveMetrics.seqWriteMBs = curMBs;
    }

    const seqWriteTotalSec = Math.max(0.001, Number(process.hrtime.bigint() - tSeqWriteStart) / 1e9);
    const seqWriteMBs = Math.round((sizeMb / seqWriteTotalSec) * 10) / 10;
    const seqWriteStats = computeStatsFromLatencies(seqWriteSamplesMs);
    activeDriveBenchmark.liveMetrics.seqWriteMBs = seqWriteMBs;

    // ==================== PHASE 2: SEQUENTIAL READ (1 MiB Blocks) ====================
    activeDriveBenchmark.phase = 'seq_read';
    activeDriveBenchmark.phaseLabel = `Phase 2/4: Sequenzielles Lesen (${sizeMb} MB, 1 MiB Blöcke)…`;
    const seqReadSamplesMs = [];
    const seqReadCurve = [];
    const tSeqReadStart = process.hrtime.bigint();

    for (let i = 0; i < totalBlocks; i += 1) {
      const t0 = process.hrtime.bigint();
      await fh.read(readSeqBuf, 0, seqBlockSize, i * seqBlockSize);
      const dtMs = Number(process.hrtime.bigint() - t0) / 1e6;
      seqReadSamplesMs.push(dtMs);
      const elapsedSec = Math.max(0.001, Number(process.hrtime.bigint() - tSeqReadStart) / 1e9);
      const curMBs = Math.round(((i + 1) / elapsedSec) * 10) / 10;
      if (i % Math.max(1, Math.floor(totalBlocks / 16)) === 0 || i === totalBlocks - 1) {
        seqReadCurve.push(curMBs);
      }
      activeDriveBenchmark.percent = 28 + Math.round(((i + 1) / totalBlocks) * 24);
      activeDriveBenchmark.liveMetrics.seqReadMBs = curMBs;
    }

    const seqReadTotalSec = Math.max(0.001, Number(process.hrtime.bigint() - tSeqReadStart) / 1e9);
    const seqReadMBs = Math.round((sizeMb / seqReadTotalSec) * 10) / 10;
    const seqReadStats = computeStatsFromLatencies(seqReadSamplesMs);
    activeDriveBenchmark.liveMetrics.seqReadMBs = seqReadMBs;

    // ==================== PHASE 3: RANDOM 4K READ (IOPS & Latency Percentiles) ====================
    activeDriveBenchmark.phase = 'rand_read';
    activeDriveBenchmark.phaseLabel = `Phase 3/4: Random 4K Lesen (${randSampleCount} I/O-Zugriffe, IOPS & Latenz)…`;
    const maxPages = Math.max(1, Math.floor(totalBytes / randBlockSize));
    const randReadSamplesMs = [];
    const tRandReadStart = process.hrtime.bigint();

    for (let i = 0; i < randSampleCount; i += 1) {
      const pageIdx = Math.floor(Math.random() * maxPages);
      const offset = pageIdx * randBlockSize;
      const t0 = process.hrtime.bigint();
      await fh.read(readRandBuf, 0, randBlockSize, offset);
      const dtMs = Number(process.hrtime.bigint() - t0) / 1e6;
      randReadSamplesMs.push(dtMs);
      if ((i + 1) % 25 === 0 || i === randSampleCount - 1) {
        const elapsedSec = Math.max(0.0005, Number(process.hrtime.bigint() - tRandReadStart) / 1e9);
        activeDriveBenchmark.liveMetrics.randReadIops = Math.round((i + 1) / elapsedSec);
        activeDriveBenchmark.percent = 52 + Math.round(((i + 1) / randSampleCount) * 24);
      }
    }

    const randReadTotalSec = Math.max(0.0005, Number(process.hrtime.bigint() - tRandReadStart) / 1e9);
    const randReadIops = Math.round(randSampleCount / randReadTotalSec);
    const randReadMBs = Math.round(((randSampleCount * randBlockSize) / (1024 * 1024) / randReadTotalSec) * 100) / 100;
    const randReadStats = computeStatsFromLatencies(randReadSamplesMs);
    activeDriveBenchmark.liveMetrics.randReadIops = randReadIops;

    // ==================== PHASE 4: RANDOM 4K WRITE (Synced Batches, IOPS & Latency) ====================
    activeDriveBenchmark.phase = 'rand_write';
    activeDriveBenchmark.phaseLabel = `Phase 4/4: Random 4K Schreiben (${randSampleCount} I/O-Zugriffe + Sync)…`;
    const randWriteSamplesMs = [];
    const tRandWriteStart = process.hrtime.bigint();

    for (let i = 0; i < randSampleCount; i += 1) {
      const pageIdx = Math.floor(Math.random() * maxPages);
      const offset = pageIdx * randBlockSize;
      const t0 = process.hrtime.bigint();
      await fh.write(randBuf, 0, randBlockSize, offset);
      if ((i + 1) % 32 === 0 || i === randSampleCount - 1) {
        await fh.datasync();
      }
      const dtMs = Number(process.hrtime.bigint() - t0) / 1e6;
      randWriteSamplesMs.push(dtMs);
      if ((i + 1) % 25 === 0 || i === randSampleCount - 1) {
        const elapsedSec = Math.max(0.0005, Number(process.hrtime.bigint() - tRandWriteStart) / 1e9);
        activeDriveBenchmark.liveMetrics.randWriteIops = Math.round((i + 1) / elapsedSec);
        activeDriveBenchmark.percent = 76 + Math.round(((i + 1) / randSampleCount) * 24);
      }
    }

    const randWriteTotalSec = Math.max(0.0005, Number(process.hrtime.bigint() - tRandWriteStart) / 1e9);
    const randWriteIops = Math.round(randSampleCount / randWriteTotalSec);
    const randWriteMBs = Math.round(((randSampleCount * randBlockSize) / (1024 * 1024) / randWriteTotalSec) * 100) / 100;
    const randWriteStats = computeStatsFromLatencies(randWriteSamplesMs);
    activeDriveBenchmark.liveMetrics.randWriteIops = randWriteIops;

    const rating = computeBenchmarkGrade(seqWriteMBs, seqReadMBs, randReadIops, randWriteIops);

    const finalResult = {
      id: activeDriveBenchmark.id,
      timestamp: new Date().toISOString(),
      mountpoint: disk.mountpoint,
      label: disk.label,
      device: disk.device,
      diskType: disk.diskType,
      fsType: disk.fsType,
      model: disk.model || null,
      sizeMb,
      score: rating.score,
      grade: rating.grade,
      tier: rating.tier,
      seqWrite: {
        mbPerSec: seqWriteMBs,
        iops: Math.round(totalBlocks / seqWriteTotalSec),
        durationSec: Math.round(seqWriteTotalSec * 100) / 100,
        curve: seqWriteCurve,
        latency: seqWriteStats
      },
      seqRead: {
        mbPerSec: seqReadMBs,
        iops: Math.round(totalBlocks / seqReadTotalSec),
        durationSec: Math.round(seqReadTotalSec * 100) / 100,
        curve: seqReadCurve,
        latency: seqReadStats
      },
      rand4kRead: {
        iops: randReadIops,
        mbPerSec: randReadMBs,
        samples: randSampleCount,
        durationSec: Math.round(randReadTotalSec * 100) / 100,
        latency: randReadStats
      },
      rand4kWrite: {
        iops: randWriteIops,
        mbPerSec: randWriteMBs,
        samples: randSampleCount,
        durationSec: Math.round(randWriteTotalSec * 100) / 100,
        latency: randWriteStats
      }
    };

    saveDriveBenchmarkResult(finalResult);
    activeDriveBenchmark.phase = 'done';
    activeDriveBenchmark.phaseLabel = `Benchmark abgeschlossen — Score ${finalResult.score}/100 (${finalResult.grade})`;
    activeDriveBenchmark.percent = 100;
    activeDriveBenchmark.finishedAt = finalResult.timestamp;
    activeDriveBenchmark.result = finalResult;
  } catch (err) {
    activeDriveBenchmark.phase = 'error';
    activeDriveBenchmark.phaseLabel = `Fehler: ${err.message}`;
    activeDriveBenchmark.error = err.message;
    activeDriveBenchmark.finishedAt = new Date().toISOString();
  } finally {
    activeDriveBenchmark.running = false;
    if (fh) {
      try { await fh.close(); } catch {}
    }
    try { await fsp.unlink(benchFile); } catch {}
  }
}

async function startDriveBenchmark(targetMountOrDev, sizeMb = 128, customLabels = {}) {
  if (activeDriveBenchmark.running) {
    const err = new Error('Ein Festplatten-Benchmark läuft bereits. Bitte warte, bis dieser abgeschlossen ist.');
    err.statusCode = 409;
    throw err;
  }
  const storage = await collectStorageMetrics(customLabels);
  const disk =
    storage.disks.find((d) => d.mountpoint === targetMountOrDev || d.device === targetMountOrDev || d.id === targetMountOrDev) ||
    storage.disks[0];

  if (!disk) {
    const err = new Error('Kein Laufwerk zum Benchmarken gefunden.');
    err.statusCode = 404;
    throw err;
  }

  const clampedMb = Math.min(512, Math.max(16, Number(sizeMb) || 128));
  if (disk.availableBytes && disk.availableBytes < clampedMb * 2 * 1024 * 1024) {
    const err = new Error(`Zu wenig freier Speicher auf ${disk.mountpoint} für einen ${clampedMb}-MB-Benchmark.`);
    err.statusCode = 400;
    throw err;
  }

  activeDriveBenchmark = {
    running: true,
    id: `bench-${Date.now()}`,
    mountpoint: disk.mountpoint,
    label: disk.label,
    device: disk.device,
    diskType: disk.diskType,
    sizeMb: clampedMb,
    phase: 'starting',
    phaseLabel: `Initialisiere ${clampedMb} MB Benchmark auf ${disk.label} (${disk.mountpoint})…`,
    percent: 2,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    liveMetrics: { seqWriteMBs: 0, seqReadMBs: 0, randReadIops: 0, randWriteIops: 0 },
    result: null
  };

  setImmediate(() => {
    executeDriveBenchmarkJob(disk, clampedMb);
  });

  return getDriveBenchmarkStatus();
}

function getDriveBenchmarkStatus() {
  return {
    ...activeDriveBenchmark,
    history: loadDriveBenchmarkHistory(20)
  };
}

module.exports = {
  collectStorageMetrics,
  getStorageHistory,
  recordStorageHistory,
  mountHostDevice,
  unmountHostPath,
  formatHostDevice,
  inspectDriveDetailed,
  triggerSmartSelfTest,
  startDriveBenchmark,
  getDriveBenchmarkStatus,
  loadDriveBenchmarkHistory,
  extractLifetimeMetrics
,
  parseSmartAttributeStatus
};
