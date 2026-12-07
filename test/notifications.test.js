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
  assert.equal(st.triggers.containerUpdates, false);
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
