const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-notif-'));
process.env.DATA_DIR = DATA_DIR;

const notif = require('../src/collectors/notifications');

test('Default-Trigger enthalten alle neuen Szenarien', () => {
  const st = notif.getPublicNotificationState();
  assert.equal(st.triggers.batteryLow, true);
  assert.equal(st.triggers.acPowerLost, true);
  assert.equal(st.triggers.ramHigh, true);
  assert.equal(st.triggers.cpuHigh, true);
  assert.equal(st.triggers.containerDown, true);
  assert.equal(st.triggers.containerUpdates, true);
  assert.equal(st.triggers.containerLifecycle, true);
});

test('saveNotificationConfig speichert alle Trigger-Flags sauber', () => {
  const saved = notif.saveNotificationConfig({
    enabled: true,
    triggers: { batteryLow: false, containerUpdates: true, ramHigh: false }
  });
  assert.equal(saved.enabled, true);
  assert.equal(saved.triggers.batteryLow, false);
  assert.equal(saved.triggers.containerUpdates, true);
  assert.equal(saved.triggers.ramHigh, false);
  assert.equal(saved.triggers.acPowerLost, true);
});

test('evaluateSystemNotifications läuft fehlerfrei mit Akku-, RAM-, Disk- und Docker-Snapshots', () => {
  notif.saveNotificationConfig({ enabled: true });
  assert.doesNotThrow(() =>
    notif.evaluateSystemNotifications(
      {
        system: {
          cpu: { usagePercent: 95, temperatureCelsius: 85 },
          memory: { usedPercent: 96 },
          battery: { capacityPercent: 10, status: 'Discharging', acOnline: false, timeRemainingMin: 8 }
        },
        storage: {
          disks: [{ device: '/dev/nvme0n1', mountpoint: '/', healthy: false, temperatureCelsius: 63, usedPercent: 97 }]
        },
        docker: {
          containers: [{ name: 'web', state: 'exited', oomKilled: true, health: 'none' }]
        }
      },
      { force: true }
    )
  );
});

test('isInQuietHours erkennt Zeitfenster inkl. Mitternachtswechsel korrekt', () => {
  const qh = { enabled: true, start: '23:00', end: '07:00' };
  assert.equal(notif.isInQuietHours(qh, new Date('2026-01-01T23:30:00')), true);
  assert.equal(notif.isInQuietHours(qh, new Date('2026-01-01T03:15:00')), true);
  assert.equal(notif.isInQuietHours(qh, new Date('2026-01-01T14:00:00')), false);
  assert.equal(notif.isInQuietHours({ enabled: false, start: '23:00', end: '07:00' }, new Date('2026-01-01T03:00:00')), false);
});

test('saveNotificationConfig speichert individuelle Regel-Schwellwerte, Kanäle und Ruhezeit', () => {
  const saved = notif.saveNotificationConfig({
    quietHours: { enabled: true, start: '22:30', end: '06:30', allowCritical: true },
    rules: {
      batteryLow: { enabled: true, threshold: 30, channels: ['pwa', 'telegram'], levelOverride: 'crit' },
      containerUpdates: { enabled: true, channels: ['discord'], levelOverride: 'ok' }
    }
  });
  assert.equal(saved.quietHours.enabled, true);
  assert.equal(saved.quietHours.start, '22:30');
  assert.equal(saved.rules.batteryLow.threshold, 30);
  assert.deepEqual(saved.rules.batteryLow.channels, ['pwa', 'telegram']);
  assert.equal(saved.rules.batteryLow.levelOverride, 'crit');
  assert.deepEqual(saved.rules.containerUpdates.channels, ['discord']);
});

test('Container-Lifecycle- und Update-Events stehen standardmäßig als Push-Regel bereit', () => {
  const st = notif.getPublicNotificationState();
  assert.equal(st.rules.containerDown.enabled, true);
  assert.equal(st.rules.containerLifecycle.enabled, true);
  assert.equal(st.rules.containerUpdates.enabled, true);
  assert.deepEqual(st.rules.containerDown.channels, ['all']);
  assert.deepEqual(st.rules.containerUpdates.channels, ['all']);
});
