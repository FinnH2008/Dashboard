const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const PROC_DIR = fs.existsSync('/host/proc') ? '/host/proc' : '/proc';
const SYS_DIR = fs.existsSync('/host/sys') ? '/host/sys' : '/sys';

const prevProcCpu = new Map(); // pid -> { procTime, ts }

function getDataDir() {
  return process.env.DATA_DIR || path.join(process.cwd(), 'data');
}

function getPingFile() {
  return path.join(getDataDir(), 'ping-targets.json');
}

function getHostCacheFile() {
  return path.join(getDataDir(), 'host-cache.json');
}

function ensureDataDir() {
  const dir = getDataDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function getClkTck() {
  return 100; // Standard Linux USER_HZ
}

function getTotalRamBytes() {
  try {
    const raw = fs.readFileSync(path.join(PROC_DIR, 'meminfo'), 'utf8');
    const match = raw.match(/^MemTotal:\s+(\d+)/m);
    if (match) return Number(match[1]) * 1024;
  } catch {
    // fallback
  }
  return os.totalmem();
}

async function collectHostProcesses(limit = 15) {
  const now = Date.now();
  const totalRam = getTotalRamBytes();
  const pageSize = 4096;
  const clkTck = getClkTck();

  let entries = [];
  try {
    entries = await fsp.readdir(PROC_DIR, { withFileTypes: true });
  } catch {
    return [];
  }

  const pids = entries
    .filter((e) => e.isDirectory() && /^\d+$/.test(e.name))
    .map((e) => Number(e.name));

  const seenPids = new Set(pids);
  const processes = [];

  const batchSize = 32;
  for (let i = 0; i < pids.length; i += batchSize) {
    const chunk = pids.slice(i, i + batchSize);
    const items = await Promise.all(
      chunk.map(async (pid) => {
        try {
          const statRaw = await fsp.readFile(path.join(PROC_DIR, String(pid), 'stat'), 'utf8');
          const rparen = statRaw.lastIndexOf(')');
          if (rparen === -1) return null;
          const lparen = statRaw.indexOf('(');
          const comm = statRaw.slice(lparen + 1, rparen);
          const rest = statRaw.slice(rparen + 2).trim().split(/\s+/);
          const state = rest[0] || '?';
          const ppid = Number(rest[1]) || 0;
          const threads = Math.max(1, Number(rest[17]) || 1);
          const utime = Number(rest[11]) || 0;
          const stime = Number(rest[12]) || 0;
          const rssPages = Number(rest[21]) || 0;
          const rssBytes = Math.max(0, rssPages * pageSize);

          const procTime = utime + stime;
          let cpuPercent = 0;
          const prev = prevProcCpu.get(pid);
          if (prev && now > prev.ts && procTime >= prev.procTime) {
            const dtSec = (now - prev.ts) / 1000;
            const dProcSec = (procTime - prev.procTime) / clkTck;
            if (dtSec > 0.05) {
              cpuPercent = Math.min(100 * (os.cpus().length || 1), Math.round((dProcSec / dtSec) * 1000) / 10);
            }
          }
          prevProcCpu.set(pid, { procTime, ts: now });

          let cmdline = '';
          try {
            const cmdRaw = await fsp.readFile(path.join(PROC_DIR, String(pid), 'cmdline'), 'utf8');
            cmdline = cmdRaw.replace(/\0+/g, ' ').trim();
          } catch {
            // ignore
          }

          let uid = null;
          try {
            uid = fs.statSync(path.join(PROC_DIR, String(pid))).uid;
          } catch {
            // ignore
          }
          return {
            pid,
            ppid,
            threads,
            uid,
            name: comm,
            command: (cmdline || comm).slice(0, 140),
            state,
            cpuPercent,
            rssBytes,
            memPercent: totalRam > 0 ? Math.round((rssBytes / totalRam) * 1000) / 10 : 0
          };
        } catch {
          return null;
        }
      })
    );
    for (const item of items) {
      if (item) processes.push(item);
    }
  }

  for (const oldPid of prevProcCpu.keys()) {
    if (!seenPids.has(oldPid)) prevProcCpu.delete(oldPid);
  }

  processes.sort((a, b) => {
    if (b.cpuPercent !== a.cpuPercent) return b.cpuPercent - a.cpuPercent;
    return b.rssBytes - a.rssBytes;
  });

  return processes.slice(0, limit);
}


let passwdCache = { ts: 0, map: new Map() };
function getUidUserMap() {
  const now = Date.now();
  if (now - passwdCache.ts < 60_000 && passwdCache.map.size > 0) return passwdCache.map;
  const map = new Map();
  for (const file of ['/host/etc/passwd', '/etc/passwd']) {
    try {
      if (!fs.existsSync(file)) continue;
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      for (const line of lines) {
        if (!line || line.startsWith('#')) continue;
        const parts = line.split(':');
        if (parts.length >= 3) {
          const uid = Number(parts[2]);
          if (Number.isFinite(uid) && !map.has(uid)) map.set(uid, parts[0]);
        }
      }
      if (map.size > 0) break;
    } catch {
      // ignore
    }
  }
  passwdCache = { ts: now, map };
  return map;
}


const processPeaks = new Map();
const PEAK_WINDOW_MS = 60 * 60 * 1000;

function recordProcessPeaks(processes) {
  const now = Date.now();
  for (const [k, v] of processPeaks.entries()) {
    if (now - v.ts > PEAK_WINDOW_MS) processPeaks.delete(k);
  }
  for (const p of processes) {
    if ((p.cpuPercent || 0) < 1 && (p.rssBytes || 0) < 20 * 1024 * 1024) continue;
    const key = p.name;
    const cur = processPeaks.get(key);
    const score = (p.cpuPercent || 0) * 10 + (p.rssBytes || 0) / (1024 * 1024);
    const curScore = cur ? cur.peakCpu * 10 + cur.peakRss / (1024 * 1024) : -1;
    if (!cur || score > curScore) {
      processPeaks.set(key, {
        name: p.name,
        pid: p.pid,
        peakCpu: Math.max(cur?.peakCpu || 0, p.cpuPercent || 0),
        peakRss: Math.max(cur?.peakRss || 0, p.rssBytes || 0),
        ts: now,
        at: new Date(now).toISOString(),
        command: p.command
      });
    } else {
      cur.peakCpu = Math.max(cur.peakCpu, p.cpuPercent || 0);
      cur.peakRss = Math.max(cur.peakRss, p.rssBytes || 0);
    }
  }
  return [...processPeaks.values()]
    .sort((a, b) => (b.peakCpu - a.peakCpu) || (b.peakRss - a.peakRss))
    .slice(0, 6);
}

async function collectHostProcessesDetailed({ limit = 120, sort = 'cpu', dir = 'desc', query = '', stateFilter = '' } = {}) {
  const all = await collectHostProcesses(500);
  const peaks = recordProcessPeaks(all);
  const uidMap = getUidUserMap();
  const summary = { total: all.length, running: 0, sleeping: 0, zombie: 0, threads: 0 };
  for (const p of all) {
    if (p.state === 'R') summary.running += 1;
    else if (p.state === 'Z') summary.zombie += 1;
    else summary.sleeping += 1;
    summary.threads += p.threads || 1;
    if (p.uid !== undefined && !p.user) {
      p.user = uidMap.get(p.uid) || String(p.uid);
    }
  }

  const q = String(query || '').trim().toLowerCase();
  const st = String(stateFilter || '').trim().toUpperCase();
  let filtered = all.filter((p) => {
    if (st && p.state !== st) return false;
    if (q) {
      const hay = `${p.pid} ${p.name} ${p.command} ${p.user || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const factor = dir === 'asc' ? 1 : -1;
  filtered.sort((a, b) => {
    if (sort === 'mem') return (a.rssBytes - b.rssBytes) * factor;
    if (sort === 'pid') return (a.pid - b.pid) * factor;
    if (sort === 'name') return a.name.localeCompare(b.name) * factor;
    if (sort === 'threads') return ((a.threads || 1) - (b.threads || 1)) * factor;
    if (a.cpuPercent !== b.cpuPercent) return (a.cpuPercent - b.cpuPercent) * factor;
    return (a.rssBytes - b.rssBytes) * factor;
  });

  return {
    collectedAt: new Date().toISOString(),
    procSource: PROC_DIR,
    canSignal: String(process.env.ALLOW_HOST_POWER || 'false').toLowerCase() === 'true' ||
      String(process.env.ALLOW_DOCKER_CONTROL || 'false').toLowerCase() === 'true',
    summary,
    peaks,
    processes: filtered.slice(0, Math.max(10, Math.min(300, Number(limit) || 120)))
  };
}

function signalHostProcess(pid, signal = 'SIGTERM') {
  const allowed =
    String(process.env.ALLOW_HOST_POWER || 'false').toLowerCase() === 'true' ||
    String(process.env.ALLOW_DOCKER_CONTROL || 'false').toLowerCase() === 'true';
  if (!allowed) {
    const err = new Error('Prozess-Steuerung deaktiviert (ALLOW_DOCKER_CONTROL=true oder ALLOW_HOST_POWER=true setzen).');
    err.statusCode = 403;
    throw err;
  }
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 1 || numPid === process.pid) {
    const err = new Error('Ungültige oder geschützte PID.');
    err.statusCode = 400;
    throw err;
  }
  const sig = String(signal || 'SIGTERM').toUpperCase();
  if (!['SIGTERM', 'SIGKILL', 'SIGHUP', 'SIGINT'].includes(sig)) {
    const err = new Error('Nicht unterstütztes Signal.');
    err.statusCode = 400;
    throw err;
  }
  process.kill(numPid, sig);
  return { ok: true, pid: numPid, signal: sig };
}

function decodeHexIpv4(hex) {
  if (!hex || hex.length !== 8) return '0.0.0.0';
  const b = [
    parseInt(hex.slice(6, 8), 16),
    parseInt(hex.slice(4, 6), 16),
    parseInt(hex.slice(2, 4), 16),
    parseInt(hex.slice(0, 2), 16)
  ];
  return b.join('.');
}

function decodeHexIpv6(hex) {
  if (!hex || hex.length !== 32) return '::';
  if (/^0+$/.test(hex)) return '::';
  if (hex === '00000000000000000000000001000000') return '::1';
  if (hex.startsWith('0000000000000000ffff0000')) {
    return decodeHexIpv4(hex.slice(24));
  }
  const groups = [];
  for (let i = 0; i < 32; i += 8) {
    const word = hex.slice(i, i + 8);
    groups.push(word.slice(6, 8) + word.slice(4, 6));
    groups.push(word.slice(2, 4) + word.slice(0, 2));
  }
  return groups.join(':');
}

function resolveHostNetPath(filename) {
  if (PROC_DIR === '/host/proc') {
    const pid1Path = `/host/proc/1/net/${filename}`;
    if (fs.existsSync(pid1Path)) return pid1Path;
  }
  return path.join(PROC_DIR, 'net', filename);
}

function parseProcNetTcp(filename, protoLabel, isV6) {
  const filePath = resolveHostNetPath(filename);
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split('\n').slice(1);
    const out = [];
    for (const line of lines) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 4) continue;
      const st = cols[3];
      if (st !== '0A') continue; // TCP_LISTEN
      const [ipHex, portHex] = cols[1].split(':');
      const port = parseInt(portHex, 16);
      if (!Number.isFinite(port) || port <= 0) continue;
      const address = isV6 ? decodeHexIpv6(ipHex) : decodeHexIpv4(ipHex);
      const inode = cols[9] || '';
      out.push({ proto: protoLabel, address, port, inode });
    }
    return out;
  } catch {
    return [];
  }
}

function collectListeningPorts(dockerContainers = []) {
  const portToContainers = new Map();
  for (const c of dockerContainers) {
    if (c.state !== 'running') continue;
    for (const p of c.ports || []) {
      const existing = portToContainers.get(p.publicPort) || [];
      if (!existing.includes(c.name)) existing.push(c.name);
      portToContainers.set(p.publicPort, existing);
    }
  }

  const raw = [
    ...parseProcNetTcp('tcp', 'TCP4', false),
    ...parseProcNetTcp('tcp6', 'TCP6', true)
  ];

  const merged = new Map();
  for (const entry of raw) {
    const key = `${entry.proto}:${entry.port}:${entry.address}`;
    if (!merged.has(key)) {
      const containers = portToContainers.get(entry.port) || [];
      const addrLower = String(entry.address || '').toLowerCase();
      let scope = 'LAN / Alle';
      if (
        addrLower === '::1' ||
        addrLower.startsWith('127.') ||
        addrLower.startsWith('::ffff:127.')
      ) {
        scope = 'localhost';
      } else if (
        /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(addrLower) ||
        addrLower.startsWith('fd7a:115c:a1e0:')
      ) {
        scope = 'Tailscale / VPN';
      }
      merged.set(key, {
        proto: entry.proto,
        address: entry.address,
        port: entry.port,
        scope,
        service: containers.length > 0 ? `Docker: ${containers.join(', ')}` : guessWellKnownPort(entry.port)
      });
    }
  }

  return [...merged.values()].sort((a, b) => a.port - b.port);
}

function guessWellKnownPort(port) {
  const map = {
    22: 'SSH',
    53: 'DNS',
    80: 'HTTP',
    139: 'Samba NetBIOS',
    443: 'HTTPS',
    445: 'Samba (SMB)',
    2283: 'Immich',
    3080: 'Homeserver Dashboard',
    5000: 'Registry / Dienst',
    8080: 'HTTP Alt',
    8096: 'Jellyfin',
    9000: 'Portainer',
    9443: 'Portainer HTTPS',
    32400: 'Plex',
    41641: 'Tailscale',
    51820: 'WireGuard'
  };
  return map[port] || 'Host-Dienst';
}

function collectVpnStatus(dockerContainers = []) {
  const checkedAt = new Date().toISOString();
  const netDevPath = resolveHostNetPath('dev');
  const devStats = new Map();
  if (fs.existsSync(netDevPath)) {
    try {
      const raw = fs.readFileSync(netDevPath, 'utf8');
      for (const line of raw.split('\n').slice(2)) {
        if (!line.includes(':')) continue;
        const [ifaceRaw, valsRaw] = line.split(':');
        const iface = ifaceRaw.trim();
        const vals = valsRaw.trim().split(/\s+/).map((v) => Number(v) || 0);
        devStats.set(iface, { rxBytes: vals[0] || 0, txBytes: vals[8] || 0 });
      }
    } catch {
      // ignore
    }
  }

  // Also scan host /sys/class/net for tunnel interfaces not visible inside container os.networkInterfaces()
  const sysNetNames = [];
  const sysNetOper = new Map();
  try {
    const sysNetDir = path.join(SYS_DIR, 'class', 'net');
    if (fs.existsSync(sysNetDir)) {
      for (const name of fs.readdirSync(sysNetDir)) {
        sysNetNames.push(name);
        try {
          const oper = fs.readFileSync(path.join(sysNetDir, name, 'operstate'), 'utf8').trim().toLowerCase();
          sysNetOper.set(name, oper);
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }

  const osIfaces = os.networkInterfaces();
  const vpnInterfaces = [];
  const candidateNames = new Set([...devStats.keys(), ...sysNetNames, ...Object.keys(osIfaces)]);

  for (const name of candidateNames) {
    const lower = name.toLowerCase();
    let provider = null;
    if (lower.startsWith('tailscale')) provider = 'Tailscale';
    else if (lower.startsWith('wg')) provider = 'WireGuard';
    else if (lower.startsWith('tun') || lower.startsWith('tap') || lower.startsWith('utun')) provider = 'VPN Tunnel';
    else if (lower.startsWith('zt')) provider = 'ZeroTier';
    if (!provider) continue;

    const addrs = (osIfaces[name] || []).map((a) => `${a.address}`).filter(Boolean);
    const stats = devStats.get(name) || { rxBytes: 0, txBytes: 0 };
    const oper = sysNetOper.get(name) || '';
    const active = oper ? oper !== 'down' : true;
    vpnInterfaces.push({
      interface: name,
      provider,
      active,
      addresses: addrs,
      rxBytes: stats.rxBytes,
      txBytes: stats.txBytes,
      checkedAt
    });
  }

  const vpnContainers = dockerContainers
    .filter((c) => c.state === 'running' && /(tailscale|wireguard|wg-easy|headscale|zerotier|gluetun|openvpn)/i.test(`${c.name} ${c.image}`))
    .map((c) => ({
      name: c.name,
      image: c.image,
      statusText: c.statusText,
      checkedAt
    }));

  return {
    checkedAt,
    interfaces: vpnInterfaces,
    containers: vpnContainers
  };
}

function loadPingTargets() {
  ensureDataDir();
  const file = getPingFile();
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function persistPingTargetsRaw(list) {
  ensureDataDir();
  fs.writeFileSync(getPingFile(), JSON.stringify(list, null, 2), 'utf8');
}

function savePingTargets(list = []) {
  ensureDataDir();
  const existingById = new Map(loadPingTargets().map((t) => [t.id, t]));
  const clean = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || '').trim().slice(0, 60);
    const host = String(item.host || '').trim().slice(0, 120);
    const portNum = Number(item.port);
    const port = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : null;
    if (!host || !/^[a-zA-Z0-9._:-]+$/.test(host)) continue;
    const id = String(item.id || `ping-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    const prev = existingById.get(id);
    const sameEndpoint = prev && prev.host === host && (prev.port ?? null) === port;
    clean.push({
      id,
      name: name || host,
      host,
      port,
      ...(sameEndpoint
        ? {
            online: prev.online,
            latencyMs: prev.latencyMs ?? null,
            method: prev.method || null,
            error: prev.error || null,
            checkedAt: prev.checkedAt || null,
            lastOnlineAt: prev.lastOnlineAt || null
          }
        : {})
    });
  }
  persistPingTargetsRaw(clean);
  return clean;
}

function tcpProbe(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const start = performance.now();
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = (online, err = null) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve({
        online,
        latencyMs: online ? Math.max(0.1, Math.round((performance.now() - start) * 10) / 10) : null,
        method: `TCP:${port}`,
        error: err
      });
    };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => finish(true));
    socket.on('timeout', () => finish(false, 'Zeitüberschreitung'));
    socket.on('error', (err) => finish(false, err.code || err.message));
  });
}

async function icmpPing(host) {
  const start = performance.now();
  try {
    const { stdout } = await execFileAsync('ping', ['-c', '1', '-W', '1', host], { timeout: 2000 });
    const match = stdout.match(/time[=<]([\d.]+)\s*ms/i);
    const latencyMs = match ? Number(match[1]) : Math.round((performance.now() - start) * 10) / 10;
    return { online: true, latencyMs, method: 'ICMP', error: null };
  } catch (err) {
    return { online: false, latencyMs: null, method: 'ICMP', error: err.code === 'ENOENT' ? 'ping fehlt' : 'Nicht erreichbar' };
  }
}

async function checkSinglePingTarget(target) {
  const checkedAt = new Date().toISOString();
  let res;
  if (target.port) {
    res = await tcpProbe(target.host, target.port);
  } else {
    const icmp = await icmpPing(target.host);
    if (icmp.error === 'ping fehlt') {
      res = await tcpProbe(target.host, 80, 1200);
    } else {
      res = icmp;
    }
  }
  return {
    ...target,
    ...res,
    checkedAt,
    lastOnlineAt: res.online ? checkedAt : target.lastOnlineAt || null
  };
}

async function checkAllPingTargets() {
  const targets = loadPingTargets();
  if (targets.length === 0) return [];
  const checked = await Promise.all(targets.map((t) => checkSinglePingTarget(t)));
  try {
    persistPingTargetsRaw(checked);
  } catch {
    // ignore fs write error
  }
  return checked;
}

const { loadSslTargets } = require('./ssl');

function readTailUtf8(filePath, maxBytes = 262144) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    const size = stat.size;
    const start = Math.max(0, size - maxBytes);
    const len = size - start;
    if (len <= 0) return '';
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function resolveLogFile(envKey, candidates) {
  const override = (process.env[envKey] || '').trim();
  if (override && fs.existsSync(override)) return override;
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function collectSshAndFail2ban(processes = []) {
  const checkedAt = new Date().toISOString();
  const authLogPath = resolveLogFile('HOST_AUTH_LOG', [
    '/host/var/log/auth.log',
    '/host/var/log/secure',
    '/var/log/auth.log',
    '/var/log/secure'
  ]);
  const f2bLogPath = resolveLogFile('HOST_FAIL2BAN_LOG', [
    '/host/var/log/fail2ban.log',
    '/var/log/fail2ban.log'
  ]);

  const activeSessions = [];
  for (const p of processes) {
    const cmd = String(p.command || p.name || '');
    if (/sshd:\s+([^\s\[]+)/i.test(cmd) && !cmd.includes('[listener]') && !cmd.includes('[net]')) {
      const m = cmd.match(/sshd:\s+([^\s\[@]+)/i);
      activeSessions.push({
        pid: p.pid,
        user: m ? m[1] : 'ssh',
        command: cmd
      });
    }
  }

  const failedLogins = [];
  const acceptedLogins = [];
  if (authLogPath) {
    const raw = readTailUtf8(authLogPath) || '';
    const lines = raw.split('\n');
    for (let i = lines.length - 1; i >= 0 && (failedLogins.length < 25 || acceptedLogins.length < 10); i -= 1) {
      const line = lines[i];
      if (!line || !line.includes('sshd')) continue;
      const tsMatch = line.match(/^(\d{4}-\d{2}-\d{2}T\S+|[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2})/);
      const ts = tsMatch ? tsMatch[1] : '';

      if (failedLogins.length < 25 && (/Failed password/i.test(line) || /Invalid user/i.test(line))) {
        const userMatch = line.match(/(?:for invalid user|for|Invalid user)\s+(\S+)/i);
        const ipMatch = line.match(/from\s+([0-9a-fA-F.:]+)/);
        failedLogins.push({
          ts,
          user: userMatch ? userMatch[1] : 'unknown',
          ip: ipMatch ? ipMatch[1] : '—',
          reason: /Invalid user/i.test(line) ? 'Ungültiger Benutzer' : 'Falsches Passwort'
        });
      } else if (acceptedLogins.length < 10 && /Accepted\s+(?:password|publickey)/i.test(line)) {
        const m = line.match(/Accepted\s+(\S+)\s+for\s+(\S+)\s+from\s+([0-9a-fA-F.:]+)/i);
        if (m) {
          acceptedLogins.push({
            ts,
            method: m[1],
            user: m[2],
            ip: m[3]
          });
        }
      }
    }
  }

  const bannedMap = new Map();
  const recentBans = [];
  if (f2bLogPath) {
    const raw = readTailUtf8(f2bLogPath) || '';
    const lines = raw.split('\n');
    for (const line of lines) {
      if (!line) continue;
      const banMatch = line.match(/^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:,\d+)?)\s+.*\[([^\]]+)\]\s+(Ban|Unban)\s+([0-9a-fA-F.:]+)/);
      if (!banMatch) continue;
      const [, ts, jail, action, ip] = banMatch;
      const cleanTs = ts.replace(',', '.');
      if (action === 'Ban') {
        bannedMap.set(`${jail}:${ip}`, { ip, jail, ts: cleanTs });
        recentBans.unshift({ ip, jail, action: 'Ban', ts: cleanTs });
      } else {
        bannedMap.delete(`${jail}:${ip}`);
        recentBans.unshift({ ip, jail, action: 'Unban', ts: cleanTs });
      }
    }
  }

  return {
    checkedAt,
    authLogAvailable: Boolean(authLogPath),
    fail2banLogAvailable: Boolean(f2bLogPath),
    activeSessions,
    failedLogins,
    acceptedLogins,
    bannedIps: Array.from(bannedMap.values()),
    recentBans: recentBans.slice(0, 20)
  };
}

function saveHostCacheSnapshot(payload) {
  try {
    ensureDataDir();
    fs.writeFileSync(
      getHostCacheFile(),
      JSON.stringify(
        {
          collectedAt: payload.collectedAt,
          procSource: payload.procSource,
          sysSource: payload.sysSource,
          vpn: payload.vpn,
          security: payload.security || null,
          sslTargets: payload.sslTargets || [],
          processes: payload.processes || [],
          ports: payload.ports || [],
          processesCount: (payload.processes || []).length,
          portsCount: (payload.ports || []).length,
          pingTargets: payload.pingTargets || []
        },
        null,
        2
      ),
      'utf8'
    );
  } catch {
    // ignore fs error
  }
}

function loadHostCacheSnapshot() {
  try {
    const file = getHostCacheFile();
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

async function collectHostAndNetworkStatus(dockerContainers = []) {
  const [processes, pingTargets] = await Promise.all([
    collectHostProcesses(15),
    checkAllPingTargets()
  ]);
  const ports = collectListeningPorts(dockerContainers);
  const vpn = collectVpnStatus(dockerContainers);
  const security = collectSshAndFail2ban(processes);
  const sslTargets = loadSslTargets();
  const collectedAt = new Date().toISOString();

  const payload = {
    collectedAt,
    procSource: PROC_DIR,
    sysSource: SYS_DIR,
    processes,
    ports,
    vpn,
    security,
    sslTargets,
    pingTargets
  };
  saveHostCacheSnapshot(payload);
  return payload;
}

module.exports = {
  collectHostAndNetworkStatus,
  loadPingTargets,
  savePingTargets,
  loadHostCacheSnapshot,
  collectHostProcessesDetailed,
  signalHostProcess
,
  decodeHexIpv4,
  decodeHexIpv6
};
