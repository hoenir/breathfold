// Sessions finished in the breathing guide are kept with their day; only from the app's own frame, once each.
const assert = require('assert/strict');
const h = require('./harness')();
(async () => {
  await h.ready();
  h.t.openGuide();
  const frame = h.t.guideFrame;
  assert.ok(frame, 'guide open');
  const entry = { t: new Date(h.now - 6 * 60e3).toISOString(), m: 6, k: 'adaptive', kind: 'adaptive', pattern: 'adaptive', hb: 84, ha: 71, d5: -9.5, trace: [[0, 84], [10, 83.5]], evil: '<script>' };
  h.message({ origin: 'https://evil.example', source: frame.contentWindow, data: { type: 'breathfold-session', entry } });
  await h.flush();
  assert.equal(h.t.today.sessions, undefined, 'other origins are ignored');
  h.message({ origin: 'https://sandervandecruys.be', source: frame.contentWindow, data: { type: 'breathfold-session', entry } });
  await h.flush();
  h.message({ origin: 'https://sandervandecruys.be', source: frame.contentWindow, data: { type: 'breathfold-session', entry } });
  await h.flush();
  const ss = h.t.today.sessions;
  assert.equal(ss.length, 1, 'kept once');
  assert.deepEqual({ kind: ss[0].kind, min: ss[0].min, hrBefore: ss[0].hrBefore, hrAfter: ss[0].hrAfter, trace: ss[0].trace.length }, { kind: 'adaptive', min: 6, hrBefore: 84, hrAfter: 71, trace: 2 });
  assert.ok(!('evil' in ss[0]), 'unknown fields dropped');
  assert.match(h.t.daySessions(h.t.today), /Settle heart rate 6 min, 84 → 71 bpm/);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
