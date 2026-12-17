// Keeping the band connected: a link that goes quiet is dropped and made again, backing off while it stays quiet;
// a failed reconnect is tried again soon.
const assert = require('assert/strict');
const h = require('./harness')();
(async () => {
  await h.ready();
  let drops = 0, connects = 0, reachable = true;
  const ch = { addEventListener() {}, startNotifications: async () => {} };
  const server = { connected: true, getPrimaryService: async () => ({ getCharacteristic: async () => ch }) };
  h.t.device = { name: 'Band', gatt: { disconnect() { drops++; }, connect: async () => { connects++; if (!reachable) throw new Error('out of reach'); return server; } } };
  await h.feed(60e3, 70);
  assert.equal(h.t.bandWatch(), false, 'readings arriving: leave it');
  await h.wait(60e3);
  assert.equal(h.t.bandWatch(), false, 'quiet for 60 s: still fine');
  await h.wait(40e3);
  assert.equal(h.t.bandWatch(), true, 'quiet for 100 s: reconnect');
  assert.equal(drops, 1);
  // reconnected, still quiet: waits 180 s from the reconnect, not 90 s from the last reading
  await h.t.attach();
  await h.wait(100e3);
  assert.equal(h.t.bandWatch(), false, 'just reconnected');
  await h.wait(90e3);
  assert.equal(h.t.bandWatch(), true, 'quiet 190 s after reconnecting');
  // a reading resets the back-off
  await h.t.attach();
  await h.feed(5e3, 70);
  await h.wait(100e3);
  assert.equal(h.t.bandWatch(), true, 'back to 90 s after readings');
  // out of reach: tried again within 10 s at first
  h.t.connected = false; reachable = false;
  const before = connects;
  await h.t.retryNow();
  assert.ok(connects > before, 'tried to connect');
  assert.match(h.t.statusText, /trying again every 10 s/);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
