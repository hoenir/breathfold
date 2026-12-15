// Writing apnea: variability minute by minute (live and filled in from raw readings), and typing in email,
// documents or Claude against the rest of the desk time.
const assert = require('assert/strict');
const h = require('./harness')({ start: '2026-12-10T09:00:00' });
(async () => {
  await h.ready();
  // live: a breathing swing of ±3 bpm every 5 s gives a steady per-minute value
  await h.feed(6 * 60e3, t => 70 + 3 * Math.sin(t / 5000 * 2 * Math.PI), { plain: true });
  const vm = h.t.today.vm || [];
  assert.ok(vm.length >= 4, `per-minute values kept live (${vm.length})`);
  assert.ok(vm.every(([, v]) => v > 1.5 && v < 2.5), 'about the size of the swing');

  // filled in once from raw readings for an earlier day: a shallow-breathing hour reads lower
  const day = '2026-12-08', t0 = Date.parse(day + 'T10:00:00'), hr = Math.floor(t0 / 3600e3);
  const s = [];
  for (let i = 0; i < 3600; i++) { const amp = i < 1800 ? 3 : 1; s.push([i * 1000, Math.round(70 + amp * Math.sin(i / 5 * 2 * Math.PI))]); }
  h.mem['r:' + hr] = { t0: hr * 3600e3, s };
  await h.t.saveDay({ day, bases: [], alerts: [], min: [], vars: [] });
  delete h.mem.vmV;                                   // the start-up run found nothing yet
  await h.t.vmBackfill();
  const back = h.t.histCache.get(day).vm;
  assert.ok(back.length >= 55, `filled in (${back.length} minutes)`);
  const first = back.filter(([k]) => k * 60000 < t0 + 29 * 60e3).map(x => x[1]), second = back.filter(([k]) => k * 60000 >= t0 + 31 * 60e3).map(x => x[1]);
  assert.ok(Math.max(...second) < Math.min(...first), 'the shallow half reads lower');
  assert.equal(h.mem.vmV, 1, 'only once');

  // typing in Gmail and Docs (Chrome counts it), the Claude app (only that it was in front), and desk minutes
  const k0 = Math.floor(t0 / 60000), vmR = [], act = [], aw = [];
  for (let m = 0; m < 120; m++) {
    const k = k0 + m;
    if (m < 40) { act.push({ k, active: 60, other: 0, typed: 0, sites: { 'news.example.com': 60 } }); vmR.push([k, 1.4]); }
    else if (m < 60) { act.push({ k, active: 60, other: 0, typed: 120, sites: { 'mail.google.com': 60 } }); vmR.push([k, 1.0]); }
    else if (m < 80) { act.push({ k, active: 60, other: 0, typed: 90, sites: { 'docs.google.com': 60 } }); vmR.push([k, 1.2]); }
    else if (m < 100) { act.push({ k, active: 60, other: 60, typed: 0, sites: {} }); aw.push([k, { Claude: 60 }]); vmR.push([k, 1.3]); }
    else { act.push({ k, active: 60, other: 0, typed: 40, call: 30, sites: { 'meet.google.com': 60 } }); vmR.push([k, 0.5]); }   // a call: left out
  }
  const rec = { day, bases: [], alerts: [], min: [], vars: [], vm: vmR, act, aw };
  const w = h.t.writingStats([rec]);
  assert.equal(w.ref, 1.4);
  const g = Object.fromEntries(w.groups.map(x => [x.ctx + '/' + x.kind, Math.round(x.pct)]));
  assert.deepEqual(g, { 'email/typing': -29, 'docs/typing': -14, 'claude/program': -7 });
  assert.equal(w.all.n, 40, 'calls left out of typing');
  assert.match(h.t.dayWriting(rec), /email −29% \(20m\) · documents −14% \(20m\) · in the Claude app −7% \(20m, typing or reading\)/);
  h.t.histCache.set(day, rec);
  const ins = h.t.insights([day]).find(p => p.title === 'Writing and breathing');
  assert.ok(ins && /−21%/.test(ins.lines[0]), ins?.lines[0]);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
