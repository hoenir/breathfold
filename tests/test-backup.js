// The weekly backup: one file per month in breathfold-data (days and raw readings), settings without the
// Fitbit secret, the journal and insights as Markdown; old months rewritten only when they changed.
const assert = require('assert/strict');
const H = require('./harness');
const h = H({ start: '2026-12-10T09:00:00' });
(async () => {
  await h.ready();
  // three months of days, each with a raw hour
  for (const day of ['2026-10-05', '2026-11-20', '2026-12-09']) {
    const t = Date.parse(day + 'T10:00:00'), k = Math.floor(t / 60000);
    await h.t.saveDay({ day, bases: [], alerts: [], min: [[k, 70, 60]], vars: [],
      checkins: [{ t, reason: 'journal', answered: t, tension: 2, energy: 3, mood: 4, hr: 70, note: 'note for ' + day }] });
    h.mem['r:' + Math.floor(t / 3600e3)] = { t0: Math.floor(t / 3600e3) * 3600e3, s: [[0, 70]] };
  }
  h.mem.fitbitAuth = { clientSecret: 'secret' };
  h.mem.settings = { hrDelta: 10 };
  const dir = H.fakeDir();
  dir.files.set('breathfold-backup-2026-12-01.json', '{}');          // the earlier full backups
  dir.files.set('Personal notes.md', 'mine');
  h.idb.set('backupDir', dir);
  await h.t.runBackup(false);
  const data = dir.dirs.get('breathfold-data');
  assert.ok(data, 'data folder');
  assert.deepEqual([...data.files.keys()].sort(), ['breathfold-2026-10.json', 'breathfold-2026-11.json', 'breathfold-2026-12.json', 'breathfold-settings.json']);
  const oct = JSON.parse(data.files.get('breathfold-2026-10.json'));
  assert.deepEqual(Object.keys(oct.days), ['2026-10-05']);
  assert.equal(Object.keys(oct.raw).length, 1, 'that month\'s raw readings');
  const set = JSON.parse(data.files.get('breathfold-settings.json'));
  assert.ok(!('fitbitAuth' in set) && set.settings && !Object.keys(set).some(k => /^[dr]:/.test(k)), 'settings only, no secret');
  assert.match(dir.files.get('breathfold-journal.md'), /## 2026-12-09[\s\S]*note for 2026-12-09[\s\S]*## 2026-10-05/);
  assert.match(dir.files.get('breathfold-insights.md'), /^# Breathfold insights/);
  assert.ok(!dir.files.has('breathfold-backup-2026-12-01.json'), 'old full backups removed');
  assert.equal(dir.files.get('Personal notes.md'), 'mine', 'other files left alone');

  // a week later: October is left alone unless it changed
  data.files.set('breathfold-2026-10.json', 'untouched');
  h.now += 7 * 86400e3;
  await h.t.runBackup(false);
  assert.equal(data.files.get('breathfold-2026-10.json'), 'untouched', 'an old month that did not change is not rewritten');
  assert.notEqual(data.files.get('breathfold-2026-11.json'), 'untouched');
  const rec = h.t.histCache.get('2026-10-05');
  rec.fit = { steps: 1234 };
  await h.t.saveDay(rec); await h.flush();
  await h.t.runBackup(false);
  assert.match(data.files.get('breathfold-2026-10.json'), /"steps":1234/, 'a changed old month is rewritten');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
