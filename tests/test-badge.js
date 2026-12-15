// The toolbar badge: live bpm while readings arrive, a grey "!" with the time of the last one when they stop.
const assert = require('assert/strict');
const h = require('./harness')();
(async () => {
  await h.ready();
  h.t.device = { name: 'Band', gatt: { disconnect() {} } };
  await h.feed(60e3, 70);
  h.t.render();
  assert.match(h.badge.text, /^\d+$/, 'live bpm');
  const last = h.clock();
  await h.wait(3 * 60e3);
  h.t.render();
  assert.equal(h.badge.text, '!');
  assert.match(h.badge.title, new RegExp('no heart rate since ' + last));
  assert.match(h.el('state').textContent, /no readings since/);
  h.t.connected = false; h.t.render();
  assert.match(h.el('state').textContent, new RegExp('no heart rate since ' + last));
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
