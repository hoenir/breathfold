// Loads extension/monitor.js in Node with Chrome, the page and the clock faked, so its logic can be driven
// minute by minute. Each test file runs in its own process (see run.js), since the monitor keeps global state.
//
//   const h = require('./harness')({ start: '2026-12-01T09:00:00' });
//   await h.ready();                          // the monitor's start-up has run
//   await h.feed(8 * 60e3, 64);               // 8 minutes of band readings at 64 bpm (or a function of time)
//   h.t.<name>                                // the monitor's own functions and state (see EXPORTS)
const fs = require('fs');
const path = require('path');

const EXPORTS = `global.__t = {
  get baseline() { return baseline; }, get today() { return today; }, get recovery() { return recovery; },
  get guideOpen() { return guideOpen; }, get guideFrame() { return guideFrame; }, set connected(v) { connected = v; }, set device(v) { device = v; },
  get lastData() { return lastData; }, settings, histCache, startBaseline, onData, actTick, recTick, startRecovery,
  finishRecovery, openGuide, closeGuide, keepSession, insights, insightsMarkdown, journalMarkdown, runBackup,
  monthData, prevMonth, saveDay, loadDay, ensureToday, dayKey, render, renderHistory, renderInsights, flushRaw,
  alertRow, daySessions, onIdleState, evaluate, set range(v) { range = v; },
  minuteWobble, writingStats, writeMinutes, vmBackfill, dayWriting,
  bandWatch, retryNow, attach, get statusText() { return $('status').textContent; },
};`;

module.exports = function harness({ start = '2026-12-01T09:00:00', input = 'active' } = {}) {
  let NOW = Date.parse(start);
  const RealDate = Date;
  global.Date = class extends RealDate {
    constructor(...a) { super(...(a.length ? a : [NOW])); }
    static now() { return NOW; }
  };
  const mem = {}, sess = {}, notes = [], badge = { text: '', title: '' }, els = new Map();
  let idleCb = null;
  const h = { mem, notes, badge, input, get now() { return NOW; }, set now(v) { NOW = v; }, RealDate };

  // the page: every element is a forgiving stand-in that remembers what was written to it
  const el = id => {
    if (els.has(id)) return els.get(id);
    const base = { id, classList: { toggle() {}, add() {}, remove() {} }, dataset: {}, style: {}, hidden: false, disabled: false,
      textContent: '', innerHTML: '', value: '', checked: false, addEventListener() {}, prepend() {}, remove() {}, focus() {},
      append() {}, scrollIntoView() {}, querySelector: () => null, getBoundingClientRect: () => ({ top: 0 }),
      contentWindow: { postMessage() {} } };
    const p = new Proxy(base, { get: (t, k) => k in t ? t[k] : '', set: (t, k, v) => { t[k] = v; return true; } });
    els.set(id, p);
    return p;
  };
  h.el = el;
  global.document = { documentElement: { scrollHeight: 2000 }, getElementById: el, querySelectorAll: () => [], querySelector: () => null,
    createElement: () => el(Symbol()), body: el('body'), addEventListener: (type, f) => { if (type === 'click') h.click = f; } };
  global.addEventListener = (type, f) => { if (type === 'message') h.message = f; };
  global.innerHeight = 800; global.scrollY = 0;
  global.navigator = {};
  global.location = { origin: 'chrome-extension://test' };
  global.setInterval = () => 0;                  // the tests drive the timers themselves
  global.fetch = async () => { throw new Error('offline'); };
  global.W = { focused: true, tabs: [{ active: true, url: 'https://docs.google.com/x', audible: false }] };

  // a tiny in-memory IndexedDB, enough for the backup folder handle
  const idbStore = new Map();
  global.indexedDB = {
    open() {
      const req = {};
      setTimeout(() => {
        req.result = {
          createObjectStore() {},
          transaction() {
            const tx = {};
            tx.objectStore = () => ({
              get: k => { const r = { result: idbStore.get(k) }; setTimeout(() => tx.oncomplete?.()); return r; },
              put: (v, k) => { idbStore.set(k, v); const r = {}; setTimeout(() => tx.oncomplete?.()); return r; },
            });
            return tx;
          },
        };
        req.onsuccess?.();
      });
      return req;
    },
  };
  h.idb = idbStore;

  const clone = v => JSON.parse(JSON.stringify(v));
  global.chrome = {
    storage: {
      local: {
        get: async k => { if (k == null) return clone(mem); const o = {}; for (const x of [].concat(k)) if (x in mem) o[x] = clone(mem[x]); return o; },
        set: async o => { Object.assign(mem, clone(o)); },
        getKeys: async () => Object.keys(mem),
        remove: async k => { for (const x of [].concat(k)) delete mem[x]; },
      },
      session: { get: async () => ({ ...sess }), set: async o => Object.assign(sess, o), remove: async k => delete sess[k] },
      onChanged: { addListener() {} },
    },
    notifications: { create: (id, o) => notes.push({ at: NOW, id, ...o }), clear() {} },
    idle: { setDetectionInterval() {}, onStateChanged: { addListener: f => { idleCb = f; } }, queryState: async () => h.input },
    identity: { getRedirectURL: () => 'https://test.chromiumapp.org/' },
    runtime: { id: 'test', onMessage: { addListener() {} }, sendMessage: async () => {} },
    tabs: { getCurrent() {}, update() {}, query: async () => W.tabs.map(t => ({ ...t, windowId: 1 })),
      onActivated: { addListener() {} }, onUpdated: { addListener() {} } },
    windows: { WINDOW_ID_NONE: -1, getLastFocused: async () => ({ id: 1, focused: W.focused }), onFocusChanged: { addListener() {} } },
    action: { setBadgeText: o => { badge.text = o.text; }, setBadgeBackgroundColor: o => { badge.color = o.color; }, setTitle: o => { badge.title = o.title; } },
  };

  const src = fs.readFileSync(path.join(__dirname, '..', 'extension', 'monitor.js'), 'utf8') + '\n' + EXPORTS;
  (0, eval)(src);                                 // global eval: the monitor's top-level names become globals
  h.t = global.__t;

  h.ready = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 5)); h.t.connected = true; };
  h.idle = state => idleCb(state);
  // a band reading every second for `ms`, at `bpm` (a number, or a function called each second)
  h.feed = async (ms, bpm, { rr, plain } = {}) => {   // plain: no added wobble
    const end = NOW + ms;
    while (NOW < end) {
      NOW += 1000;
      const b = typeof bpm === 'function' ? bpm(NOW) : bpm;
      const bytes = rr ? [0x10, Math.round(b), ...rr(NOW).flatMap(x => { const v = Math.round(x * 1024 / 1000); return [v & 255, v >> 8]; })] : [0, Math.round(b + (plain ? 0 : Math.sin(NOW / 4000) * 3))];
      h.t.onData({ target: { value: new DataView(new Uint8Array(bytes).buffer) } });
      if (NOW % 5000 === 0) h.t.recTick();
      await h.t.actTick();
      await new Promise(r => setImmediate(r));
    }
  };
  // time passes without band data
  h.wait = async ms => { NOW += ms; for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };
  h.clock = t => new RealDate(t ?? NOW).toTimeString().slice(0, 5);
  h.flush = async () => { for (let i = 0; i < 30; i++) await new Promise(r => setTimeout(r, 2)); };
  return h;
};

// an in-memory stand-in for a folder picked with showDirectoryPicker
module.exports.fakeDir = function fakeDir(name = 'journaling') {
  const files = new Map(), dirs = new Map();
  const dir = {
    kind: 'directory', name, files, dirs,
    queryPermission: async () => 'granted', requestPermission: async () => 'granted',
    getFileHandle: async (n, { create } = {}) => {
      if (!files.has(n) && !create) throw new Error('NotFound ' + n);
      return { kind: 'file', createWritable: async () => { let buf = ''; return {
        write: async d => { buf += typeof d === 'string' ? d : await d.text(); }, close: async () => { files.set(n, buf); } }; } };
    },
    getDirectoryHandle: async (n, { create } = {}) => {
      if (!dirs.has(n)) { if (!create) throw new Error('NotFound ' + n); dirs.set(n, fakeDir(n)); }
      return dirs.get(n);
    },
    removeEntry: async n => { files.delete(n); dirs.delete(n); },
    entries: async function* () { for (const n of files.keys()) yield [n, { kind: 'file' }]; for (const [n, d] of dirs) yield [n, d]; },
  };
  return dir;
};
