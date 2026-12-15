// Insights from 30 days of made-up data: suggestions and answers, sleep, meetings, what came before suggestions,
// tension against heart rate, breathing.
const assert = require('assert/strict');
const h = require('./harness')({ start: '2026-12-10T20:00:00' });
(async () => {
  await h.ready();
  h.t.histCache.clear();
  for (let i = 1; i <= 28; i++) {
    const day = new Date(Date.parse('2026-12-10T12:00') - i * 86400e3).toISOString().slice(0, 10);
    const t0 = Date.parse(day + 'T09:00:00'), k0 = Math.floor(t0 / 60000);
    const short = i % 2 === 0, base = short ? 70 : 64;
    const min = [];
    for (let m = 0; m < 300; m++) min.push([k0 + m, base + (m >= 60 && m < 120 ? 10 : 0), 60]);   // 10:00–11:00 a meeting, higher
    const alerts = [];
    if (i % 3 === 0) alerts.push({ t: t0 + 200 * 60000, type: 'hr', hr: base + (i % 6 === 0 ? 16 : 11), felt: i % 6 === 0 ? 'stress' : 'moved', why: 'x' });
    const act = [];
    for (let m = 180; m < 220; m++) act.push({ k: k0 + m, sites: m >= 190 && m < 200 ? { 'mail.example.com': 60 } : { 'docs.example.com': 60 } });
    const checkins = [{ t: t0 + 30 * 60000, reason: 'journal', answered: t0 + 30 * 60000, tension: (i % 5) + 1, hr: base + (i % 5) * 3 }];
    h.t.histCache.set(day, { day, bases: [{ start: t0, end: t0 + 5 * 60000, hr: base, v: 2, kind: 'stv' }], alerts, min, vars: [], act, checkins,
      fit: { sleep: { asleep: short ? 330 : 470 }, rhr: short ? 60 : 55 },
      cal: [{ start: t0 + 60 * 60000, end: t0 + 120 * 60000, others: 3, response: 'accepted' }],
      recoveries: i === 3 ? [{ start: t0, backAfter: 200, pattern: [3, 0, 4, 3], trigger: 'hr' }] : [],
      sessions: i === 4 ? [{ t: t0, kind: 'adaptive', hrBefore: 80, hrAfter: 70 }] : [] });
  }
  h.t.range = 30;
  const parts = h.t.insights([...h.t.histCache.keys()].sort());
  const text = parts.map(p => `[${p.title}] ${p.lines.join(' ')}`).join('\n');
  console.log(text);
  const get = title => parts.find(p => p.title === title)?.lines.join(' ') || '';
  assert.match(get('Suggestions'), /9 suggestions, 9 answered: 4 stressed, 5 just moved\./);
  assert.match(get('Suggestions'), /\+16 bpm when you were stressed, \+11 when you weren't/);
  assert.match(get('Suggestions'), /limit of \+16 bpm .* skipped 5 of the 5/);
  assert.match(get('Sleep and the day after'), /first baseline 70 bpm[\s\S]*first baseline 64 bpm/);
  assert.match(get('Meetings'), /\+10\)/);
  assert.match(get('Before suggestions'), /mail\.example\.com/);
  assert.match(get('Tension and heart rate'), /move together/);
  assert.match(get('Breathing'), /1 recovery, typically back in range after 3:20 · 1 other session, heart rate typically −10 bpm/);
  assert.match(h.t.insightsMarkdown(), /## Suggestions/);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
