const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const PROC_DIR = fs.existsSync('/host/proc') ? '/host/proc' : '/proc';
const SYS_DIR = fs.existsSync('/host/sys') ? '/host/sys' : '/sys';

let prevCpuSnapshot = null;
let prevNetSnapshot = null;

function readTextSafe(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function parseProcStat() {
  const raw = readTextSafe(path.join(PROC_DIR, 'stat'));
  if (!raw) return null;

  const lines = raw.split('\n');
  const cpus = [];

  for (const line of lines) {
    if (!line.startsWith('cpu')) continue;
    const parts = line.trim().split(/\s+/);
    const label = parts[0];
    const nums = parts.slice(1).map((v) => Number(v) || 0);
    // user, nice, system, idle, iowait, irq, softirq, steal
    const idle = (nums[3] || 0) + (nums[4] || 0);
    const total = nums.slice(0, 8).reduce((acc, val) => acc + val, 0);
    cpus.push({ label, idle, total });
  }

  return cpus;
}

function getCpuUsage() {
  const current = parseProcStat();
  if (!current || current.length === 0) {
    const load = os.loadavg()[0] || 0;
    const count = os.cpus().length || 1;
    return {
      totalPercent: Math.min(100, Math.round((load / count) * 1000) / 10),
      cores: os.cpus().map((_, idx) => ({ core: idx, percent: 0 }))
    };
  }

  if (!prevCpuSnapshot) {
    prevCpuSnapshot = current;
    return {
      totalPercent: 0,
      cores: current.slice(1).map((_, idx) => ({ core: idx, percent: 0 }))
    };
  }

  const prevMap = new Map(prevCpuSnapshot.map((c) => [c.label, c]));
  let totalPercent = 0;
  const cores = [];

  for (const item of current) {
    const prev = prevMap.get(item.label);
    let pct = 0;
    if (prev) {
      const totalDelta = item.total - prev.total;
      const idleDelta = item.idle - prev.idle;
      if (totalDelta > 0) {
        pct = Math.max(0, Math.min(100, ((totalDelta - idleDelta) / totalDelta) * 100));
      }
    }
    const rounded = Math.round(pct * 10) / 10;
    if (item.label === 'cpu') {
      totalPercent = rounded;
    } else {
      const coreNum = Number(item.label.replace('cpu', '')) || cores.length;
      cores.push({ core: coreNum, percent: rounded });
    }
  }

  prevCpuSnapshot = current;
  return { totalPercent, cores };
}

function getMemoryInfo() {
  const raw = readTextSafe(path.join(PROC_DIR, 'meminfo'));
  if (!raw) {
    const total = os.totalmem();
    const free = os.freemem();
    const used = total - free;
    return {
      totalBytes: total,
      usedBytes: used,
      availableBytes: free,
      cachedBytes: 0,
      swapTotalBytes: 0,
      swapUsedBytes: 0,
      usedPercent: total > 0 ? Math.round((used / total) * 1000) / 10 : 0
    };
  }

  const map = {};
  for (const line of raw.split('\n')) {
    const match = line.match(/^([^:]+):\s+(\d+)/);
    if (match) {
      map[match[1]] = Number(match[2]) * 1024;
    }
  }

  const total = map.MemTotal || os.totalmem();
  const available = map.MemAvailable ?? (map.MemFree || os.freemem());
  const buffers = map.Buffers || 0;
  const cached = (map.Cached || 0) + (map.SReclaimable || 0);
  const used = Math.max(0, total - available);
  const swapTotal = map.SwapTotal || 0;
  const swapFree = map.SwapFree || 0;
  const swapUsed = Math.max(0, swapTotal - swapFree);

  return {
    totalBytes: total,
    usedBytes: used,
    availableBytes: available,
    cachedBytes: buffers + cached,
    swapTotalBytes: swapTotal,
    swapUsedBytes: swapUsed,
    usedPercent: total > 0 ? Math.round((used / total) * 1000) / 10 : 0
  };
}

function getTemperatures() {
  const temps = [];

  // Check thermal zones
  const thermalDir = path.join(SYS_DIR, 'class', 'thermal');
  try {
    if (fs.existsSync(thermalDir)) {
      const entries = fs.readdirSync(thermalDir).filter((e) => e.startsWith('thermal_zone'));
      for (const entry of entries) {
        const tempRaw = readTextSafe(path.join(thermalDir, entry, 'temp'));
        const typeRaw = readTextSafe(path.join(thermalDir, entry, 'type'));
        if (tempRaw !== null) {
          const val = Number(tempRaw.trim()) / 1000;
          if (Number.isFinite(val) && val > 0 && val < 130) {
            temps.push({
              label: (typeRaw || entry).trim(),
              celsius: Math.round(val * 10) / 10
            });
          }
        }
      }
    }
  } catch {
    // ignore permission or missing sysfs errors
  }

  // Check hwmon for coretemp / k10temp / nvme
  const hwmonDir = path.join(SYS_DIR, 'class', 'hwmon');
  try {
    if (fs.existsSync(hwmonDir)) {
      const entries = fs.readdirSync(hwmonDir);
      for (const hw of entries) {
        const hwPath = path.join(hwmonDir, hw);
        const name = (readTextSafe(path.join(hwPath, 'name')) || hw).trim();
        const files = fs.readdirSync(hwPath).filter((f) => /^temp\d+_input$/.test(f));
        for (const f of files) {
          const idx = f.match(/^temp(\d+)_input$/)[1];
          const rawVal = readTextSafe(path.join(hwPath, f));
          const labelVal = readTextSafe(path.join(hwPath, `temp${idx}_label`));
          if (rawVal !== null) {
            const val = Number(rawVal.trim()) / 1000;
            if (Number.isFinite(val) && val > 0 && val < 130) {
              temps.push({
                label: labelVal ? `${name} (${labelVal.trim()})` : name,
                celsius: Math.round(val * 10) / 10
              });
            }
          }
        }
      }
    }
  } catch {
    // ignore
  }

  // Pick primary CPU temperature
  const cpuSensor = temps.find((t) =>
    /package|tctl|tdie|core|cpu|x86_pkg/i.test(t.label)
  ) || temps[0] || null;

  return {
    cpuCelsius: cpuSensor ? cpuSensor.celsius : null,
    sensors: temps.slice(0, 8)
  };
}

let lastNetResult = null;
let lastNetComputedAt = 0;

function resolveHostNetDevPath() {
  if (PROC_DIR === '/host/proc') {
    const pid1NetDev = '/host/proc/1/net/dev';
    if (fs.existsSync(pid1NetDev)) return pid1NetDev;
  }
  return path.join(PROC_DIR, 'net', 'dev');
}

function getNetworkThroughput() {
  const now = Date.now();
  if (lastNetResult && now - lastNetComputedAt < 350) {
    return lastNetResult;
  }

  const raw = readTextSafe(resolveHostNetDevPath());
  const interfaces = [];

  if (raw) {
    const lines = raw.split('\n').slice(2);
    for (const line of lines) {
      if (!line.includes(':')) continue;
      const [namePart, statsPart] = line.split(':');
      const name = namePart.trim();
      if (
        !name ||
        name === 'lo' ||
        name.startsWith('veth') ||
        name.startsWith('br-') ||
        name.startsWith('docker') ||
        name.startsWith('vnet') ||
        name.startsWith('virbr') ||
        name.startsWith('dummy') ||
        name.startsWith('ifb') ||
        name === 'sit0' ||
        name === 'tunl0' ||
        name === 'ip6tnl0'
      ) {
        continue;
      }
      const cols = statsPart.trim().split(/\s+/).map((n) => Number(n) || 0);
      interfaces.push({
        name,
        rxBytes: cols[0] || 0,
        txBytes: cols[8] || 0
      });
    }
  }

  let rxBytesPerSec = 0;
  let txBytesPerSec = 0;
  const perInterface = [];

  if (prevNetSnapshot && now > prevNetSnapshot.timestamp) {
    const dtSec = (now - prevNetSnapshot.timestamp) / 1000;
    const prevMap = new Map(prevNetSnapshot.interfaces.map((i) => [i.name, i]));
    for (const iface of interfaces) {
      const prev = prevMap.get(iface.name);
      let rxRate = 0;
      let txRate = 0;
      if (prev && dtSec > 0.05) {
        rxRate = Math.max(0, (iface.rxBytes - prev.rxBytes) / dtSec);
        txRate = Math.max(0, (iface.txBytes - prev.txBytes) / dtSec);
      }
      rxBytesPerSec += rxRate;
      txBytesPerSec += txRate;
      perInterface.push({
        name: iface.name,
        rxBytesPerSec: Math.round(rxRate),
        txBytesPerSec: Math.round(txRate),
        totalRxBytes: iface.rxBytes,
        totalTxBytes: iface.txBytes
      });
    }
  } else {
    for (const iface of interfaces) {
      perInterface.push({
        name: iface.name,
        rxBytesPerSec: 0,
        txBytesPerSec: 0,
        totalRxBytes: iface.rxBytes,
        totalTxBytes: iface.txBytes
      });
    }
  }

  perInterface.sort((a, b) => {
    const rateDiff = b.rxBytesPerSec + b.txBytesPerSec - (a.rxBytesPerSec + a.txBytesPerSec);
    if (rateDiff !== 0) return rateDiff;
    return b.totalRxBytes + b.totalTxBytes - (a.totalRxBytes + a.totalTxBytes);
  });

  prevNetSnapshot = { timestamp: now, interfaces };
  lastNetComputedAt = now;
  lastNetResult = {
    rxBytesPerSec: Math.round(rxBytesPerSec),
    txBytesPerSec: Math.round(txBytesPerSec),
    interfaces: perInterface
  };

  return lastNetResult;
}

function getOsRelease() {
  const candidates = ['/host/etc/os-release', '/etc/os-release'];
  for (const file of candidates) {
    const raw = readTextSafe(file);
    if (raw) {
      const match = raw.match(/^PRETTY_NAME="?([^"\n]+)"?/m);
      if (match) return match[1];
    }
  }
  return `${os.type()} ${os.release()}`;
}

function getHostHostname() {
  if (process.env.SERVER_NAME) return process.env.SERVER_NAME;
  const hostHostname = readTextSafe('/host/etc/hostname');
  if (hostHostname && hostHostname.trim()) return hostHostname.trim();
  return os.hostname();
}

function getHostUptime() {
  const raw = readTextSafe(path.join(PROC_DIR, 'uptime'));
  if (raw) {
    const val = parseFloat(raw.trim().split(/\s+/)[0]);
    if (Number.isFinite(val)) return Math.floor(val);
  }
  return Math.floor(os.uptime());
}

function getLoadAvg() {
  const raw = readTextSafe(path.join(PROC_DIR, 'loadavg'));
  if (raw) {
    const parts = raw.trim().split(/\s+/);
    return [
      parseFloat(parts[0]) || 0,
      parseFloat(parts[1]) || 0,
      parseFloat(parts[2]) || 0
    ];
  }
  return os.loadavg().map((v) => Math.round(v * 100) / 100);
}

function isTailscaleIpv4(ip) {
  return /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(String(ip || ''));
}

function isPrivateLanIpv4(ip) {
  const s = String(ip || '');
  return (
    s.startsWith('192.168.') ||
    s.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(s)
  );
}

function readHostFibTrieLocalIps() {
  const candidates = [];
  if (PROC_DIR === '/host/proc') {
    candidates.push('/host/proc/1/net/fib_trie');
  }
  candidates.push(path.join(PROC_DIR, 'net', 'fib_trie'));

  const ips = new Set();
  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const lines = fs.readFileSync(filePath, 'utf8').split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (!lines[i].includes('/32 host LOCAL')) continue;
        for (let j = i - 1; j >= Math.max(0, i - 3); j -= 1) {
          const m = lines[j].match(/(\d{1,3}(?:\.\d{1,3}){3})/);
          if (m && !m[1].startsWith('127.')) {
            ips.add(m[1]);
            break;
          }
        }
      }
      if (ips.size > 0) break;
    } catch {
      // ignore unreadable fib_trie
    }
  }
  return [...ips];
}

function getHostNetworkAddresses() {
  const all = new Set(readHostFibTrieLocalIps());
  const nets = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(nets)) {
    if (!addrs || name === 'lo') continue;
    for (const addr of addrs) {
      if (addr.family === 'IPv4' && !addr.internal && !addr.address.startsWith('127.')) {
        if (!name.startsWith('docker') && !name.startsWith('br-') && !name.startsWith('veth')) {
          all.add(addr.address);
        }
      }
    }
  }

  const list = [...all];
  const tailscaleIp = list.find((ip) => isTailscaleIpv4(ip)) || null;
  // Prefer typical home LAN ranges (192.168.x.x, 10.x.x.x) over Docker bridge 172.17.x.x
  const lanIp =
    list.find((ip) => ip.startsWith('192.168.')) ||
    list.find((ip) => ip.startsWith('10.')) ||
    list.find((ip) => isPrivateLanIpv4(ip) && !ip.startsWith('172.17.')) ||
    list.find((ip) => isPrivateLanIpv4(ip)) ||
    null;

  return {
    lanIp,
    tailscaleIp,
    allServerIps: list,
    primaryIp: lanIp || tailscaleIp || list[0] || '127.0.0.1'
  };
}

function getPrimaryIp() {
  return getHostNetworkAddresses().primaryIp;
}

const ALLOW_HOST_POWER = String(process.env.ALLOW_HOST_POWER || 'false').toLowerCase() === 'true';

function triggerHostPower(action) {
  if (!ALLOW_HOST_POWER) {
    throw new Error('Host-Neustart/Herunterfahren ist deaktiviert (ALLOW_HOST_POWER=true setzen).');
  }
  if (!['reboot', 'shutdown'].includes(action)) {
    throw new Error('Ungültige Power-Aktion');
  }
  const { execFile } = require('node:child_process');
  const cmd = action === 'reboot' ? 'reboot' : 'poweroff';
  // Try nsenter into host PID 1 if running privileged with hostPID, else sysrq fallback
  execFile('nsenter', ['-t', '1', '-m', '-u', '-n', '-i', cmd], (err) => {
    if (err) {
      try {
        const sysrq = path.join(PROC_DIR, 'sysrq-trigger');
        fs.writeFileSync(sysrq, action === 'reboot' ? 'b' : 'o');
      } catch {
        // handled asynchronously
      }
    }
  });
  return { ok: true, action };
}

let prevRaplZones = new Map(); // zonePath -> { energyUj, maxRangeUj, ts, name }

function readSysNumber(file) {
  try {
    if (!fs.existsSync(file)) return null;
    const val = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isFinite(val) && val >= 0 ? val : null;
  } catch {
    return null;
  }
}

function readSysText(file) {
  try {
    if (!fs.existsSync(file)) return '';
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

function readRaplZonesWatts(now) {
  const roots = ['/host/sys/class/powercap', '/sys/class/powercap'];
  let pkgWatts = 0;
  let dramWatts = 0;
  let measuredAny = false;

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(root);
    } catch {
      continue;
    }
    let zoneDirs = entries.filter((name) => /^(intel-rapl|amd-rapl):\d+(?::\d+)?$/.test(name));
    if (zoneDirs.length === 0) {
      zoneDirs = entries.filter((name) => /^intel-rapl-mmio:\d+(?::\d+)?$/.test(name));
    }
    if (zoneDirs.length === 0) continue;

    for (const dir of zoneDirs) {
      const full = path.join(root, dir);
      const energyUj = readSysNumber(path.join(full, 'energy_uj'));
      if (energyUj === null) continue;
      const maxRangeUj = readSysNumber(path.join(full, 'max_energy_range_uj')) || 0;
      const zoneName = readSysText(path.join(full, 'name')).toLowerCase();
      const prev = prevRaplZones.get(full);

      if (prev && now > prev.ts) {
        const dtSec = (now - prev.ts) / 1000;
        let dUj = energyUj - prev.energyUj;
        if (dUj < 0 && maxRangeUj > prev.energyUj) {
          dUj = maxRangeUj - prev.energyUj + energyUj;
        }
        // dUj === 0 über >0.4s deutet auf eingefrorenen/virtuellen Counter hin -> nicht als Messung werten
        if (dtSec >= 0.4 && dUj > 0) {
          const w = dUj / 1_000_000 / dtSec;
          if (zoneName === 'dram') {
            dramWatts += w;
          } else if (/^[^:]+:\d+$/.test(dir) || zoneName.startsWith('package')) {
            pkgWatts += w;
            measuredAny = true;
          }
        }
      }
      prevRaplZones.set(full, { energyUj, maxRangeUj, ts: now, name: zoneName });
    }
    break;
  }

  // Unrealistisch niedrige Werte (<0.2 W für eine ganze CPU-Package) verwerfen
  return measuredAny && pkgWatts >= 0.2 ? { pkgWatts, dramWatts } : null;
}

const CPU_OR_SYSTEM_HWMON = /^(k10temp|zenpower|zenergy|fam15h_power|coretemp|acpi_power_meter|power_meter|dell_smm|thinkpad|corsaircpro)$/i;

function readHwmonPowerWatts() {
  const roots = ['/host/sys/class/hwmon', '/sys/class/hwmon'];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    let dirs = [];
    try {
      dirs = fs.readdirSync(root);
    } catch {
      continue;
    }
    let totalWatts = 0;
    const sensors = [];
    for (const d of dirs) {
      const dirPath = path.join(root, d);
      const chipName = readSysText(path.join(dirPath, 'name')) || d;
      // Nur echte CPU-/System-Power-Chips akzeptieren, keine USB/WLAN/NVMe-Peripherie
      if (!CPU_OR_SYSTEM_HWMON.test(chipName)) continue;
      let files = [];
      try {
        files = fs.readdirSync(dirPath);
      } catch {
        continue;
      }
      for (const f of files) {
        const m = /^power(\d+)_(input|average)$/.exec(f);
        if (!m) continue;
        const uw = readSysNumber(path.join(dirPath, f));
        if (uw !== null && uw > 200_000 && uw < 2_000_000_000) {
          const w = uw / 1_000_000;
          totalWatts += w;
          sensors.push({ chip: chipName, watts: Math.round(w * 10) / 10 });
          break;
        }
      }
    }
    if (sensors.length > 0) {
      return { totalWatts, sensors };
    }
  }
  return null;
}

function readPowerSupplyWatts() {
  const roots = ['/host/sys/class/power_supply', '/sys/class/power_supply'];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    let dirs = [];
    try {
      dirs = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const d of dirs) {
      const dirPath = path.join(root, d);
      const type = readSysText(path.join(dirPath, 'type')).toLowerCase();
      // Nur echte Akkus oder USV (niemals USB-PD/AC-Adapter, die Nennwerte wie 5V*1.5A=7.5W melden)
      if (type !== 'battery' && type !== 'ups') continue;
      const status = readSysText(path.join(dirPath, 'status')).toLowerCase();
      if (status !== 'discharging') continue;
      const pNow = readSysNumber(path.join(dirPath, 'power_now'));
      if (pNow !== null && pNow > 500_000) {
        return pNow / 1_000_000;
      }
      const cNow = readSysNumber(path.join(dirPath, 'current_now'));
      const vNow = readSysNumber(path.join(dirPath, 'voltage_now'));
      if (cNow !== null && vNow !== null && cNow > 0 && vNow > 0) {
        const w = (cNow * vNow) / 1e12;
        if (w > 0.5) return w;
      }
    }
  }
  return null;
}

function readCpuFreqRatio() {
  const pairs = [
    ['/host/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq', '/host/sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq'],
    ['/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq', '/sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq']
  ];
  for (const [curF, maxF] of pairs) {
    const cur = readSysNumber(curF);
    const max = readSysNumber(maxF);
    if (cur !== null && max !== null && max > 0) {
      return Math.max(0.15, Math.min(1.2, cur / max));
    }
  }
  return null;
}


function readBatteryStatus() {
  for (const root of ['/host/sys/class/power_supply', '/sys/class/power_supply']) {
    if (!fs.existsSync(root)) continue;
    let dirs = [];
    try {
      dirs = fs.readdirSync(root);
    } catch {
      continue;
    }

    // Netzteil-Status (AC / ADP / USB-C PD) prüfen
    let acOnline = null;
    for (const d of dirs) {
      const dirPath = path.join(root, d);
      const t = readSysText(path.join(dirPath, 'type')).toLowerCase();
      if (t === 'mains' || t === 'usb' || /^(AC|ADP|ucsi)/i.test(d)) {
        const online = readSysNumber(path.join(dirPath, 'online'));
        if (online === 1) acOnline = true;
        else if (online === 0 && acOnline === null) acOnline = false;
      }
    }

    for (const d of dirs) {
      const dirPath = path.join(root, d);
      const t = readSysText(path.join(dirPath, 'type')).toLowerCase();
      if (t !== 'battery' && !/^BAT/i.test(d)) continue;

      let capacityPercent = readSysNumber(path.join(dirPath, 'capacity'));
      const energyNow = readSysNumber(path.join(dirPath, 'energy_now'));
      const energyFull = readSysNumber(path.join(dirPath, 'energy_full'));
      const energyDesign = readSysNumber(path.join(dirPath, 'energy_full_design'));
      const chargeNow = readSysNumber(path.join(dirPath, 'charge_now'));
      const chargeFull = readSysNumber(path.join(dirPath, 'charge_full'));
      const chargeDesign = readSysNumber(path.join(dirPath, 'charge_full_design'));

      if (capacityPercent === null && energyNow !== null && energyFull > 0) {
        capacityPercent = Math.round((energyNow / energyFull) * 100);
      } else if (capacityPercent === null && chargeNow !== null && chargeFull > 0) {
        capacityPercent = Math.round((chargeNow / chargeFull) * 100);
      }
      if (capacityPercent === null) continue;
      capacityPercent = Math.max(0, Math.min(100, Math.round(capacityPercent)));

      const rawStatus = readSysText(path.join(dirPath, 'status')) || 'Unknown';
      const statusLower = rawStatus.toLowerCase();

      const pNow = readSysNumber(path.join(dirPath, 'power_now'));
      const cNow = readSysNumber(path.join(dirPath, 'current_now'));
      const vNow = readSysNumber(path.join(dirPath, 'voltage_now'));
      let powerWatts = null;
      if (pNow !== null && pNow > 0) powerWatts = Math.round((pNow / 1_000_000) * 10) / 10;
      else if (cNow !== null && vNow !== null && cNow > 0 && vNow > 0) {
        powerWatts = Math.round(((cNow * vNow) / 1e12) * 10) / 10;
      }

      let timeRemainingMin = null;
      if (statusLower === 'discharging' && powerWatts && powerWatts > 0.5 && energyNow !== null && energyNow > 0) {
        timeRemainingMin = Math.round(((energyNow / 1_000_000) / powerWatts) * 60);
      }

      let healthPercent = null;
      if (energyFull > 0 && energyDesign > 0) {
        healthPercent = Math.max(1, Math.min(100, Math.round((energyFull / energyDesign) * 100)));
      } else if (chargeFull > 0 && chargeDesign > 0) {
        healthPercent = Math.max(1, Math.min(100, Math.round((chargeFull / chargeDesign) * 100)));
      }

      const cycleCount = readSysNumber(path.join(dirPath, 'cycle_count'));
      const chargeThresholdPercent = readSysNumber(path.join(dirPath, 'charge_control_end_threshold'));

      let statusLabel = 'Unbekannt';
      if (statusLower === 'charging') statusLabel = 'Wird geladen';
      else if (statusLower === 'discharging') statusLabel = 'Akkubetrieb (Entladen)';
      else if (statusLower === 'full') statusLabel = 'Voll geladen';
      else if (statusLower === 'not charging') {
        statusLabel = chargeThresholdPercent ? `Netzbetrieb (Limit ${chargeThresholdPercent}%)` : 'Netzbetrieb (gehalten)';
      }

      return {
        device: d,
        capacityPercent,
        status: rawStatus,
        statusLabel,
        acOnline: acOnline !== null ? acOnline : statusLower !== 'discharging',
        powerWatts,
        timeRemainingMin,
        healthPercent,
        cycleCount,
        chargeThresholdPercent
      };
    }
  }
  return null;
}

function isLaptopHost() {
  for (const root of ['/host/sys/class/power_supply', '/sys/class/power_supply']) {
    try {
      if (fs.existsSync(root) && fs.readdirSync(root).some((d) => /^BAT/i.test(d))) return true;
    } catch {}
  }
  for (const file of ['/host/sys/class/dmi/id/chassis_type', '/sys/class/dmi/id/chassis_type']) {
    const t = readSysNumber(file);
    if (t === 8 || t === 9 || t === 10 || t === 14) return true; // Portable, Laptop, Notebook, Sub Notebook
  }
  return false;
}

function getPowerEstimate(cpuUsagePercent, powerConfig = null) {
  const laptop = isLaptopHost();
  const cfgIdle = Number(powerConfig?.idleWatts);
  const cfgMax = Number(powerConfig?.maxWatts);
  // Wenn auf einem Notebook noch die Desktop-Standardwerte (18/65 W) aktiv sind, realistische Laptop-Werte nutzen
  const idleWatts = Math.max(1, cfgIdle && !(laptop && cfgIdle === 18) ? cfgIdle : laptop ? 7 : 18);
  const maxWatts = Math.max(idleWatts, cfgMax && !(laptop && cfgMax === 65) ? cfgMax : laptop ? 45 : 65);
  const kwhPriceEur = Math.max(0.01, Number(powerConfig?.kwhPriceEur) || 0.32);

  const now = Date.now();
  let watts = null;
  let source = 'estimated';
  let sourceLabel = 'Schätzung (CPU+Takt)';
  const breakdown = { cpuWatts: null, dramWatts: null, boardOverheadWatts: null };

  // 1. Direkte Entlade-Messung (USV / Akku), falls aktiv
  const psuWatts = readPowerSupplyWatts();
  if (psuWatts !== null && psuWatts > 0.5) {
    watts = Math.round(psuWatts * 10) / 10;
    source = 'power_supply';
    sourceLabel = 'Sensor: USV/Akku';
  }

  // 2. RAPL Multi-Zone (Package + optional DRAM)
  const rapl = readRaplZonesWatts(now);
  if (watts === null && rapl) {
    const baseOverhead = Math.round(idleWatts * (laptop ? 0.5 : 0.65) * 10) / 10;
    const total = rapl.pkgWatts + rapl.dramWatts + baseOverhead;
    watts = Math.round(total * 10) / 10;
    source = 'rapl';
    sourceLabel = rapl.dramWatts > 0 ? 'Sensor: RAPL (CPU+DRAM)' : 'Sensor: RAPL (CPU)';
    breakdown.cpuWatts = Math.round(rapl.pkgWatts * 10) / 10;
    breakdown.dramWatts = rapl.dramWatts > 0 ? Math.round(rapl.dramWatts * 10) / 10 : null;
    breakdown.boardOverheadWatts = baseOverhead;
  }

  // 3. hwmon Power-Sensoren (nur echte CPU-/System-Chips)
  if (watts === null) {
    const hwmon = readHwmonPowerWatts();
    if (hwmon && hwmon.totalWatts > 0.5) {
      const isWholeSystem = hwmon.sensors.some((x) => /power_meter/i.test(x.chip));
      const baseOverhead = isWholeSystem ? 0 : Math.round(idleWatts * (laptop ? 0.5 : 0.65) * 10) / 10;
      watts = Math.round((hwmon.totalWatts + baseOverhead) * 10) / 10;
      source = 'hwmon';
      sourceLabel = `Sensor: hwmon (${hwmon.sensors[0].chip})`;
      breakdown.cpuWatts = Math.round(hwmon.totalWatts * 10) / 10;
      breakdown.boardOverheadWatts = baseOverhead || null;
    }
  }

  // 4. Verbesserter Fallback: Takt skaliert nur gewichtet mit CPU-Last (schlafende Kerne im C-State ziehen kaum Strom)
  if (watts === null) {
    const cpuRatio = Math.max(0, Math.min(1, (Number(cpuUsagePercent) || 0) / 100));
    const freqRatio = readCpuFreqRatio();
    const effectiveRatio = freqRatio !== null
      ? Math.min(1, cpuRatio * (0.65 + 0.35 * freqRatio))
      : Math.pow(cpuRatio, 0.9);
    watts = Math.round((idleWatts + (maxWatts - idleWatts) * effectiveRatio) * 10) / 10;
    breakdown.cpuWatts = Math.round((maxWatts - idleWatts) * effectiveRatio * 10) / 10;
    breakdown.boardOverheadWatts = idleWatts;
  }

  const dailyKwh = Math.round(((watts * 24) / 1000) * 100) / 100;
  const monthlyKwh = Math.round(dailyKwh * 30 * 10) / 10;
  const monthlyCostEur = Math.round(monthlyKwh * kwhPriceEur * 100) / 100;

  return {
    watts,
    source,
    sourceLabel,
    breakdown,
    dailyKwh,
    monthlyKwh,
    monthlyCostEur,
    kwhPriceEur,
    idleWatts,
    maxWatts
  };
}

function diagnosePowerSensors() {
  const result = { powercap: [], hwmon: [], powerSupply: [] };
  const tryRead = (file) => {
    try {
      return { ok: true, value: fs.readFileSync(file, 'utf8').trim() };
    } catch (err) {
      return { ok: false, error: err.code || err.message };
    }
  };

  for (const root of ['/host/sys/class/powercap', '/sys/class/powercap']) {
    if (!fs.existsSync(root)) continue;
    try {
      for (const name of fs.readdirSync(root)) {
        if (!/^(intel-rapl|intel-rapl-mmio|amd-rapl):/.test(name)) continue;
        const dir = path.join(root, name);
        const zoneName = readSysText(path.join(dir, 'name')) || name;
        const e = tryRead(path.join(dir, 'energy_uj'));
        result.powercap.push({
          zone: name,
          name: zoneName,
          readable: e.ok,
          energyUj: e.ok ? Number(e.value) : null,
          error: e.ok ? null : e.error
        });
      }
    } catch {}
    break;
  }

  for (const root of ['/host/sys/class/hwmon', '/sys/class/hwmon']) {
    if (!fs.existsSync(root)) continue;
    try {
      for (const d of fs.readdirSync(root)) {
        const dir = path.join(root, d);
        const chip = readSysText(path.join(dir, 'name')) || d;
        const files = fs.readdirSync(dir).filter((f) => /^power\d+_(input|average)$/.test(f));
        for (const f of files) {
          const v = tryRead(path.join(dir, f));
          result.hwmon.push({
            chip,
            sensor: f,
            watts: v.ok ? Math.round((Number(v.value) / 1_000_000) * 100) / 100 : null,
            error: v.ok ? null : v.error
          });
        }
      }
    } catch {}
    break;
  }

  for (const root of ['/host/sys/class/power_supply', '/sys/class/power_supply']) {
    if (!fs.existsSync(root)) continue;
    try {
      for (const d of fs.readdirSync(root)) {
        const dir = path.join(root, d);
        const type = readSysText(path.join(dir, 'type')) || '?';
        const status = readSysText(path.join(dir, 'status')) || '—';
        const pNow = readSysNumber(path.join(dir, 'power_now'));
        const cNow = readSysNumber(path.join(dir, 'current_now'));
        const vNow = readSysNumber(path.join(dir, 'voltage_now'));
        result.powerSupply.push({
          device: d,
          type,
          status,
          powerNowWatts: pNow !== null ? Math.round((pNow / 1_000_000) * 100) / 100 : null,
          calcWatts: cNow !== null && vNow !== null ? Math.round(((cNow * vNow) / 1e12) * 100) / 100 : null
        });
      }
    } catch {}
    break;
  }
  return result;
}

function collectSystemMetrics(customServerName, powerConfig = null) {
  const cpuInfo = os.cpus();
  const cpuModel = (cpuInfo[0] && cpuInfo[0].model ? cpuInfo[0].model : 'Linux CPU')
    .replace(/\s+/g, ' ')
    .trim();
  const cpuUsage = getCpuUsage();
  const memory = getMemoryInfo();
  const temperatures = getTemperatures();
  const network = getNetworkThroughput();
  const loadAvg = getLoadAvg();
  const power = getPowerEstimate(cpuUsage.totalPercent, powerConfig);

  const netAddrs = getHostNetworkAddresses();

  return {
    allowPower: ALLOW_HOST_POWER,
    hostname: customServerName || getHostHostname(),
    rawHostname: getHostHostname(),
    os: getOsRelease(),
    kernel: os.release(),
    arch: os.arch(),
    ipAddress: netAddrs.primaryIp,
    lanIp: netAddrs.lanIp,
    tailscaleIp: netAddrs.tailscaleIp,
    allServerIps: netAddrs.allServerIps,
    uptimeSeconds: getHostUptime(),
    cpu: {
      model: cpuModel,
      coresCount: cpuInfo.length || 1,
      usagePercent: cpuUsage.totalPercent,
      perCore: cpuUsage.cores,
      loadAvg,
      temperatureCelsius: temperatures.cpuCelsius
    },
    memory,
    temperatures,
    network,
    power,
    battery: readBatteryStatus(),
    timestamp: new Date().toISOString()
  };
}

module.exports = {
  collectSystemMetrics,
  triggerHostPower,
  getHostNetworkAddresses,
  diagnosePowerSensors,
  getPowerEstimate,
  readBatteryStatus
};
