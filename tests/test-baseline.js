// Baselines taken as you sit down skip 2 minutes of settling; the 2-hour refresh and a manual one don't.
const assert = require('assert/strict');
const h = require('./harness')();
(async () => {
  await h.ready();
  const b0 = h.t.baseline;
  assert.equal(b0.reason, 'chrome start');
  assert.equal(b0.start - b0.asked, 2 * 60e3, 'a Chrome-start baseline begins measuring after 2 minutes');
  await h.feed(8 * 60e3, 64);
  assert.ok(h.t.baseline.done, 'baseline done after 7 minutes');
  assert.ok(Math.abs(h.t.baseline.hr - 64) < 1);

  // a break: up and away for 10 minutes, back with a heart rate that falls from 98 to 64 over about 3 minutes
  h.input = 'idle';
  await h.feed(2 * 60e3, 95); await h.idle('idle');
  await h.feed(8 * 60e3, 98);
  h.input = 'active'; await h.idle('active');
  const back = h.now;
  assert.equal(h.t.baseline.reason, 'back');
  await h.feed(10 * 60e3, t => { const s = (t - back) / 1000; return s < 200 ? 98 - s * 0.17 : 64; });
  assert.ok(h.t.baseline.done);
  assert.equal(h.t.baseline.start, back + 2 * 60e3, 'measured from 2 minutes after coming back');
  assert.ok(h.t.baseline.hr < 68, `baseline after a break stays near resting (${h.t.baseline.hr.toFixed(1)})`);

  // manual: no settling
  await h.t.startBaseline('manual');
  assert.equal(h.t.baseline.start, h.t.baseline.asked);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
