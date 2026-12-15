// Suggestions: held while just back from a break, sent once you're settled and still high; and your answer
// (stressed, just moved, other) is kept on the suggestion.
const assert = require('assert/strict');
const h = require('./harness')();
(async () => {
  await h.ready();
  await h.feed(8 * 60e3, 64);
  assert.ok(h.t.baseline.done);
  // a short walk (4 minutes: not long enough for a new baseline), back with a raised heart rate
  h.input = 'idle';
  await h.feed(2 * 60e3, 95); await h.idle('idle');
  await h.feed(2 * 60e3, 98);
  h.input = 'active'; await h.idle('active');
  const back = h.now;
  await h.feed(3 * 60e3, t => Math.max(66, 98 - (t - back) / 6000));
  const sugg = () => h.notes.filter(n => n.id.startsWith('suggest-'));
  assert.equal(sugg().length, 0, 'no suggestion while settling after a break');
  assert.ok(h.t.today.held?.length >= 1, 'the held one is noted');
  // seated, typing, heart rate up
  await h.feed(6 * 60e3, 82);
  assert.equal(sugg().length, 1, 'one suggestion once settled and still high');
  const a = h.t.today.alerts[0];
  assert.equal(a.type, 'hr');
  assert.match(h.t.alertRow(a), /data-felt="stress"/);

  // answering it
  const button = felt => ({ target: { closest: () => ({ dataset: { alert: String(a.t), felt } }) } });
  await h.click(button('moved')); await h.flush();
  assert.equal(h.t.today.alerts[0].felt, 'moved');
  assert.equal(h.mem['d:' + h.t.today.day].alerts[0].felt, 'moved', 'saved');
  await h.click(button('moved')); await h.flush();
  assert.equal(h.t.today.alerts[0].felt, undefined, 'a second click takes it back');
  await h.click(button('stress')); await h.flush();
  assert.equal(h.t.today.alerts[0].felt, 'stress');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
