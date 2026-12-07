const fs = require('node:fs');
const path = require('node:path');
const { loadOrCreateVapidKeys, sendWebPush } = require('../webpush');

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const NOTIF_FILE = path.join(DATA_DIR, 'notifications.json');

const RULE_DEFINITIONS = {
  batteryLow:       { label: 'Akku niedrig (Entladen)',     unit: '%',   defaultThreshold: 25, defaultLevel: 'auto' },
  acPowerLost:      { label: 'Stromausfall / Netzteil',     unit: null,  defaultThreshold: null, defaultLevel: 'auto' },
  smart:            { label: 'SMART / Sektor- / Wear-Alarm',unit: '%',   defaultThreshold: 15, defaultLevel: 'crit' },
  diskMissing:      { label: 'Festplatte ausgehängt/fehlt', unit: null,  defaultThreshold: null, defaultLevel: 'crit' },
  diskFull:         { label: 'Laufwerk fast voll',          unit: '%',   defaultThreshold: 90, defaultLevel: 'auto' },
  diskSpike:        { label: 'Plötzliches Speicherwachstum',unit: '%',   defaultThreshold: 5,  defaultLevel: 'warn' },
  diskTemp:         { label: 'Hohe Festplatten-Temperatur', unit: '°C',  defaultThreshold: 55, defaultLevel: 'auto' },
  cpuTemp:          { label: 'Hohe CPU-Temperatur',         unit: '°C',  defaultThreshold: 82, defaultLevel: 'auto' },
  cpuHigh:          { label: 'CPU-Dauerlast (≥ 45s)',       unit: '%',   defaultThreshold: 90, defaultLevel: 'auto' },
  ramHigh:          { label: 'Hohe RAM-Auslastung',         unit: '%',   defaultThreshold: 88, defaultLevel: 'auto' },
  containerDown:      { label: 'Container Stop / OOM / Health',   unit: null, defaultThreshold: null, defaultLevel: 'auto' },
  containerLifecycle: { label: 'Container Start / Restart / Neu', unit: null, defaultThreshold: null, defaultLevel: 'ok' },
  containerUpdates:   { label: 'Container-Updates verfügbar',     unit: null, defaultThreshold: null, defaultLevel: 'ok' },
  watchdog:         { label: 'Watchdog / SSL-Events',       unit: null,  defaultThreshold: null, defaultLevel: 'auto' },
  sshBruteForce:    { label: 'SSH-Fehlversuche / Bans',     unit: '×',   defaultThreshold: 10, defaultLevel: 'warn' }
};

function buildDefaultRules() {
  const out = {};
  for (const [id, def] of Object.entries(RULE_DEFINITIONS)) {
    out[id] = {
      enabled: true,
      threshold: def.defaultThreshold,
      channels: ['all'],
      levelOverride: 'auto'
    };
  }
  return out;
}

const DEFAULT_CONFIG = {
  enabled: false,
  cooldownMinutes: 30,
  quietHours: {
    enabled: false,
    start: '23:00',
    end: '07:00',
    allowCritical: true
  },
  triggers: {
    smart: true,
    diskFull: true,
    cpuTemp: true,
    diskTemp: true,
    watchdog: true,
    batteryLow: true,
    acPowerLost: true,
    ramHigh: true,
    cpuHigh: true,
    containerDown: true,
    containerLifecycle: true,
    containerUpdates: true,
    diskMissing: true,
    diskSpike: true,
    sshBruteForce: true
  },
  rules: buildDefaultRules(),
  channels: {
    ntfy: { enabled: false, url: 'https://ntfy.sh', topic: '', token: '' },
    discord: { enabled: false, webhookUrl: '' },
    telegram: { enabled: false, botToken: '', chatId: '' },
    webhook: { enabled: false, url: '', secret: '' }
  },
  pushSubscriptions: [],
  history: []
};

const lastSentByKey = new Map();
let lastEvaluateAt = 0;

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function loadNotificationData() {
  ensureDataDir();
  if (!fs.existsSync(NOTIF_FILE)) {
    return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(NOTIF_FILE, 'utf8'));
    return {
      enabled: Boolean(parsed.enabled),
      cooldownMinutes: Math.max(1, Math.min(1440, Number(parsed.cooldownMinutes) || 30)),
      quietHours: { ...DEFAULT_CONFIG.quietHours, ...(parsed.quietHours || {}) },
      rules: Object.fromEntries(
        Object.keys(RULE_DEFINITIONS).map((id) => {
          const def = buildDefaultRules()[id];
          const saved = parsed.rules?.[id] || {};
          const trigEnabled = parsed.triggers?.[id];
          return [id, {
            ...def,
            ...saved,
            enabled: saved.enabled !== undefined ? Boolean(saved.enabled) : (trigEnabled !== undefined ? Boolean(trigEnabled) : def.enabled),
            channels: Array.isArray(saved.channels) && saved.channels.length ? saved.channels : ['all']
          }];
        })
      ),
      triggers: {
        ...DEFAULT_CONFIG.triggers,
        ...(parsed.triggers && typeof parsed.triggers === 'object' ? parsed.triggers : {})
      },
      channels: {
        ntfy: {
          ...DEFAULT_CONFIG.channels.ntfy,
          ...(parsed.channels?.ntfy || {})
        },
        discord: {
          ...DEFAULT_CONFIG.channels.discord,
          ...(parsed.channels?.discord || {})
        },
        telegram: {
          ...DEFAULT_CONFIG.channels.telegram,
          ...(parsed.channels?.telegram || {})
        },
        webhook: {
          ...DEFAULT_CONFIG.channels.webhook,
          ...(parsed.channels?.webhook || {})
        }
      },
      pushSubscriptions: Array.isArray(parsed.pushSubscriptions) ? parsed.pushSubscriptions.slice(0, 20) : [],
      history: Array.isArray(parsed.history) ? parsed.history.slice(0, 40) : []
    };
  } catch {
    return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  }
}

function saveNotificationData(data) {
  ensureDataDir();
  const clean = {
    enabled: Boolean(data.enabled),
    cooldownMinutes: Math.max(1, Math.min(1440, Number(data.cooldownMinutes) || 30)),
    quietHours: data.quietHours,
    triggers: data.triggers,
    rules: data.rules,
    ruleDefinitions: RULE_DEFINITIONS,
    channels: data.channels,
    pushSubscriptions: Array.isArray(data.pushSubscriptions) ? data.pushSubscriptions.slice(0, 20) : [],
    history: (data.history || []).slice(0, 40)
  };
  fs.writeFileSync(NOTIF_FILE, JSON.stringify(clean, null, 2), { mode: 0o600, encoding: 'utf8' });
  return clean;
}

function getPublicNotificationState() {
  const data = loadNotificationData();
  return {
    enabled: data.enabled,
    cooldownMinutes: data.cooldownMinutes,
    quietHours: data.quietHours,
    triggers: data.triggers,
    rules: data.rules,
    ruleDefinitions: RULE_DEFINITIONS,
    channels: {
      ntfy: {
        enabled: Boolean(data.channels.ntfy.enabled),
        url: data.channels.ntfy.url || 'https://ntfy.sh',
        topic: data.channels.ntfy.topic || '',
        hasToken: Boolean(data.channels.ntfy.token)
      },
      discord: {
        enabled: Boolean(data.channels.discord.enabled),
        hasWebhookUrl: Boolean(data.channels.discord.webhookUrl)
      },
      telegram: {
        enabled: Boolean(data.channels.telegram.enabled),
        chatId: data.channels.telegram.chatId || '',
        hasBotToken: Boolean(data.channels.telegram.botToken)
      },
      webhook: {
        enabled: Boolean(data.channels.webhook.enabled),
        url: data.channels.webhook.url || '',
        hasSecret: Boolean(data.channels.webhook.secret)
      }
    },
    history: data.history || []
  };
}

function saveNotificationConfig(patch = {}) {
  const current = loadNotificationData();
  const nextTriggers = {
    smart: patch.triggers?.smart !== undefined ? Boolean(patch.triggers.smart) : current.triggers.smart,
    diskFull: patch.triggers?.diskFull !== undefined ? Boolean(patch.triggers.diskFull) : current.triggers.diskFull,
    cpuTemp: patch.triggers?.cpuTemp !== undefined ? Boolean(patch.triggers.cpuTemp) : current.triggers.cpuTemp,
    diskTemp: patch.triggers?.diskTemp !== undefined ? Boolean(patch.triggers.diskTemp) : current.triggers.diskTemp,
    watchdog: patch.triggers?.watchdog !== undefined ? Boolean(patch.triggers.watchdog) : current.triggers.watchdog,
    batteryLow: patch.triggers?.batteryLow !== undefined ? Boolean(patch.triggers.batteryLow) : current.triggers.batteryLow,
    acPowerLost: patch.triggers?.acPowerLost !== undefined ? Boolean(patch.triggers.acPowerLost) : current.triggers.acPowerLost,
    ramHigh: patch.triggers?.ramHigh !== undefined ? Boolean(patch.triggers.ramHigh) : current.triggers.ramHigh,
    cpuHigh: patch.triggers?.cpuHigh !== undefined ? Boolean(patch.triggers.cpuHigh) : current.triggers.cpuHigh,
    containerDown: patch.triggers?.containerDown !== undefined ? Boolean(patch.triggers.containerDown) : current.triggers.containerDown,
    containerUpdates: patch.triggers?.containerUpdates !== undefined ? Boolean(patch.triggers.containerUpdates) : current.triggers.containerUpdates,
    diskMissing: patch.triggers?.diskMissing !== undefined ? Boolean(patch.triggers.diskMissing) : current.triggers.diskMissing,
    diskSpike: patch.triggers?.diskSpike !== undefined ? Boolean(patch.triggers.diskSpike) : current.triggers.diskSpike
  };

  const cIn = patch.channels || {};
  const ntfyIn = cIn.ntfy || {};
  const discIn = cIn.discord || {};
  const teleIn = cIn.telegram || {};
  const webhIn = cIn.webhook || {};

  const nextChannels = {
    ntfy: {
      enabled: ntfyIn.enabled !== undefined ? Boolean(ntfyIn.enabled) : current.channels.ntfy.enabled,
      url: typeof ntfyIn.url === 'string' && ntfyIn.url.trim() ? ntfyIn.url.trim().replace(/\/+$/, '') : current.channels.ntfy.url || 'https://ntfy.sh',
      topic: typeof ntfyIn.topic === 'string' ? ntfyIn.topic.trim() : current.channels.ntfy.topic,
      token: ntfyIn.clearToken ? '' : (typeof ntfyIn.token === 'string' && ntfyIn.token.trim() ? ntfyIn.token.trim() : current.channels.ntfy.token)
    },
    discord: {
      enabled: discIn.enabled !== undefined ? Boolean(discIn.enabled) : current.channels.discord.enabled,
      webhookUrl: discIn.clearWebhook ? '' : (typeof discIn.webhookUrl === 'string' && discIn.webhookUrl.trim() ? discIn.webhookUrl.trim() : current.channels.discord.webhookUrl)
    },
    telegram: {
      enabled: teleIn.enabled !== undefined ? Boolean(teleIn.enabled) : current.channels.telegram.enabled,
      chatId: typeof teleIn.chatId === 'string' ? teleIn.chatId.trim() : current.channels.telegram.chatId,
      botToken: teleIn.clearToken ? '' : (typeof teleIn.botToken === 'string' && teleIn.botToken.trim() ? teleIn.botToken.trim() : current.channels.telegram.botToken)
    },
    webhook: {
      enabled: webhIn.enabled !== undefined ? Boolean(webhIn.enabled) : current.channels.webhook.enabled,
      url: typeof webhIn.url === 'string' ? webhIn.url.trim() : current.channels.webhook.url,
      secret: webhIn.clearSecret ? '' : (typeof webhIn.secret === 'string' && webhIn.secret.trim() ? webhIn.secret.trim() : current.channels.webhook.secret)
    }
  };

  const curQh = current.quietHours || DEFAULT_CONFIG.quietHours;
  const nextQuietHours = {
    enabled: patch.quietHours?.enabled !== undefined ? Boolean(patch.quietHours.enabled) : Boolean(curQh.enabled),
    start: /^\d{2}:\d{2}$/.test(String(patch.quietHours?.start || '')) ? patch.quietHours.start : (curQh.start || '23:00'),
    end: /^\d{2}:\d{2}$/.test(String(patch.quietHours?.end || '')) ? patch.quietHours.end : (curQh.end || '07:00'),
    allowCritical: patch.quietHours?.allowCritical !== undefined ? Boolean(patch.quietHours.allowCritical) : (curQh.allowCritical !== false)
  };

  const nextRules = { ...current.rules };
  const validChannels = new Set(['all', 'pwa', 'ntfy', 'discord', 'telegram', 'webhook']);
  for (const id of Object.keys(RULE_DEFINITIONS)) {
    const curR = current.rules?.[id] || buildDefaultRules()[id];
    const inR = patch.rules?.[id];
    const trigVal = patch.triggers?.[id];
    const enabled = inR?.enabled !== undefined ? Boolean(inR.enabled) : (trigVal !== undefined ? Boolean(trigVal) : curR.enabled);
    const thr = inR?.threshold !== undefined && inR.threshold !== null && Number.isFinite(Number(inR.threshold))
      ? Number(inR.threshold)
      : curR.threshold;
    const chList = Array.isArray(inR?.channels)
      ? inR.channels.filter((c) => validChannels.has(c))
      : curR.channels;
    const lvl = ['auto', 'ok', 'warn', 'crit'].includes(inR?.levelOverride) ? inR.levelOverride : curR.levelOverride;
    nextRules[id] = {
      enabled,
      threshold: thr,
      channels: chList.length ? chList : ['all'],
      levelOverride: lvl || 'auto'
    };
    nextTriggers[id] = enabled;
  }

  saveNotificationData({
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
    cooldownMinutes: patch.cooldownMinutes !== undefined ? Math.max(1, Math.min(1440, Number(patch.cooldownMinutes) || 30)) : current.cooldownMinutes,
    quietHours: nextQuietHours,
    triggers: nextTriggers,
    rules: nextRules,
    channels: nextChannels,
    pushSubscriptions: current.pushSubscriptions,
    history: current.history
  });

  return getPublicNotificationState();
}


function addPushSubscription(sub) {
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
    throw new Error('Ungültige Push-Subscription');
  }
  const data = loadNotificationData();
  const list = Array.isArray(data.pushSubscriptions) ? data.pushSubscriptions : [];
  const filtered = list.filter((x) => x.endpoint !== sub.endpoint);
  const subSubject = typeof sub.subject === 'string' && /^(https:\/\/|mailto:)/.test(sub.subject) ? sub.subject.slice(0, 180) : undefined;
  filtered.unshift({
    endpoint: String(sub.endpoint),
    keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) },
    ...(subSubject ? { subject: subSubject } : {}),
    userAgent: String(sub.userAgent || '').slice(0, 120),
    addedAt: new Date().toISOString()
  });
  data.pushSubscriptions = filtered.slice(0, 20);
  data.enabled = true;
  saveNotificationData(data);
  return { ok: true, count: data.pushSubscriptions.length };
}

function removePushSubscription(endpoint) {
  const data = loadNotificationData();
  data.pushSubscriptions = (data.pushSubscriptions || []).filter((x) => x.endpoint !== endpoint);
  saveNotificationData(data);
  return { ok: true, count: data.pushSubscriptions.length };
}

function isValidHttpUrl(raw) {
  try {
    const parsed = new URL(String(raw || ''));
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

async function dispatchSingleChannel(name, fn) {
  try {
    await fn();
    return { channel: name, ok: true };
  } catch (err) {
    return { channel: name, ok: false, error: err.message || 'Fehler' };
  }
}

async function sendToEnabledChannels(config, { title, message, level = 'warn', source = 'system', allowedChannels = ['all'] }) {
  const allowAll = !Array.isArray(allowedChannels) || allowedChannels.length === 0 || allowedChannels.includes('all');
  const wants = (ch) => allowAll || allowedChannels.includes(ch);
  const tasks = [];
  const emoji = level === 'crit' ? '🚨' : level === 'ok' ? '✅' : '⚠️';

  if (wants('ntfy') && config.channels.ntfy.enabled && isValidHttpUrl(config.channels.ntfy.url) && config.channels.ntfy.topic) {
    const endpoint = `${config.channels.ntfy.url.replace(/\/+$/, '')}/${encodeURIComponent(config.channels.ntfy.topic)}`;
    const headers = {
      Title: title,
      Priority: level === 'crit' ? 'urgent' : level === 'warn' ? 'high' : 'default',
      Tags: level === 'crit' ? 'rotating_light' : level === 'ok' ? 'white_check_mark' : 'warning'
    };
    if (config.channels.ntfy.token) {
      headers.Authorization = `Bearer ${config.channels.ntfy.token}`;
    }
    tasks.push(
      dispatchSingleChannel('ntfy', async () => {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: String(message),
          signal: AbortSignal.timeout(8000)
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      })
    );
  }

  if (wants('discord') && config.channels.discord.enabled && isValidHttpUrl(config.channels.discord.webhookUrl)) {
    const color = level === 'crit' ? 0xff453a : level === 'ok' ? 0x30d158 : 0xff9f0a;
    tasks.push(
      dispatchSingleChannel('discord', async () => {
        const res = await fetch(config.channels.discord.webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: 'Homeserver Dashboard',
            embeds: [
              {
                title: `${emoji} ${title}`,
                description: String(message),
                color,
                footer: { text: `Quelle: ${source}` },
                timestamp: new Date().toISOString()
              }
            ]
          }),
          signal: AbortSignal.timeout(8000)
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      })
    );
  }

  if (wants('telegram') && config.channels.telegram.enabled && config.channels.telegram.botToken && config.channels.telegram.chatId) {
    const tgUrl = `https://api.telegram.org/bot${encodeURIComponent(config.channels.telegram.botToken)}/sendMessage`;
    tasks.push(
      dispatchSingleChannel('telegram', async () => {
        const res = await fetch(tgUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: config.channels.telegram.chatId,
            text: `${emoji} ${title}\n\n${message}`
          }),
          signal: AbortSignal.timeout(8000)
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      })
    );
  }

  if (wants('webhook') && config.channels.webhook.enabled && isValidHttpUrl(config.channels.webhook.url)) {
    const headers = { 'Content-Type': 'application/json' };
    if (config.channels.webhook.secret) {
      const secretVal = String(config.channels.webhook.secret).trim();
      headers['X-Webhook-Secret'] = secretVal;
      headers.Authorization = /^Bearer\s+/i.test(secretVal) ? secretVal : `Bearer ${secretVal}`;
    }
    tasks.push(
      dispatchSingleChannel('webhook', async () => {
        const res = await fetch(config.channels.webhook.url, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            event: 'homeserver_notification',
            source,
            level,
            title,
            message,
            timestamp: new Date().toISOString()
          }),
          signal: AbortSignal.timeout(8000)
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      })
    );
  }

  const subs = Array.isArray(config.pushSubscriptions) ? config.pushSubscriptions : [];
  if (wants('pwa') && subs.length > 0) {
    const keys = loadOrCreateVapidKeys();
    tasks.push(
      dispatchSingleChannel(`pwa-push (${subs.length})`, async () => {
        const expired = [];
        let okCount = 0;
        let lastErr = null;
        await Promise.all(
          subs.map(async (sub) => {
            try {
              await sendWebPush(sub, { title, body: message, level, source, tag: `${source}:${level}` }, keys, sub.subject);
              okCount += 1;
            } catch (err) {
              lastErr = err;
              if (err.statusCode === 404 || err.statusCode === 410) {
                expired.push(sub.endpoint);
              }
            }
          })
        );
        if (expired.length > 0) {
          for (const ep of expired) removePushSubscription(ep);
        }
        if (okCount === 0 && lastErr) throw lastErr;
      })
    );
  }

  if (tasks.length === 0) {
    return [];
  }

  const results = await Promise.all(tasks);
  config.history.unshift({
    ts: new Date().toISOString(),
    level,
    source,
    title,
    message: String(message).slice(0, 260),
    results
  });
  saveNotificationData(config);
  return results;
}

function isInQuietHours(qh, nowDate = new Date()) {
  if (!qh?.enabled || !qh.start || !qh.end) return false;
  const toMin = (hhmm) => {
    const [h, m] = String(hhmm).split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
  };
  const cur = nowDate.getHours() * 60 + nowDate.getMinutes();
  const st = toMin(qh.start);
  const en = toMin(qh.end);
  if (st <= en) return cur >= st && cur < en;
  return cur >= st || cur < en; // über Mitternacht (z. B. 23:00 - 07:00)
}

async function notifyWithCooldown(triggerType, key, title, message, level = 'warn', source = 'system') {
  const config = loadNotificationData();
  if (!config.enabled) return { skipped: true, reason: 'disabled' };

  const rule = config.rules?.[triggerType];
  const ruleEnabled = rule ? rule.enabled : config.triggers?.[triggerType] !== false;
  if (triggerType && !ruleEnabled) return { skipped: true, reason: 'trigger_disabled' };

  const effectiveLevel = rule?.levelOverride && rule.levelOverride !== 'auto' ? rule.levelOverride : level;
  if (isInQuietHours(config.quietHours) && !(config.quietHours.allowCritical && effectiveLevel === 'crit')) {
    return { skipped: true, reason: 'quiet_hours' };
  }

  const cooldownMs = Math.max(1, Number(config.cooldownMinutes) || 30) * 60 * 1000;
  const now = Date.now();
  const prev = lastSentByKey.get(key) || 0;
  if (now - prev < cooldownMs) return { skipped: true, reason: 'cooldown' };
  lastSentByKey.set(key, now);

  return await sendToEnabledChannels(config, {
    title,
    message,
    level: effectiveLevel,
    source,
    allowedChannels: rule?.channels || ['all']
  });
}

async function notifyWatchdogEvent(key, title, message, level = 'warn') {
  return await notifyWithCooldown('watchdog', `wd:${key}`, title, message, level, 'watchdog');
}

async function notifyContainerEvent(triggerType, key, title, message, level = 'ok') {
  return await notifyWithCooldown(triggerType, `cnt:${key}`, title, message, level, 'docker');
}

let prevAcOnline = null;
let consecutiveHighCpu = 0;
const prevRunningContainers = new Set();

function evaluateSystemNotifications(snapshot, { force = false } = {}) {
  const now = Date.now();
  if (!force && now - lastEvaluateAt < 15_000) return;
  lastEvaluateAt = now;

  const config = loadNotificationData();
  if (!config.enabled) return;

  // 1. Akku & Stromversorgung
  const bat = snapshot?.system?.battery;
  if (bat) {
    const isDischarging = String(bat.status || '').toLowerCase() === 'discharging';
    const batThr = Number(config.rules?.batteryLow?.threshold ?? 25);
    const batCrit = Math.max(5, Math.min(batThr - 5, 12));
    if (config.rules?.batteryLow?.enabled !== false && isDischarging && Number.isFinite(bat.capacityPercent) && bat.capacityPercent <= batThr) {
      const crit = bat.capacityPercent <= batCrit;
      const eta = bat.timeRemainingMin ? ` · Restzeit ca. ${bat.timeRemainingMin} Min.` : '';
      notifyWithCooldown(
        'batteryLow',
        crit ? 'sys:bat-crit' : 'sys:bat-low',
        crit ? `Akku kritisch (${bat.capacityPercent}%)!` : `Akku niedrig (${bat.capacityPercent}%)`,
        `Server läuft auf Akku (${bat.capacityPercent}%${eta}). Bitte Netzteil prüfen!`,
        crit ? 'crit' : 'warn',
        'power'
      ).catch(() => {});
    }

    if (config.triggers.acPowerLost && typeof bat.acOnline === 'boolean') {
      if (prevAcOnline === true && bat.acOnline === false) {
        notifyWithCooldown(
          'acPowerLost',
          'sys:ac-lost',
          'Stromausfall / Netzteil getrennt',
          `Netzteil getrennt — Server läuft jetzt auf Akku (${bat.capacityPercent}%).`,
          'crit',
          'power'
        ).catch(() => {});
      } else if (prevAcOnline === false && bat.acOnline === true) {
        notifyWithCooldown(
          'acPowerLost',
          'sys:ac-restored',
          'Netzteil wieder verbunden',
          `Stromversorgung wiederhergestellt (Akku: ${bat.capacityPercent}%).`,
          'ok',
          'power'
        ).catch(() => {});
      }
      prevAcOnline = bat.acOnline;
    }
  }

  // 2. CPU-Temperatur & Dauerlast
  const cpuTemp = snapshot?.system?.cpu?.temperatureCelsius ?? snapshot?.system?.cpu?.tempC;
  const cpuTempThr = Number(config.rules?.cpuTemp?.threshold ?? 82);
  if (config.rules?.cpuTemp?.enabled !== false && Number.isFinite(cpuTemp) && cpuTemp >= cpuTempThr) {
    notifyWithCooldown(
      'cpuTemp',
      'sys:cpu-temp',
      'Hohe CPU-Temperatur',
      `Prozessor-Temperatur liegt bei ${cpuTemp.toFixed(1)} °C (Schwellwert ≥ 82 °C).`,
      cpuTemp >= 90 ? 'crit' : 'warn',
      'telemetry'
    ).catch(() => {});
  }

  const cpuPct = snapshot?.system?.cpu?.usagePercent;
  const cpuHighThr = Number(config.rules?.cpuHigh?.threshold ?? 90);
  if (config.rules?.cpuHigh?.enabled !== false && Number.isFinite(cpuPct)) {
    if (cpuPct >= cpuHighThr) {
      consecutiveHighCpu += 1;
      if (consecutiveHighCpu >= 3) {
        notifyWithCooldown(
          'cpuHigh',
          'sys:cpu-high',
          'Anhaltend hohe CPU-Last',
          `CPU-Auslastung liegt dauerhaft bei ${cpuPct.toFixed(1)} % (≥ 90 %).`,
          cpuPct >= 97 ? 'crit' : 'warn',
          'telemetry'
        ).catch(() => {});
      }
    } else {
      consecutiveHighCpu = 0;
    }
  }

  // 3. RAM-Auslastung
  const ramPct = snapshot?.system?.memory?.usedPercent;
  const ramThr = Number(config.rules?.ramHigh?.threshold ?? 88);
  if (config.rules?.ramHigh?.enabled !== false && Number.isFinite(ramPct) && ramPct >= ramThr) {
    const crit = ramPct >= 95;
    notifyWithCooldown(
      'ramHigh',
      crit ? 'sys:ram-crit' : 'sys:ram-high',
      crit ? 'Arbeitsspeicher kritisch voll' : 'Hohe RAM-Auslastung',
      `RAM-Belegung liegt bei ${ramPct.toFixed(1)} % — OOM-Risiko prüfen.`,
      crit ? 'crit' : 'warn',
      'telemetry'
    ).catch(() => {});
  }

  // 4. Festplatten (Verschwundene Platten, Sektor-Delta, SMART, Wear, Temp, Füllstand, plötzlicher Anstieg)
  const disks = snapshot?.storage?.disks || [];
  if (!globalThis.__hsDiskTrack) {
    globalThis.__hsDiskTrack = { seenMounts: new Set(), prevUsedPct: new Map(), prevBadSectors: new Map() };
  }
  const dt = globalThis.__hsDiskTrack;
  const currentMounts = new Set(disks.map((d) => d.mountpoint).filter(Boolean));
  if (config.triggers.diskMissing && dt.seenMounts.size > 0 && currentMounts.size > 0) {
    for (const oldMnt of dt.seenMounts) {
      if (!currentMounts.has(oldMnt)) {
        notifyWithCooldown(
          'diskMissing',
          `disk:missing:${oldMnt}`,
          `Festplatte ausgehängt / fehlt: ${oldMnt}`,
          `Laufwerk ${oldMnt} ist nicht mehr gemountet oder reagiert nicht!`,
          'crit',
          'storage'
        ).catch(() => {});
      }
    }
  }
  for (const m of currentMounts) dt.seenMounts.add(m);
  for (const d of disks) {
    const smartFailed = d.healthy === false || d.smartHealthy === false;
    const lt = d.lifetime || {};
    const badSectors = (lt.reallocatedSectors || 0) + (lt.pendingSectors || 0) + (lt.uncorrectableSectors || 0) + (lt.mediaErrors || 0);
    const prevBad = dt.prevBadSectors.get(d.device);
    if (config.triggers.smart && Number.isFinite(prevBad) && badSectors > prevBad) {
      notifyWithCooldown(
        'smart',
        `disk:sector-delta:${d.device}:${badSectors}`,
        `Neue Sektor-Fehler: ${d.label || d.device}`,
        `Fehlerzähler auf ${d.device} gestiegen (${prevBad} → ${badSectors})! Sofort Backup prüfen.`,
        'crit',
        'storage'
      ).catch(() => {});
    }
    dt.prevBadSectors.set(d.device, badSectors);

    const prevPct = dt.prevUsedPct.get(d.mountpoint);
    const diskSpikeThr = Number(config.rules?.diskSpike?.threshold ?? 5);
    if (config.rules?.diskSpike?.enabled !== false && Number.isFinite(prevPct) && Number.isFinite(d.usedPercent) && d.usedPercent - prevPct >= diskSpikeThr) {
      notifyWithCooldown(
        'diskSpike',
        `disk:spike:${d.mountpoint}`,
        `Starkes Speicherwachstum: ${d.label || d.mountpoint}`,
        `Belegung auf ${d.mountpoint} sprang von ${prevPct.toFixed(1)}% auf ${d.usedPercent.toFixed(1)}%.`,
        'warn',
        'storage'
      ).catch(() => {});
    }
    if (Number.isFinite(d.usedPercent)) dt.prevUsedPct.set(d.mountpoint, d.usedPercent);
    if (config.triggers.smart && (smartFailed || badSectors > 0 || (Number.isFinite(lt.remainingLifePct) && lt.remainingLifePct <= Number(config.rules?.smart?.threshold ?? 15)))) {
      const reason = smartFailed
        ? 'SMART meldet kritischen Zustand'
        : badSectors > 0
          ? `${badSectors} Sektor-/Media-Fehler erkannt`
          : `Restlebensdauer nur noch ${lt.remainingLifePct}%`;
      notifyWithCooldown(
        'smart',
        `disk:smart:${d.device}`,
        `Laufwerk-Warnung: ${d.label || d.device}`,
        `${d.device} (${d.mountpoint}): ${reason}.`,
        'crit',
        'storage'
      ).catch(() => {});
    }

    const dTemp = d.temperatureCelsius ?? d.tempC;
    const diskTempThr = Number(config.rules?.diskTemp?.threshold ?? 55);
    if (config.rules?.diskTemp?.enabled !== false && Number.isFinite(dTemp) && dTemp >= diskTempThr) {
      notifyWithCooldown(
        'diskTemp',
        `disk:temp:${d.device}`,
        `Hohe Laufwerkstemperatur: ${d.label || d.device}`,
        `Temperatur von ${d.device} (${d.mountpoint}) beträgt ${dTemp} °C (≥ 55 °C).`,
        dTemp >= 62 ? 'crit' : 'warn',
        'storage'
      ).catch(() => {});
    }

    const diskFullThr = Number(config.rules?.diskFull?.threshold ?? 90);
    if (config.rules?.diskFull?.enabled !== false && Number.isFinite(d.usedPercent) && d.usedPercent >= diskFullThr) {
      notifyWithCooldown(
        'diskFull',
        `disk:full:${d.mountpoint}`,
        `Speicher fast voll: ${d.label || d.mountpoint}`,
        `Laufwerk ${d.mountpoint} ist zu ${d.usedPercent.toFixed(1)} % belegt.`,
        d.usedPercent >= 96 ? 'crit' : 'warn',
        'storage'
      ).catch(() => {});
    }
  }

  // 5. Docker-Container (Stop/OOM/Unhealthy, Start/Restart/Neu/Entfernt & Updates)
  const containers = snapshot?.docker?.containers || [];
  if (!globalThis.__hsDockerTrack) {
    globalThis.__hsDockerTrack = { initialized: false, byName: new Map() };
  }
  const dk = globalThis.__hsDockerTrack;
  const downEnabled = config.rules?.containerDown?.enabled !== false;
  const lifeEnabled = config.rules?.containerLifecycle?.enabled !== false;
  const currentNames = new Set(containers.map((c) => c.name).filter(Boolean));

  if (containers.length > 0) {
    if (dk.initialized && lifeEnabled) {
      for (const [oldName] of dk.byName.entries()) {
        if (!currentNames.has(oldName)) {
          notifyWithCooldown(
            'containerLifecycle',
            `docker:removed:${oldName}`,
            `Container entfernt: ${oldName}`,
            `Container "${oldName}" ist nicht mehr vorhanden.`,
            'warn',
            'docker'
          ).catch(() => {});
        }
      }
    }

    for (const c of containers) {
      const prev = dk.byName.get(c.name);
      if (c.state === 'running') {
        prevRunningContainers.add(c.name);
        if (downEnabled && c.health === 'unhealthy') {
          notifyWithCooldown(
            'containerDown',
            `docker:unhealthy:${c.name}`,
            `Container unhealthy: ${c.name}`,
            `Healthcheck von "${c.name}" meldet unhealthy (${c.statusText || 'prüfen'}).`,
            'warn',
            'docker'
          ).catch(() => {});
        }
        if (dk.initialized && lifeEnabled) {
          if (!prev) {
            notifyWithCooldown(
              'containerLifecycle',
              `docker:created:${c.name}`,
              `Container gestartet: ${c.name}`,
              `Neuer Container "${c.name}" (${c.image || ''}) läuft jetzt.`,
              'ok',
              'docker'
            ).catch(() => {});
          } else if (prev.state !== 'running') {
            notifyWithCooldown(
              'containerLifecycle',
              `docker:up:${c.name}`,
              `Container wieder aktiv: ${c.name}`,
              `"${c.name}" läuft wieder (${c.statusText || 'running'}).`,
              'ok',
              'docker'
            ).catch(() => {});
          } else if (Number.isFinite(c.restartCount) && Number.isFinite(prev.restartCount) && c.restartCount > prev.restartCount) {
            notifyWithCooldown(
              'containerLifecycle',
              `docker:restart:${c.name}:${c.restartCount}`,
              `Container neu gestartet: ${c.name}`,
              `"${c.name}" wurde neu gestartet (Restarts: ${c.restartCount}).`,
              'warn',
              'docker'
            ).catch(() => {});
          }
        }
      } else if (downEnabled) {
        if (c.oomKilled) {
          notifyWithCooldown(
            'containerDown',
            `docker:oom:${c.name}`,
            `Container OOMKilled: ${c.name}`,
            `"${c.name}" wurde wegen Speichermangel (Out of Memory) beendet!`,
            'crit',
            'docker'
          ).catch(() => {});
        } else if (prevRunningContainers.has(c.name) || (prev && prev.state === 'running')) {
          prevRunningContainers.delete(c.name);
          notifyWithCooldown(
            'containerDown',
            `docker:down:${c.name}`,
            `Container gestoppt: ${c.name}`,
            `"${c.name}" ist nicht mehr aktiv (${c.statusText || c.state}).`,
            'warn',
            'docker'
          ).catch(() => {});
        }
      }
    }

    const nextMap = new Map();
    for (const c of containers) {
      if (c.name) nextMap.set(c.name, { state: c.state, restartCount: c.restartCount ?? 0 });
    }
    dk.byName = nextMap;
    dk.initialized = true;
  }

  if (config.rules?.containerUpdates?.enabled !== false && containers.length > 0) {
    const updatable = containers.filter((c) => c.updateAvailable).map((c) => c.name);
    if (updatable.length > 0) {
      const key = `docker:updates:${updatable.slice(0, 5).join(',')}`;
      const prevSent = lastSentByKey.get(key) || 0;
      if (now - prevSent >= 6 * 60 * 60 * 1000) {
        notifyWithCooldown(
          'containerUpdates',
          key,
          `${updatable.length} Container-Update(s) verfügbar`,
          `Neue Images für: ${updatable.slice(0, 6).join(', ')}${updatable.length > 6 ? '…' : ''}`,
          'ok',
          'docker'
        ).catch(() => {});
      }
    }
  }
}

async function sendTestNotification() {
  const config = loadNotificationData();
  const results = await sendToEnabledChannels(config, {
    title: 'Homeserver Dashboard Test',
    message: `Push-Benachrichtigungen sind korrekt eingerichtet (${new Date().toLocaleString('de-DE')}).`,
    level: 'ok',
    source: 'test'
  });
  if (results.length === 0) {
    const err = new Error('Kein Benachrichtigungskanal aktiviert oder unvollständig konfiguriert.');
    err.statusCode = 400;
    throw err;
  }
  return {
    ok: results.some((r) => r.ok),
    results,
    state: getPublicNotificationState()
  };
}

module.exports = {
  getPublicNotificationState,
  saveNotificationConfig,
  sendTestNotification,
  notifyWithCooldown,
  notifyWatchdogEvent,
  notifyContainerEvent,
  evaluateSystemNotifications,
  addPushSubscription,
  removePushSubscription,
  isInQuietHours
};
