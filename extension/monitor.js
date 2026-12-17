// Breathfold Monitor: holds the heart-rate band, learns a 5-minute baseline when Chrome starts, at the first use
// of every new day, when you come back after 5+ minutes away and when the last one is 2 hours old, then suggests a Breathfold session when heart rate rises or
// variability drops past the chosen limits. Every day is kept per minute for the history below.
const $ = id => document.getElementById(id);
const BASE_MS = 5 * 60 * 1000;       // baseline length
const BASE_SETTLE = 2 * 60 * 1000;   // a baseline taken as you sit down skips this long first: heart rate is still settling
const SETTLE_REASONS = ['back', 'new day', 'chrome start', 'first'];
const HR_WIN = 2 * 60 * 1000;        // "now" heart rate: mean of the last 2 minutes
const VAR_WIN = 3 * 60 * 1000;       // "now" variability: the last 3 minutes
const KEEP = 20 * 60 * 1000;
const COOLDOWN = 30 * 60 * 1000;     // at most one suggestion per half hour
const SETTLE_MS = 4 * 60 * 1000;     // back from a break: walking raises heart rate, so no suggestions for this long
const INPUT_S = 60;                  // and none unless you've touched the keyboard or mouse within this many seconds
const PAUSE = 2 * 60 * 60 * 1000;
const AWAY_MS = 5 * 60 * 1000;       // back after this long away: a new baseline
const REFRESH_MS = 2 * 60 * 60 * 1000;   // a baseline this old is renewed
const IDLE_S = 120;                  // Chrome calls you idle after this long without input
const DAY_START_H = 4;               // a day runs from 4 am, so a late evening still belongs to that day
const REC_HOLD = 2 * 60 * 1000;       // recovery: back in range for this long
const REC_HR_WIN = 30 * 1000;        // recovery heart rate: the last 30 s
const REC_VAR_WIN = 90 * 1000;       // recovery variability: the last 90 s
const CHECKIN_WAIT = 30 * 60 * 1000;  // an unanswered check-in is put away (and noted as skipped) after this

const store = {
  get: keys => chrome.storage.local.get(keys),
  set: obj => chrome.storage.local.set(obj),
};

let settings = { hrDelta: 10, varPct: 60, recoverPattern: [3, 0, 4, 3], checkin: true, checkinAway: 45 };   // pattern: in, hold, out, rest (s)
let baseline = null;                 // { start, hr, v, kind: 'rmssd' | 'stv', done }
let samples = [];                    // { t, bpm, rr: [] }
let device = null, connected = false, attaching = false, stopped = false, lastEval = 0, lastAlert = 0, snoozeUntil = 0, pausedUntil = 0;
let today = null;                    // this day's record: { day, bases: [], alerts: [], min: [[minute, bpm, n]], vars: [[minute, v]] }
let curMin = null;                   // the minute being collected: { k, sum, n }
let userActive = true;
let awaySince = null;                // when you left the computer (idle or locked), while away
let backAt = 0;                      // when you last came back to it
let lastHeld = 0;
let lastData = 0;                    // when the band last sent a reading
let knownDevice = false;             // a band was chosen before (so silence means it is out of reach)

const mean = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : null;
const sd = a => { const m = mean(a); return a.length > 1 ? Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)) : null; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const timeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(what)), ms))]);
const clock = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const dayKey = t => { const d = new Date(t - DAY_START_H * 3600e3); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

// ---- variability
// With beat-to-beat intervals (chest strap): RMSSD, the standard short-term HRV.
// With bpm only (Fitbit Air): the spread of heart rate around its own 30-second running mean. That keeps the
// breath-to-breath ups and downs and drops slow drifts; a rough stand-in for HRV, only comparable with itself.
function rmssd(rrAll, minN = 60) {
  const rr = rrAll.filter(x => x >= 300 && x <= 2000);
  if (rr.length < minN) return null;
  let sum = 0, n = 0;
  for (let i = 1; i < rr.length; i++) if (Math.abs(rr[i] - rr[i - 1]) / rr[i - 1] <= 0.2) { sum += (rr[i] - rr[i - 1]) ** 2; n++; }
  return n >= minN * 2 / 3 ? Math.sqrt(sum / n) : null;
}
function stv(pts, minN = 100) {
  if (pts.length < minN) return null;
  const res = [];
  let lo = 0, hi = 0, sum = 0;
  for (const p of pts) {                     // sliding ±15 s window
    while (hi < pts.length && pts[hi].t <= p.t + 15000) sum += pts[hi++].bpm;
    while (pts[lo].t < p.t - 15000) sum -= pts[lo++].bpm;
    res.push(p.bpm - sum / (hi - lo));
  }
  return sd(res);
}
function variability(pts, kind, short) {
  return kind === 'rmssd' ? rmssd(pts.flatMap(p => p.rr), short ? 40 : 60) : stv(pts, short ? 60 : 100);
}
const since = ms => { const t = Date.now() - ms; return samples.filter(p => p.t >= t); };
// enough readings to trust a window (about one per second, allowing for dropouts)
const covered = (pts, ms) => pts.length >= ms / 1000 * 0.75;

// ---- heart rate over the standard Bluetooth Heart Rate Profile
function parse(dv) {
  const flags = dv.getUint8(0);
  let i = 1;
  const bpm = flags & 0x01 ? dv.getUint16(i, true) : dv.getUint8(i);
  i += flags & 0x01 ? 2 : 1;
  if (flags & 0x08) i += 2;
  const rr = [];
  if (flags & 0x10) for (; i + 1 < dv.byteLength; i += 2) rr.push(dv.getUint16(i, true) * 1000 / 1024);
  return { bpm, rr };
}

function onData(e) {
  guideSend(e.target.value);
  const { bpm, rr } = parse(e.target.value);
  if (!(bpm > 0)) return;
  const t = Date.now();
  lastData = t; staleN = 0;
  samples.push({ t, bpm, rr });
  rawBuf.push([t, bpm, ...rr.map(Math.round)]);
  while (samples.length && samples[0].t < t - KEEP) samples.shift();
  const k = Math.floor(t / 60000);
  if (curMin && curMin.k !== k) flushMinute();
  if (!curMin) curMin = { k, sum: 0, n: 0 };
  curMin.sum += bpm; curMin.n++;
  $('bpm').textContent = bpm;
  if (t - lastEval >= 15000) { lastEval = t; evaluate(); }
}

async function attachOnce() {
  const server = await timeout(device.gatt.connect(), 12000, 'no answer from the band');
  await sleep(300);
  if (!server.connected) throw new Error('link dropped');
  const svc = await timeout(server.getPrimaryService('heart_rate'), 8000, 'no heart rate service');
  const ch = await svc.getCharacteristic('heart_rate_measurement');
  ch.addEventListener('characteristicvaluechanged', onData);
  await ch.startNotifications();
}
async function attach() {
  if (attaching) return;
  attaching = true;
  try {
    for (let n = 1; ; n++) {
      try { await attachOnce(); break; }
      catch (err) { try { device.gatt.disconnect(); } catch (e) {} if (n >= 3) throw err; await sleep(600 * n); }
    }
  } finally { attaching = false; }
  connected = true; connectedAt = Date.now(); lostAt = 0;
  guideBand();
  chrome.notifications.clear('reconnect');
  render();
}

async function connect() {
  if (connected) { stopped = true; pausedUntil = 0; device.gatt.disconnect(); return; }
  stopped = false;
  try {
    status('Pick your band in the browser list…');
    device = await navigator.bluetooth.requestDevice({ filters: [{ services: ['heart_rate'] }] });
    device.addEventListener('gattserverdisconnected', onDisconnect);
    await store.set({ deviceId: device.id });
    status('Connecting…');
    await attach();
  } catch (err) {
    status(err.name === 'NotFoundError' ? 'No band chosen' : `Could not connect (${err.message}). Is the band busy with your phone or tablet?`);
  }
}

// the band dropped out (or was released): keep trying quietly, unless paused. Every 10 s for the first
// 3 minutes, then every 30 s; at once when the band is heard advertising (where Chrome allows that) or you come
// back to the computer
let retryTimer = null, lostAt = 0;
async function retryNow() {
  clearTimeout(retryTimer);
  if (connected || attaching || !device || stopped) return;
  if (Date.now() < pausedUntil) { retryTimer = setTimeout(retryNow, pausedUntil - Date.now() + 1000); return; }
  if (!lostAt) lostAt = Date.now();
  status('Signal lost, reconnecting…');
  try { await attach(); }
  catch (e) {
    const wait = Date.now() - lostAt < 3 * 60000 ? 10000 : 30000;
    status(`Band not reachable${lastData ? ` since ${clock(lastData)}` : ''}; trying again every ${wait / 1000} s`);
    retryTimer = setTimeout(retryNow, wait);
  }
}
function onDisconnect() {
  connected = false;
  guideBand();
  render();
  clearTimeout(retryTimer);
  if (stopped) { status('Disconnected'); return; }
  lostAt = lostAt || Date.now();
  listenForBand();
  retryTimer = setTimeout(retryNow, 3000);
}
// hear the band advertise again (Chrome's watchAdvertisements, where available) and reconnect right then
let listening = false;
async function listenForBand() {
  if (listening || !device?.watchAdvertisements) return;
  try {
    if (!device._heard) { device.addEventListener('advertisementreceived', () => { if (!connected && !attaching) retryNow(); }); device._heard = true; }
    await device.watchAdvertisements(); listening = true;
  } catch (e) {}
}
// connected, but nothing comes in: the link has gone stale, so drop it and connect again. After 90 s of
// silence, then waiting twice as long each time it stays silent (a band lying on the desk), up to 12 minutes
let connectedAt = 0, staleN = 0;
function bandWatch() {
  const now = Date.now(), quiet = now - Math.max(lastData, connectedAt);
  if (!connected || attaching || stopped || now < pausedUntil || quiet <= 90000 * 2 ** Math.min(staleN, 3)) return false;
  staleN++;
  status(`No readings for ${Math.round(quiet / 1000)} s, reconnecting…`);
  try { device.gatt.disconnect(); } catch (e) {}
  return true;
}
setInterval(bandWatch, 15000);

// after a Chrome restart, reconnect to the band chosen before without the picker, where Chrome allows it
async function autoReconnect() {
  const { deviceId } = await store.get('deviceId');
  if (!deviceId) return;
  knownDevice = true;
  if (navigator.bluetooth.getDevices) {
    try {
      const known = await navigator.bluetooth.getDevices();
      const d = known.find(x => x.id === deviceId);
      if (d) {
        device = d; device.addEventListener('gattserverdisconnected', onDisconnect);
        status('Reconnecting to your band…');
        try { await attach(); } catch (e) { onDisconnect(); }   // asleep or out of reach: keep trying
        return;
      }
    } catch (e) {}
  }
  remindReconnect();
}
// Chrome needs a click to reach the band again; asked at start and again when you come back to the computer
let remindedAt = 0;
function remindReconnect() {
  remindedAt = Date.now();
  chrome.notifications.create('reconnect', {
    type: 'basic', iconUrl: 'icon-128.png', title: 'Breathfold Monitor',
    message: 'Click to reconnect your heart-rate band.', buttons: [{ title: 'Reconnect' }],
  });
  status('Press Connect band to start monitoring');
}

// ---- the day's record
async function loadDay(day) {
  const key = 'd:' + day, got = await store.get(key);
  return got[key] || { day, bases: [], alerts: [], min: [], vars: [] };
}
async function saveDay(rec = today) {
  if (!rec) return;
  const { days = [] } = await store.get('days');
  const set = { ['d:' + rec.day]: rec };
  if (!days.includes(rec.day)) {
    days.push(rec.day); days.sort();         // kept for good
    set.days = days;
  }
  await store.set(set);
  histCache.set(rec.day, rec);
  markDirty(rec.day);
}
// make sure `today` is the current day; the old one is saved as it closes
async function ensureToday() {
  const day = dayKey(Date.now());
  if (today?.day === day) return today;
  if (today) await saveDay(today);
  today = await loadDay(day);
  return today;
}

async function flushMinute() {
  const m = curMin; curMin = null;
  if (!m?.n) return;
  const rec = await ensureToday();
  rec.min.push([m.k, +(m.sum / m.n).toFixed(1), m.n]);
  if (m.k % 5 === 4) {                     // variability every 5 minutes, over those 5 minutes
    const pts = since(5 * 60 * 1000);
    const v = covered(pts, 5 * 60 * 1000) ? variability(pts, baseline?.kind || 'stv') : null;
    if (v != null) rec.vars.push([m.k, +v.toFixed(2)]);
  }
  await saveDay(rec);
  flushRaw();
  await keepMinuteVar(m.k - 1);
  renderHistory();
}

// ---- every reading as it came from the band, kept for good: one storage entry per hour,
// 'r:<hour since 1970>' = { t0, s: [[ms after t0, bpm, beat intervals in ms…]] }
let rawBuf = [], rawChain = Promise.resolve();
function flushRaw() {
  const buf = rawBuf; rawBuf = [];
  if (!buf.length) return rawChain;
  rawChain = rawChain.then(async () => {
    const byHour = new Map();
    for (const r of buf) { const h = Math.floor(r[0] / 3600e3); (byHour.get(h) || byHour.set(h, []).get(h)).push(r); }
    for (const [h, rows] of byHour) {
      const key = 'r:' + h, got = (await store.get(key))[key] || { t0: h * 3600e3, s: [] };
      for (const [t, ...rest] of rows) got.s.push([t - got.t0, ...rest]);
      await store.set({ [key]: got });
    }
  }).catch(() => {});
  return rawChain;
}
addEventListener('pagehide', flushRaw);

// ---- baseline and comparison
// baseline.start is when measuring begins; for a baseline taken as you sit down that is BASE_SETTLE from now
async function startBaseline(reason = 'manual', settle = SETTLE_REASONS.includes(reason)) {
  chrome.notifications.clear('baseline');
  const now = Date.now();
  baseline = { start: now + (settle ? BASE_SETTLE : 0), asked: now, done: false, day: dayKey(now), reason };
  await store.set({ baseline });
  render();
}

// a new baseline the first time you're at the computer on a new day, and when the last one is 2 hours old.
// The 2-hour renewal waits while heart rate is over the alert line: a baseline taken then would hide it.
let starting = false;
async function checkBaseline(cur) {
  if (!baseline || !userActive || starting || guideOpen) return;
  starting = true;
  try {
    if (baseline.day !== dayKey(Date.now())) await startBaseline('new day');
    else if (baseline.done && Date.now() - baseline.end >= REFRESH_MS && !(cur?.hrHigh || cur?.varLow)) await startBaseline('refresh');
  } finally { starting = false; }
}

// back at the computer after 5+ minutes away: a new baseline. Sitting still through a baseline also reads as
// idle, so time away counts only if it began after the last baseline was finished.
async function onIdleState(st) {
  const now = Date.now();
  setTimeout(actTick, 0);
  if (st !== 'active') {
    if (awaySince == null) awaySince = st === 'idle' ? now - IDLE_S * 1000 : now;
    userActive = false;
    return;
  }
  userActive = true;
  const away = awaySince; awaySince = null;
  if (away != null) backAt = now;
  // back at the computer: try the band at once (or ask for the click Chrome needs, at most every 30 min)
  if (!connected && !stopped && now >= pausedUntil) { if (device) retryNow(); else if (knownDevice && now - remindedAt > 30 * 60000) remindReconnect(); }
  if (guideOpen) guideSeen = now;          // sitting still with the breathing guide isn't being away
  if (away != null && now - away >= settings.checkinAway * 60000 && guideSeen < away) offerCheckin('back');
  if (away != null && now - away >= AWAY_MS && guideSeen < away && baseline?.done && baseline.end <= away && baseline.day === dayKey(now)) await startBaseline('back');
  else checkBaseline();
}

// a small heads-up when a baseline starts collecting, and when it is set
const BASE_WHY = { 'chrome start': 'Chrome just started', 'new day': 'a new day', back: 'you\'re back at the computer', refresh: 'the last one is 2 hours old', first: 'there is none yet' };
function baselineNotice(done) {
  const why = BASE_WHY[baseline.reason];
  chrome.notifications.create('baseline', done
    ? { type: 'basic', iconUrl: 'icon-128.png', title: 'Baseline set', message: `${Math.round(baseline.hr)} bpm. Carry on as you were.`, silent: true, priority: -1 }
    : { type: 'basic', iconUrl: 'icon-128.png', title: 'Measuring a new baseline', message: `${why ? why[0].toUpperCase() + why.slice(1) + ', so ' : ''}${Date.now() < baseline.start ? 'after 2 minutes to settle, ' : ''}the next 5 minutes set your resting level. Sit back and breathe easy.`, silent: true });
  if (done) setTimeout(() => chrome.notifications.clear('baseline'), 15000);
}

async function evaluate() {
  const now = Date.now();
  if (!baseline) return startBaseline('first');
  await checkBaseline(baseline.done ? current() : null);
  if (!baseline.done) {
    if (guideOpen) return render();          // paused while breathing; it starts over when the guide closes
    const pts = samples.filter(p => p.t >= baseline.start);
    if (samples.some(p => p.t >= (baseline.asked ?? baseline.start)) && !baseline.told && baseline.reason !== 'manual') { baseline.told = true; store.set({ baseline }); baselineNotice(false); }
    if (!pts.length || now - Math.max(baseline.start, pts[0].t) < BASE_MS) return render();
    if (!covered(pts, BASE_MS)) { baseline.start = now; return render(); }   // too many gaps: start over
    const kind = pts.filter(p => p.rr.length).length > pts.length * 0.8 ? 'rmssd' : 'stv';
    Object.assign(baseline, { hr: mean(pts.map(p => p.bpm)), v: variability(pts, kind), kind, done: true, end: now });
    await store.set({ baseline });
    const rec = await ensureToday();
    rec.bases.push({ start: baseline.start, end: now, hr: +baseline.hr.toFixed(1), v: baseline.v == null ? null : +baseline.v.toFixed(2), kind, reason: baseline.reason });
    await saveDay(rec);
    if (baseline.told) baselineNotice(true);
    guideBaseline();
    renderHistory();
    return render();
  }
  const cur = current();
  render(cur);
  const { snoozeUntil: snooze = 0 } = await store.get('snoozeUntil');
  if (now < snooze || now - lastAlert < COOLDOWN || !userActive || guideOpen) return;   // no point notifying an empty desk, or someone already breathing
  if (!cur.hrHigh && !cur.varLow) return;
  // probably movement, not stress: just back from a break, or no input lately (getting up, walking off before
  // Chrome notices you're away). Held, not dropped: if it's still high once you're settled, it comes then.
  const held = now - backAt < SETTLE_MS ? 'back from a break' : await chrome.idle.queryState(INPUT_S) !== 'active' ? 'no input' : null;
  if (held) {
    if (now - lastHeld > 10 * 60 * 1000) {     // noted once per episode, to see later how often this happens
      lastHeld = now;
      const rec = await ensureToday();
      (rec.held ||= []).push({ t: now, type: cur.hrHigh ? 'hr' : 'var', hr: cur.hr == null ? null : +cur.hr.toFixed(1), why: held });
      await saveDay(rec);
    }
    return;
  }
  lastAlert = now;
  const why = cur.hrHigh
    ? `Heart rate ${Math.round(cur.hr)} bpm, ${Math.round(cur.hr - baseline.hr)} above your baseline of ${Math.round(baseline.hr)}.`
    : `Variability is down to ${Math.round(cur.v / baseline.v * 100)}% of your baseline.`;
  // held on screen (Windows and macOS would otherwise slide it away after a few seconds), then taken down after
  // 10 s; if it was missed, the Recover button in this tab is lit for the next half hour
  const nid = 'suggest-' + now;
  chrome.notifications.create(nid, {
    type: 'basic', iconUrl: 'icon-128.png', title: 'A few minutes to settle?',
    message: why + ' Breathfold can help bring it down.',
    buttons: [{ title: 'Start recovery' }, { title: 'Not now (1 h)' }], priority: 2, requireInteraction: true,
  });
  setTimeout(() => chrome.notifications.clear(nid), 10000);
  const rec = await ensureToday();
  rec.alerts.push({ t: now, type: cur.hrHigh ? 'hr' : 'var', hr: cur.hr == null ? null : +cur.hr.toFixed(1), v: cur.v == null ? null : +cur.v.toFixed(2), why });
  await saveDay(rec);
  render(cur); renderHistory();
}

function current() {
  const hrPts = since(HR_WIN), vPts = since(VAR_WIN);
  const hr = covered(hrPts, HR_WIN) ? mean(hrPts.map(p => p.bpm)) : null;
  // a band that keeps repeating one value has no fresh data; that is not low variability
  const flat = new Set(vPts.map(p => p.bpm)).size < 3;
  const v = covered(vPts, VAR_WIN) && !flat ? variability(vPts, baseline.kind) : null;
  const hrLimit = baseline.hr + settings.hrDelta;
  const vLimit = baseline.v ? baseline.v * settings.varPct / 100 : null;
  return { hr, v, hrLimit, vLimit, hrHigh: hr != null && hr >= hrLimit, varLow: v != null && vLimit != null && baseline.v >= 0.5 && v <= vLimit };
}

// ---- view
function status(msg) { $('status').textContent = msg; }

function render(cur) {
  const live = connected && samples.length && Date.now() - samples[samples.length - 1].t < 20000;
  const paused = Date.now() < pausedUntil;
  // a band that was chosen, isn't released or switched off here, and has gone quiet: out of range, or busy elsewhere
  const expecting = !stopped && !paused && (!!device || knownDevice);
  const since_ = () => lastData ? (dayKey(lastData) === dayKey(Date.now()) ? clock(lastData) : dayLabel(dayKey(lastData)) + ' ' + clock(lastData)) : 'Chrome started';
  const silent = expecting && !live && (!lastData || Date.now() - lastData > 60000);
  $('connect').textContent = connected ? 'Disconnect' : 'Connect band';
  // Recover: lit while something is out of range, or for half an hour after a suggestion you haven't followed
  const recent = today?.alerts.filter(a => Date.now() - a.t < COOLDOWN && !a.opened).slice(-1)[0];
  const ready = connected && baseline?.done;
  $('recover').disabled = !ready;
  $('recover').title = ready ? 'Breathe with a fixed pattern until you are back in range for 2 minutes' : 'Needs the band connected and a baseline';
  $('recover').classList.toggle('warn', !!ready && !!((cur && (cur.hrHigh || cur.varLow)) || recent));
  $('pause').hidden = !connected && !paused;
  $('pause').textContent = paused ? 'Resume now' : 'Release band for 2 h';
  if (!live) $('bpm').textContent = '--';

  const st = $('state');
  if (paused) { st.textContent = `released until ${clock(pausedUntil)}`; st.className = 'state idle'; }
  else if (!connected) { st.textContent = expecting && lastData ? `no heart rate since ${since_()}` : 'not connected'; st.className = 'state idle'; }
  else if (!live) { st.textContent = `connected, but no readings since ${since_()}`; st.className = 'state idle'; }
  else if (!baseline?.done) {
    const left = baseline ? Math.max(0, BASE_MS - (Date.now() - baseline.start)) : BASE_MS;
    st.textContent = baseline && Date.now() < baseline.start ? `settling · baseline in ${Math.ceil(left / 60000)} min` : `learning baseline · ${Math.ceil(left / 60000)} min`;
    st.className = 'state idle';
  } else if (cur && (cur.hrHigh || cur.varLow)) { st.textContent = cur.hrHigh ? 'heart rate up' : 'variability down'; st.className = 'state warn'; }
  else { st.textContent = 'within your baseline'; st.className = 'state ok'; }
  if (connected && device) status(`${device.name || 'Band'} · ${samples.some(p => p.rr.length) ? 'beat intervals' : 'heart rate only'}`);

  const kindLabel = baseline?.kind === 'rmssd' ? 'HRV (RMSSD)' : 'Variability';
  const unit = baseline?.kind === 'rmssd' ? 'ms' : 'bpm';
  $('var-k').textContent = kindLabel;
  const f = (v, u, dp = 0) => v == null ? '—' : `${v.toFixed(dp)}<small>${u}</small>`;
  const b = baseline?.done ? baseline : null;
  $('b-hr').innerHTML = f(b?.hr, 'bpm');
  $('b-var').innerHTML = f(b?.v, unit, 1);
  $('n-hr').innerHTML = f(cur?.hr, 'bpm');
  $('n-var').innerHTML = f(cur?.v, unit, 1);
  $('n-hr').classList.toggle('over', !!cur?.hrHigh);
  $('n-var').classList.toggle('over', !!cur?.varLow);
  $('l-hr').innerHTML = b ? `≥ ${f(b.hr + settings.hrDelta, 'bpm')}` : '—';
  $('l-var').innerHTML = b?.v ? `≤ ${f(b.v * settings.varPct / 100, unit, 1)}` : '—';
  $('base-note').textContent = b
    ? `Baseline from ${clock(b.start)} to ${clock(b.end)}, ${{ 'new day': 'your first 5 minutes at the computer today', manual: 'taken when you asked', back: 'after you came back to the computer', refresh: 'renewed after 2 hours' }[b.reason] || 'the first 5 minutes after Chrome started'}. A new one is taken when you come back after 5+ minutes away, or after 2 hours.`
    : 'A baseline is taken over 5 minutes when Chrome starts, each new day, when you come back after 5+ minutes away, and every 2 hours.';
  $('var-note').textContent = b?.kind === 'rmssd'
    ? 'Your sensor sends beat-to-beat intervals, so variability is standard short-term HRV (RMSSD).'
    : 'With a heart-rate-only band such as the Fitbit Air, true HRV isn\'t available. Variability here is how much your heart rate moves around its own 30-second average, which mostly reflects the breath-to-breath swing. It is a rough stand-in, so compare it only with itself.';

  $('o-hrDelta').textContent = `+${settings.hrDelta} bpm over baseline`;
  $('o-varPct').textContent = `below ${settings.varPct}% of baseline`;

  // toolbar badge: live bpm, ember when over the limit
  // toolbar badge: live bpm, ember when over the limit; a grey "!" when the band has gone quiet
  chrome.action.setBadgeText({ text: live ? String(samples[samples.length - 1].bpm) : silent ? '!' : '' });
  chrome.action.setBadgeBackgroundColor({ color: live ? (cur && (cur.hrHigh || cur.varLow) ? '#c9735f' : '#2c5a52') : '#6d7775' });
  chrome.action.setTitle({ title: live ? `Breathfold Monitor · ${samples[samples.length - 1].bpm} bpm` : silent ? `Breathfold Monitor · no heart rate since ${since_()}` : 'Breathfold Monitor' });

  $('chart').innerHTML = chart(cur);
  const alerts = today?.day === dayKey(Date.now()) ? today.alerts : [];
  $('log-card').hidden = !alerts.length;
  const logHtml = alerts.slice().reverse().map(alertRow).join('');
  if ($('log').dataset.html !== logHtml) { $('log').innerHTML = logHtml; $('log').dataset.html = logHtml; }
}

// last 20 minutes: 10-second means, with the baseline and the alert line
function chart(cur) {
  if (samples.length < 20) return '';
  const now = Date.now(), t0 = now - KEEP;
  const bins = new Map();
  for (const p of samples) { const k = Math.floor(p.t / 10000); const b = bins.get(k) || [0, 0]; b[0] += p.bpm; b[1]++; bins.set(k, b); }
  const pts = [...bins].map(([k, [s, n]]) => [k * 10000 + 5000, s / n]);
  const lines = baseline?.done ? [baseline.hr, baseline.hr + settings.hrDelta] : [];
  const vals = pts.map(p => p[1]).concat(lines);
  const lo = Math.floor(Math.min(...vals) - 3), hi = Math.ceil(Math.max(...vals) + 3);
  const W = 600, H = 120, pl = 30, pr = 6, pt = 8, pb = 18;
  const X = t => pl + (t - t0) / KEEP * (W - pl - pr), Y = v => pt + (1 - (v - lo) / (hi - lo)) * (H - pt - pb);
  const txt = (x, y, a, s, c = 'rgba(228,236,230,0.5)') => `<text x="${x}" y="${y}" text-anchor="${a}" fill="${c}" font-size="10" font-family="ui-monospace, monospace">${s}</text>`;
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join('');
  const ref = baseline?.done ? `
    <line x1="${pl}" x2="${W - pr}" y1="${Y(baseline.hr)}" y2="${Y(baseline.hr)}" stroke="rgba(159,212,196,0.5)" stroke-dasharray="2 4"/>
    <line x1="${pl}" x2="${W - pr}" y1="${Y(baseline.hr + settings.hrDelta)}" y2="${Y(baseline.hr + settings.hrDelta)}" stroke="rgba(232,160,143,0.45)" stroke-dasharray="5 4"/>
    ${txt(W - pr, Y(baseline.hr) - 4, 'end', 'baseline', 'rgba(159,212,196,0.7)')}${txt(W - pr, Y(baseline.hr + settings.hrDelta) - 4, 'end', 'alert', 'rgba(232,160,143,0.7)')}` : '';
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Heart rate over the last 20 minutes">
    ${txt(pl - 5, Y(hi) + 4, 'end', hi)}${txt(pl - 5, Y(lo) + 4, 'end', lo)}
    ${txt(pl, H - 4, 'start', '20 min ago')}${txt(W - pr, H - 4, 'end', 'now')}
    ${ref}<path d="${path}" fill="none" stroke="#e8a08f" stroke-width="1.5" stroke-linejoin="round"/></svg>`;
}

// ---- the breathing guide, inside this tab: the live Breathfold web app in a frame (so it keeps every later
// change), fed with this band's packets as they arrive. Closing it returns to the dashboard.
const APP_URL = 'https://sandervandecruys.be/breathfold/';
const APP_ORIGIN = new URL(APP_URL).origin;
let guideOpen = false, guideSeen = 0, guideFrame = null, guideStart = 0;
let guideWant = null;                    // a recovery to start once the guide has loaded
function openGuide(pattern, want) {
  guideSeen = Date.now();
  if (guideOpen) return;                   // already open: leave a running session alone
  guideOpen = true; guideStart = Date.now(); guideWant = want || null;
  chrome.notifications.clear('baseline');
  const f = document.createElement('iframe');
  f.src = APP_URL + '?embed=monitor' + (pattern ? '&pattern=' + encodeURIComponent(pattern) : '');
  f.allow = 'fullscreen; screen-wake-lock; autoplay';
  f.title = 'Breathfold breathing guide';
  $('guide').prepend(f);
  $('guide').hidden = false; document.body.classList.add('guiding');
  guideFrame = f;
  f.addEventListener('load', () => f.focus());
}
async function closeGuide() {
  if (!guideOpen) return;
  guideOpen = false; guideSeen = Date.now(); guideWant = null;
  if (recovery && !recovery.done) await finishRecovery(true);
  recovery = null;
  lastAlert = Math.max(lastAlert, Date.now());   // just breathed: no suggestion for the next half hour
  guideFrame.remove(); guideFrame = null;
  $('guide').hidden = true; document.body.classList.remove('guiding');
  if (Date.now() - guideStart > 60000) {   // keep the time spent breathing in the day's record
    const rec = await ensureToday();
    (rec.guides ||= []).push([guideStart, Date.now()]);
    await saveDay(rec); renderHistory();
  }
  // a baseline that was being measured is started over: one taken while breathing would be too low
  if (baseline && !baseline.done) await startBaseline(baseline.reason, false);   // you've been sitting: no settling needed
}
const guidePost = msg => guideFrame?.contentWindow?.postMessage(msg, APP_ORIGIN);
function guideSend(dv) {
  if (guideFrame) guidePost({ type: 'breathfold-hr', name: device?.name, bytes: Array.from(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength)) });
}
const guideBand = () => guidePost({ type: 'breathfold-band', connected, name: device?.name });
const guideBaseline = () => guidePost({ type: 'breathfold-baseline', base: baseline?.done
  ? { hr: baseline.hr, v: baseline.v, kind: baseline.kind, hrDelta: settings.hrDelta, varPct: settings.varPct } : null });
addEventListener('message', e => {
  if (e.origin !== APP_ORIGIN || !guideFrame || e.source !== guideFrame.contentWindow) return;
  const type = e.data?.type;
  if (type === 'breathfold-ready') {
    guideBand(); guideBaseline();
    if (guideWant) { const w = guideWant; guideWant = null; startRecovery(w); }
  } else if (type === 'breathfold-recover-begin') startRecovery({ source: 'guide' });
  else if (type === 'breathfold-recover-end' && recovery && !recovery.done) finishRecovery(true);
  else if (type === 'breathfold-session') keepSession(e.data.entry);
});
// a session finished in the guide (any kind but recovery, which is kept above): kept with its day, so it is in
// the history and the backups. Only plain numbers and short strings are taken from the frame.
async function keepSession(x) {
  if (!x || typeof x !== 'object') return;
  const t = Date.parse(x.t);
  if (!(t > 0)) return;
  const num = v => typeof v === 'number' && isFinite(v) ? v : null, str = v => typeof v === 'string' ? v.slice(0, 40) : null;
  const entry = { t, kind: str(x.kind), pattern: str(x.pattern), min: num(x.m), hrBefore: num(x.hb), hrAfter: num(x.ha),
    swing: num(x.sw), rmssdBefore: num(x.b), rmssdAfter: num(x.a), drop5: num(x.d5), to10: num(x.t10), rateStart: num(x.r0), rateEnd: num(x.r1),
    trace: Array.isArray(x.trace) ? x.trace.slice(0, 2000).filter(p => Array.isArray(p) && p.length === 2 && p.every(n => typeof n === 'number')) : [] };
  for (const k of Object.keys(entry)) if (entry[k] == null) delete entry[k];
  const day = dayKey(t), rec = day === (await ensureToday()).day ? today : (histCache.get(day) || await loadDay(day));
  if ((rec.sessions ||= []).some(s => s.t === t)) return;
  rec.sessions.push(entry);
  await saveDay(rec); renderHistory();
}
// Breathe: while something is out of range it starts a recovery; otherwise the guide opens as it was left
// Breathe opens the guide as it was left; Recover starts a recovery (for a missed or ignored suggestion, too)
$('breathe').addEventListener('click', () => openGuide());
$('recover').addEventListener('click', () => openGuide(null, { source: 'button' }));

// ---- recovery: a fixed breathing pattern until whatever went out of range (heart rate or variability) has been
// back in range for 2 minutes. Each one is saved with its pattern, so patterns can be compared later.
let recovery = null;
function recNow() {
  const hrPts = since(REC_HR_WIN), vPts = since(REC_VAR_WIN);
  const hr = hrPts.length >= REC_HR_WIN / 1000 * 0.6 ? mean(hrPts.map(p => p.bpm)) : null;
  const flat = new Set(vPts.map(p => p.bpm)).size < 3;
  const v = baseline?.done && vPts.length >= REC_VAR_WIN / 1000 * 0.6 && !flat ? variability(vPts, baseline.kind, true) : null;
  return { hr, v };
}
const r1 = (v, dp = 1) => v == null ? null : +v.toFixed(dp);
function recStatus() {
  const r = recovery, now = Date.now(), { hr, v } = recNow();
  return {
    trigger: r.trigger, unit: r.trigger === 'hr' ? 'bpm' : r.unit, varUnit: r.unit, limit: r.limit, base: r.base,
    value: r.trigger === 'hr' ? hr : v, inFor: r.inSince ? (now - r.inSince) / 1000 : 0, need: REC_HOLD / 1000,
    startHr: r.startHr, startVar: r.startVar, endHr: r1(hr), endVar: r1(v, 2),
  };
}
function startRecovery({ source, alertT }) {
  if (!guideFrame || !baseline?.done || (recovery && !recovery.done)) return;
  const now = Date.now(), cur = current();
  const alert = alertT ? today?.alerts.find(a => a.t === alertT) : null;
  const recent = today?.alerts.filter(a => now - a.t < 30 * 60 * 1000).slice(-1)[0];
  // what to watch: what is out of range now, else what the suggestion was about, else heart rate
  const trigger = cur.hrHigh ? 'hr' : cur.varLow ? 'var' : alert?.type || recent?.type || 'hr';
  const { hr, v } = recNow();
  const followed = alert || recent;
  if (followed && !followed.opened) { followed.opened = true; saveDay(); }   // the suggestion counts as followed
  recovery = {
    start: now, source, alertT: alert?.t || recent?.t || null, trigger, pattern: [...settings.recoverPattern],
    base: trigger === 'hr' ? baseline.hr : baseline.v, baseHr: baseline.hr, baseVar: baseline.v, kind: baseline.kind,
    unit: baseline.kind === 'rmssd' ? 'ms' : 'bpm', hrDelta: settings.hrDelta, varPct: settings.varPct,
    limit: trigger === 'hr' ? baseline.hr + settings.hrDelta : baseline.v * settings.varPct / 100,
    startHr: r1(hr ?? cur.hr), startVar: r1(v ?? cur.v, 2), inSince: null, firstIn: null, trace: [], done: false,
  };
  guidePost({ type: 'breathfold-recover', pattern: recovery.pattern, connected, name: device?.name, status: recStatus() });
}
function recTick() {
  const r = recovery;
  if (!r || r.done || !guideFrame) return;
  const now = Date.now(), { hr, v } = recNow(), val = r.trigger === 'hr' ? hr : v;
  r.trace.push([Math.round((now - r.start) / 1000), r1(hr), r1(v, 2)]);
  if (r.startHr == null) r.startHr = r1(hr);
  if (r.startVar == null) r.startVar = r1(v, 2);
  if (val != null) {                       // no reading (a gap) neither counts nor resets
    const inRange = r.trigger === 'hr' ? val < r.limit : val > r.limit;
    if (inRange) { r.firstIn ??= now; r.inSince ??= now; } else r.inSince = null;
  }
  if (r.inSince && now - r.inSince >= REC_HOLD) return finishRecovery(false);
  guidePost({ type: 'breathfold-recover-status', status: recStatus() });
}
setInterval(recTick, 5000);
async function finishRecovery(early) {
  const r = recovery, now = Date.now();
  if (!r || r.done) return;
  r.done = true;
  const st = recStatus(), sec = t => t == null ? null : Math.round((t - r.start) / 1000);
  const entry = {
    start: r.start, end: now, source: r.source, alertT: r.alertT, trigger: r.trigger, pattern: r.pattern,
    baseHr: r1(r.baseHr), baseVar: r1(r.baseVar, 2), kind: r.kind, hrDelta: r.hrDelta, varPct: r.varPct, limit: r1(r.limit, 2),
    startHr: r.startHr, startVar: r.startVar, endHr: st.endHr, endVar: st.endVar,
    firstInAfter: sec(r.firstIn), backAfter: early ? null : sec(r.inSince), heldAfter: early ? null : sec(now),
    early, trace: r.trace,
  };
  const rec = await ensureToday();
  (rec.recoveries ||= []).push(entry);
  await saveDay(rec); renderHistory();
  if (!early) guidePost({ type: 'breathfold-recover-done', status: { ...st, backAfter: entry.backAfter, heldAfter: entry.heldAfter, prev: recPrev(entry) } });
}
// earlier recoveries with the same pattern and the same trigger: how long they took to get back in range
function recPrev(entry) {
  const same = [...histCache.values()].flatMap(d => d.recoveries || [])
    .filter(x => x !== entry && !x.early && x.backAfter != null && x.trigger === entry.trigger && String(x.pattern) === String(entry.pattern));
  return { n: same.length, median: median(same.map(x => x.backAfter)) };
}
$('guide-close').addEventListener('click', closeGuide);
addEventListener('keydown', e => { if (e.key === 'Escape' && guideOpen) closeGuide(); });
// a suggestion's notification asks for the guide through session storage (this tab may only just be opening)
async function checkGuideRequest() {
  const { guide } = await chrome.storage.session.get('guide');
  if (!guide) return;
  await chrome.storage.session.remove('guide');
  if (Date.now() - guide.t < 60000) openGuide(guide.pattern, guide.recover ? { source: 'notification', alertT: guide.alertT } : null);
}
chrome.storage.onChanged.addListener((ch, area) => { if (area === 'session' && ch.guide?.newValue) checkGuideRequest(); });

// ---- where the time goes: each minute, how long Chrome had focus (while you were active or something played)
// and on which sites, how long another program had it (site names only, never
// full addresses), how long you were active at all, tab switches, switches in and out of Chrome, and whether
// anything was playing sound or a video call was open. Kept per minute in the day record as `act`.
// The state is looked at every second (and on every tab or window change); the time since the last look is
// credited to what was seen then, so a throttled timer still adds up to the right totals.
const CALLS = [/^meet\.google\.com\/[a-z]{3,}-[a-z]{3,}-[a-z]{3,}/, /^teams\.(microsoft|live)\.com\/.*(meetup-join|calling|meeting|v2)/,
  /^([\w-]+\.)?zoom\.us\/(wc|j|s)\//, /^whereby\.com\/[\w-]+/, /^meet\.jit\.si\/[\w-]+/, /^app\.slack\.com\/huddle/];
function siteOf(url) {
  if (!url) return 'none';
  if (url.startsWith(location.origin)) return 'breathfold-monitor';
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.hostname.replace(/^www\./, '');
    if (u.protocol === 'chrome:' && u.hostname === 'newtab') return 'new tab';
    return u.protocol.replace(':', '');          // chrome, file, chrome-extension, …
  } catch (e) { return 'other'; }
}
const isCall = url => { if (!url) return false; const s = url.replace(/^https?:\/\/(www\.)?/, ''); return CALLS.some(r => r.test(s)); };
let actSeen = null, actBusy = false, actAgain = false;
const actBuckets = new Map();               // minute -> { k, chrome, active, tabs, apps, audio, call, sites }
const actBucket = k => actBuckets.get(k) || actBuckets.set(k, { k, chrome: 0, active: 0, other: 0, tabs: 0, apps: 0, audio: 0, call: 0, sites: {}, typed: 0, keys: 0, scroll: 0, wheel: 0, clicks: 0, move: 0 }).get(k);
function actCredit(st, from, to) {
  to = Math.min(to, from + 65000);           // a long gap (sleep, a frozen tab) isn't credited
  for (let t = from; t < to;) {
    const k = Math.floor(t / 60000), end = Math.min(to, (k + 1) * 60000), sec = (end - t) / 1000, b = actBucket(k);
    if (st.active) b.active += sec;
    if (st.active && !st.focused) b.other += sec;
    // Chrome and site time count while you're active or something plays (a video); not while you're away
    if (st.focused && (st.active || st.audio)) { b.chrome += sec; b.sites[st.site] = (b.sites[st.site] || 0) + sec; }
    if (st.audio) b.audio += sec;
    if (st.call) b.call += sec;
    t = end;
  }
}
async function actTick() {
  if (actBusy) { actAgain = true; return; }
  actBusy = true;
  try {
    do {
      actAgain = false;
      const now = Date.now();
      const [win, tabs] = await Promise.all([chrome.windows.getLastFocused().catch(() => null), chrome.tabs.query({})]);
      const focused = !!win?.focused;
      const tab = focused ? tabs.find(t => t.active && t.windowId === win.id) : null;
      const st = { t: now, focused, site: focused ? siteOf(tab?.url || tab?.pendingUrl) : null, active: userActive,
        audio: tabs.some(t => t.audible), call: tabs.some(t => isCall(t.url)) };
      if (actSeen) actCredit(actSeen, actSeen.t, now);
      actSeen = st;
      await actFlush(Math.floor(now / 60000));
    } while (actAgain);
  } catch (e) {} finally { actBusy = false; }
}
async function actFlush(curK) {
  const done = [...actBuckets.keys()].filter(k => k < curK).sort((a, b) => a - b);
  if (!done.length) return;
  const byDay = new Map();
  for (const k of done) {
    const b = actBuckets.get(k); actBuckets.delete(k);
    if (b.active < 1 && b.chrome < 1 && b.audio < 1 && b.call < 1 && !b.typed && !b.scroll) continue;   // nothing happened: not worth a row
    const sites = {};
    for (const [site, sec] of Object.entries(b.sites)) if (sec >= 1) sites[site] = Math.round(sec);
    const day = dayKey(k * 60000);
    (byDay.get(day) || byDay.set(day, []).get(day)).push({ k, chrome: Math.round(b.chrome), active: Math.round(b.active), other: Math.round(b.other),
      tabs: b.tabs, apps: b.apps, audio: Math.round(b.audio), call: Math.round(b.call), sites,
      typed: b.typed, keys: b.keys, scroll: b.scroll, wheel: b.wheel, clicks: b.clicks, move: b.move });
  }
  for (const [day, rows] of byDay) {
    const rec = day === (await ensureToday()).day ? today : (histCache.get(day) || await loadDay(day));
    (rec.act ||= []).push(...rows);
    await saveDay(rec);
  }
  renderHistory();
}
// typing and scrolling: plain counts sent by activity.js from every web page, about every 5 seconds
const COUNTS = ['typed', 'keys', 'scroll', 'wheel', 'clicks', 'move'];
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg?.counts || sender.id !== chrome.runtime.id) return;
  const b = actBucket(Math.floor(Date.now() / 60000));
  for (const key of COUNTS) b[key] += Math.max(0, Math.min(1e6, Math.round(+msg.counts[key] || 0)));
});
// what a minute was mostly: typing, scrolling (reading) or neither
const minuteKind = a => (a.typed || 0) >= 15 ? 'typing' : (a.scroll || 0) >= 400 || (a.wheel || 0) >= 6 || (a.keys || 0) >= 8 ? 'scrolling' : null;

// switches are counted as they happen
chrome.tabs.onActivated.addListener(() => { actBucket(Math.floor(Date.now() / 60000)).tabs++; actTick(); });
chrome.tabs.onUpdated.addListener((id, ch, tab) => { if (tab.active && (ch.url || ch.audible != null)) actTick(); });
chrome.windows.onFocusChanged.addListener(w => {
  const inChrome = w !== chrome.windows.WINDOW_ID_NONE;
  if (inChrome !== !!actSeen?.focused) actBucket(Math.floor(Date.now() / 60000)).apps++;
  else if (inChrome) actBucket(Math.floor(Date.now() / 60000)).tabs++;      // from one Chrome window to another
  actTick();
});
setInterval(actTick, 1000);

// ---- which Windows program had focus, read from ActivityWatch (a free time tracker that keeps its log on this
// computer and answers on localhost:5600). Once a minute the monitor reads what its window watcher logged since
// last time, clips it to whole minutes and stores seconds per program (names only, such as "WINWORD", never
// window titles) in the day record as `aw`: [[minute, { program: seconds }]]. The first time it also reads back
// to the first day the monitor has, so history it logged before is included.
const AW = 'http://localhost:5600/api/0';
let awStatus = 'unknown', awBusy = false, awLast = 0;
const awGet = async path => { const r = await fetch(AW + path, { cache: 'no-store' }); if (!r.ok) throw new Error('ActivityWatch ' + r.status); return r.json(); };
const awName = app => String(app || 'unknown').replace(/\.exe$/i, '').slice(0, 60);
async function awSync(force) {
  if (awBusy || (!force && Date.now() - awLast < 60000)) return;
  awBusy = true; awLast = Date.now();
  try {
    const buckets = await awGet('/buckets/');
    const id = Object.keys(buckets).find(b => b.startsWith('aw-watcher-window'));
    if (!id) { awStatus = 'no-watcher'; return; }
    awStatus = 'ok';
    const end = (Math.floor(Date.now() / 60000) - 1) * 60000;        // a minute behind, so the watcher has logged it
    let { awCursor: from } = await store.get('awCursor');
    if (!from) { const { days = [] } = await store.get('days'); from = days.length ? Date.parse(days[0] + 'T00:00') : end - 86400e3; }
    while (from < end) {
      const to = Math.min(end, from + 6 * 3600e3);
      const evs = await awGet(`/buckets/${encodeURIComponent(id)}/events?start=${new Date(from - 3600e3).toISOString()}&end=${new Date(to).toISOString()}&limit=100000`);
      const mins = new Map();
      for (const e of evs) {
        const a = Math.max(Date.parse(e.timestamp), from), z = Math.min(Date.parse(e.timestamp) + (e.duration || 0) * 1000, to);
        if (!(z > a)) continue;
        const app = awName(e.data?.app);
        for (let t = a; t < z;) {
          const k = Math.floor(t / 60000), stop = Math.min(z, (k + 1) * 60000), m = mins.get(k) || mins.set(k, {}).get(k);
          m[app] = (m[app] || 0) + (stop - t) / 1000; t = stop;
        }
      }
      const byDay = new Map();
      for (const [k, m] of [...mins].sort((x, y) => x[0] - y[0])) {
        const row = {};
        for (const [app, sec] of Object.entries(m)) if (sec >= 1) row[app] = Math.round(sec);
        if (!Object.keys(row).length) continue;
        const day = dayKey(k * 60000);
        (byDay.get(day) || byDay.set(day, []).get(day)).push([k, row]);
      }
      for (const [day, rows] of byDay) {
        const rec = day === (await ensureToday()).day ? today : (histCache.get(day) || await loadDay(day));
        (rec.aw ||= []).push(...rows);
        await saveDay(rec);
      }
      from = to;
      await store.set({ awCursor: from });
    }
  } catch (e) { awStatus = 'off'; }
  finally { awBusy = false; renderAw(); }
}
function renderAw() {
  const el = $('aw-status');
  if (!el) return;
  el.innerHTML = awStatus === 'ok' ? 'Windows programs: read from ActivityWatch ✓'
    : awStatus === 'no-watcher' ? 'ActivityWatch is running, but its window watcher isn\'t. Turn on aw-watcher-window in its tray menu.'
    : 'To record which Windows program you\'re in, install <a href="https://activitywatch.net" target="_blank" rel="noopener">ActivityWatch</a> (free, keeps everything on this computer) and leave it running. The monitor checks for it every minute.';
}
setInterval(() => awSync(), 15000);
setTimeout(() => awSync(true), 10000);   // after the start-up has loaded today

// ---- Fitbit, through the Google Health API (the old Fitbit Web API was switched off in November 2026).
// You register your own OAuth client in Google Cloud and paste its ID and secret here; they and the tokens stay
// in this browser and are left out of the JSON export. Every few hours the monitor fetches, per day: the main
// sleep (times, minutes asleep and awake, stages), naps, steps, resting heart rate and daily HRV, and stores
// them in the day record as `fit`. The last 3 days are fetched again each time, as late syncs fill them in.
const GH = 'https://health.googleapis.com/v4/users/me/';
// The Google Health API refuses tokens that also carry other scopes, so the calendar has a sign-in of its own
const GH_SCOPES = ['sleep', 'activity_and_fitness', 'health_metrics_and_measurements'].map(x => `https://www.googleapis.com/auth/googlehealth.${x}.readonly`);
const CAL_SCOPES = ['https://www.googleapis.com/auth/calendar.events.readonly'];   // times and who else, never titles
let fit = { clientId: '', clientSecret: '', refresh: '', access: '', expires: 0, calRefresh: '', calAccess: '', calExpires: 0 }, fitStatus = '', fitBusy = false;
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fitSave = () => store.set({ fitbitAuth: fit });
async function fitConnect(cal) {
  fit.clientId = $('fit-id').value.trim(); fit.clientSecret = $('fit-secret').value.trim();
  if (!fit.clientId || !fit.clientSecret) return fitShow('Paste the client ID and secret first.');
  await fitSave();
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const state = b64url(crypto.getRandomValues(new Uint8Array(12))), redirect = chrome.identity.getRedirectURL();
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: fit.clientId, redirect_uri: redirect, response_type: 'code', access_type: 'offline', prompt: 'consent',
    scope: (cal ? CAL_SCOPES : GH_SCOPES).join(' '), code_challenge: challenge, code_challenge_method: 'S256', state });
  try {
    const back = new URL(await chrome.identity.launchWebAuthFlow({ url, interactive: true }));
    const q = back.searchParams;
    if (q.get('error') || q.get('state') !== state || !q.get('code')) throw new Error(q.get('error') || 'no code returned');
    const tok = await fitTokenCall({ code: q.get('code'), redirect_uri: redirect, grant_type: 'authorization_code', code_verifier: verifier });
    if (cal) Object.assign(fit, { calAccess: tok.access_token, calExpires: Date.now() + (tok.expires_in - 60) * 1000, calRefresh: tok.refresh_token || fit.calRefresh });
    else Object.assign(fit, { access: tok.access_token, expires: Date.now() + (tok.expires_in - 60) * 1000, refresh: tok.refresh_token || fit.refresh });
    await fitSave();
    fitShow(cal ? 'Calendar connected. Fetching…' : 'Connected. Fetching…');
    fitSync(true);
  } catch (e) { fitShow('Could not connect: ' + e.message); }
}
async function fitTokenCall(params) {
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: fit.clientId, client_secret: fit.clientSecret, ...params }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const err = new Error(j.error_description || j.error || 'token error ' + r.status); err.code = j.error; throw err; }
  return j;
}
async function fitAccess(cal) {
  const [A, E, R] = cal ? ['calAccess', 'calExpires', 'calRefresh'] : ['access', 'expires', 'refresh'];
  if (fit[A] && Date.now() < fit[E]) return fit[A];
  if (!fit[R]) throw Object.assign(new Error('not connected'), { code: 'none' });
  const tok = await fitTokenCall({ refresh_token: fit[R], grant_type: 'refresh_token' });
  Object.assign(fit, { [A]: tok.access_token, [E]: Date.now() + (tok.expires_in - 60) * 1000 });
  await fitSave();
  return fit[A];
}
async function ghCall(path, body) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(GH + path, { method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + await fitAccess(), Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    if (r.status === 401 && !attempt) { fit.expires = 0; continue; }
    if ((r.status === 429 || r.status >= 500) && attempt < 3) { await sleep(2000 * 2 ** attempt + Math.random() * 1000); continue; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const err = new Error(j.error?.message || 'Google Health ' + r.status); err.reason = j.error?.details?.find(d => d.reason)?.reason; err.status = r.status; throw err; }
    return j;
  }
}
async function ghPages(path) {                // every page of a list
  const out = [];
  let token = '';
  do {
    const j = await ghCall(path + (token ? '&pageToken=' + encodeURIComponent(token) : ''));
    out.push(...(j.dataPoints || []));
    token = j.nextPageToken;
  } while (token);
  return out;
}
// a Daily type, filtered from a date where Google accepts that, otherwise all of it
async function ghDaily(type, field, from) {
  try { return await ghPages(`dataTypes/${type}/dataPoints?pageSize=1000&filter=${encodeURIComponent(`${field}.date >= "${from}"`)}`); }
  catch (e) { if (e.status !== 400) throw e; return ghPages(`dataTypes/${type}/dataPoints?pageSize=1000`); }
}
// a summed daily value, 90 days per request
async function ghDailyRoll(type, from, todayK, each) {
  const civ = d => ({ date: { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() }, time: { hours: 0, minutes: 0, seconds: 0, nanos: 0 } });
  for (let a = from; a <= todayK;) {
    const aD = new Date(a + 'T12:00'), zD = new Date(Math.min(aD.getTime() + 89 * 86400e3, Date.parse(todayK + 'T12:00')) + 86400e3);
    const j = await ghCall(`dataTypes/${type}/dataPoints:dailyRollUp`, { range: { start: civ(aD), end: civ(zD) }, windowSizeDays: 1,
      dataSourceFamily: 'users/me/dataSourceFamilies/google-sources' });
    for (const r of j.rollupDataPoints || []) each(r);
    a = dayKey(zD.getTime() + 5 * 3600e3);
  }
}
async function ghIntervals(type, field, from) {
  const tries = [`${field}.interval.civil_start_time >= "${from}"`, `${field}.interval.start_time >= "${new Date(from + 'T00:00').toISOString()}"`, null];
  for (const f of tries) {
    try { return await ghPages(`dataTypes/${type}/dataPoints?pageSize=10000${f ? '&filter=' + encodeURIComponent(f) : ''}`); }
    catch (e) { if (e.status !== 400 || !f) throw e; }
  }
}
// workouts since a date: Google's merged list where it gives one, otherwise the plain list
async function ghExercise(from) {
  const q = `pageSize=25&filter=${encodeURIComponent(`exercise.interval.civil_start_time >= "${from}"`)}`;
  for (const fam of ['google-sources', 'google-wearables']) {
    try { return await ghPages(`dataTypes/exercise/dataPoints:reconcile?${q}&dataSourceFamily=${encodeURIComponent('users/me/dataSourceFamilies/' + fam)}`); }
    catch (e) { if (e.status !== 400 && e.status !== 404) throw e; }
  }
  return ghPages(`dataTypes/exercise/dataPoints?${q}`);
}
const secs = d => d == null || d === '' ? null : parseFloat(d);           // "1234.5s"
const mins = d => d == null || d === '' ? null : Math.round(parseFloat(d) / 60);
const ymd = d => d && `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
const num = v => v == null || v === '' ? null : +v;
async function fitSync(force) {
  if (fitBusy || (!fit.refresh && !fit.calRefresh)) return;
  const { fitLast = 0, fitFrom: ff, fitV } = await store.get(['fitLast', 'fitFrom', 'fitV']);
  const fitFrom = fitV === 3 ? ff : null;      // a new version of what's fetched: fetch the whole history once more
  if (!force && fitV === 3 && Date.now() - fitLast < 3 * 3600e3) return;
  fitBusy = true;
  try {
    const todayK = dayKey(Date.now());
    let from = fitFrom;                      // first time: back to the monitor's first day (at most a year)
    if (!from) { const { days = [] } = await store.get('days'); from = days[0] || todayK; from = from < dayKey(Date.now() - 365 * 86400e3) ? dayKey(Date.now() - 365 * 86400e3) : from; }
    let healthMsg = 'Fitbit not connected', calMsg = '';
    if (fit.refresh) try {             // the Fitbit part; its failure no longer stops the calendar
    const got = new Map(), put = (day, key, val) => { if (day && day >= from) { const o = got.get(day) || got.set(day, {}).get(day); o[key] = val; } };
    // sleep: each session goes to the day it ended on; the main one is "the night", the rest are naps
    const sleeps = await ghPages(`dataTypes/sleep/dataPoints:reconcile?pageSize=25&dataSourceFamily=${encodeURIComponent('users/me/dataSourceFamilies/google-wearables')}&filter=${encodeURIComponent(`sleep.interval.civil_end_time >= "${from}"`)}`);
    const byDay = new Map();
    for (const p of sleeps) {
      const sl = p.sleep; if (!sl?.interval) continue;
      const start = Date.parse(sl.interval.startTime), end = Date.parse(sl.interval.endTime), sm = sl.summary || {};
      const st = Object.fromEntries((sm.stagesSummary || []).map(x => [String(x.type).toLowerCase(), num(x.minutes)]));
      const one = { start, end, main: !!sl.metadata?.main, type: sl.type, asleep: num(sm.minutesAsleep), awake: num(sm.minutesAwake),
        inBed: num(sm.minutesInSleepPeriod), toFallAsleep: num(sm.minutesToFallAsleep), stages: st,
        efficiency: num(sm.minutesAsleep) && num(sm.minutesInSleepPeriod) ? Math.round(num(sm.minutesAsleep) / num(sm.minutesInSleepPeriod) * 100) : null,
        detail: (sl.stages || []).map(x => [Date.parse(x.startTime), Date.parse(x.endTime), String(x.type).toLowerCase()]) };
      const d = dayKey(end); (byDay.get(d) || byDay.set(d, []).get(d)).push(one);
    }
    for (const [d, list] of byDay) {
      const night = list.find(x => x.main) || list.reduce((a, b) => (b.asleep || 0) > (a.asleep || 0) ? b : a);
      put(d, 'sleep', night);
      const naps = list.filter(x => x !== night);
      put(d, 'naps', naps.length ? naps.map(({ detail, ...x }) => x) : []);
    }
    // steps and active zone minutes: daily totals, 90 days per request
    await ghDailyRoll('steps', from, todayK, r => put(ymd(r.civilStartTime?.date), 'steps', num(r.steps?.countSum)));
    // active zone minutes: the documented records (1 per minute in fat burn, 2 in cardio or peak), added up per day
    let azmMsg = '';
    try {
      const az = new Map();
      for (const p of await ghIntervals('active-zone-minutes', 'active_zone_minutes', from)) {
        const x = p.activeZoneMinutes, iv = x?.interval; if (!x || !iv) continue;
        const t = iv.startTime ? Date.parse(iv.startTime) : NaN;
        const d = !isNaN(t) ? dayKey(t) : ymd(iv.civilStartTime?.date);
        const zone = String(x.heartRateZone || '').toLowerCase(), v = num(x.activeZoneMinutes) || 0;
        const o = az.get(d) || az.set(d, { azm: 0, zones: {} }).get(d);
        o.azm += v; if (zone) o.zones[zone] = (o.zones[zone] || 0) + v;
      }
      for (const [d, o] of az) { put(d, 'azm', o.azm); put(d, 'azmZones', o.zones); }
    } catch (e) { console.warn('active zone minutes', e); azmMsg = ` · active zone minutes failed: ${e.message}`; }
    // workouts, by the day they started
    const exByDay = new Map();
    let exs = [];
    try { exs = await ghExercise(from); } catch (e) { console.warn('workouts', e); }   // optional: never stops the rest
    for (const p of exs) {
      const x = p.exercise; if (!x?.interval) continue;
      const m = x.metricsSummary || {}, z = m.heartRateZoneDurations || {};
      const start = Date.parse(x.interval.startTime), end = Date.parse(x.interval.endTime);
      const act = secs(x.activeDuration);
      const one = { start, end, type: x.exerciseType || null, name: x.displayName || null, min: Math.round((act ?? (end - start) / 1000) / 60),
        kcal: m.caloriesKcal != null ? Math.round(m.caloriesKcal) : null, km: m.distanceMillimeters ? +(m.distanceMillimeters / 1e6).toFixed(2) : null,
        steps: num(m.steps), avgHr: num(m.averageHeartRateBeatsPerMinute), azm: num(m.activeZoneMinutes),
        zones: { light: mins(z.lightTime), moderate: mins(z.moderateTime), vigorous: mins(z.vigorousTime), peak: mins(z.peakTime) } };
      const d = dayKey(start); (exByDay.get(d) || exByDay.set(d, []).get(d)).push(one);
    }
    for (const [d, l] of exByDay) put(d, 'ex', l.sort((p, q) => p.start - q.start));
    for (const p of await ghDaily('daily-resting-heart-rate', 'daily_resting_heart_rate', from)) {
      const x = p.dailyRestingHeartRate; if (x) put(ymd(x.date), 'rhr', num(x.beatsPerMinute));
    }
    for (const p of await ghDaily('daily-heart-rate-variability', 'daily_heart_rate_variability', from)) {
      const x = p.dailyHeartRateVariability;
      if (x) put(ymd(x.date), 'hrv', { avg: num(x.averageHeartRateVariabilityMilliseconds), deepRmssd: num(x.deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds),
        nonRemHr: num(x.nonRemHeartRateBeatsPerMinute), entropy: num(x.entropy) });
    }
    for (const [day, vals] of got) {
      const rec = day === (await ensureToday()).day ? today : (histCache.get(day) || await loadDay(day));
      rec.fit = { ...(rec.fit || {}), ...vals, fetched: Date.now() };
      await saveDay(rec);
    }
    healthMsg = `Fitbit: ${got.size} day${got.size === 1 ? '' : 's'} updated at ${clock(Date.now())}${azmMsg}`;
    } catch (e) {
      healthMsg = e.reason === 'ACCOUNT_NOT_LINKED' ? 'Google says your account isn\'t linked yet: sign in to the Google Health app on your phone with this Google account, then press Fetch now.'
        : e.code === 'invalid_grant' ? 'The Fitbit sign-in has expired (in Testing mode Google ends it after 7 days). Press Connect again.'
        : /scope/i.test(e.message) ? 'Fitbit refused the old combined sign-in. Press Connect once more to get a Fitbit-only one.'
        : 'Fitbit fetch failed: ' + e.message;
      calMsg = null;
    }
    const ok = calMsg !== null;
    calMsg = await calSync(from, todayK);
    if (ok) await store.set({ fitLast: Date.now(), fitFrom: dayKey(Date.now() - 3 * 86400e3), fitV: 3 });
    fitShow(healthMsg + calMsg);
    renderHistory();
  } catch (e) {
    fitShow('Fetch failed: ' + e.message);
  } finally { fitBusy = false; }
}
// ---- calendar (primary Google Calendar): for each day, its timed events with only what matters here: start,
// end, how many other people, your answer, whether it has a video link, and whether it blocks time. Titles,
// descriptions and names are never fetched. Stored in the day record as `cal`, replaced whole on each fetch so
// moved or cancelled events don't linger.
async function calSync(from, todayK) {
  if (!fit.calRefresh) return ' · calendar not connected';
  try {
    const t0 = new Date(from + 'T00:00'), t1 = new Date(Date.parse(todayK + 'T00:00') + 2 * 86400e3);
    const fields = 'items(status,start,end,transparency,eventType,hangoutLink,attendees(self,responseStatus,resource),conferenceData(entryPoints(entryPointType))),nextPageToken';
    const items = [];
    let token = '';
    do {
      const q = new URLSearchParams({ timeMin: t0.toISOString(), timeMax: t1.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '2500', fields });
      if (token) q.set('pageToken', token);
      const r = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events?' + q, { headers: { Authorization: 'Bearer ' + await fitAccess(true) } });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { const e = new Error(j.error?.message || 'Calendar ' + r.status); e.status = r.status; throw e; }
      items.push(...(j.items || [])); token = j.nextPageToken;
    } while (token);
    const byDay = new Map();
    for (let d = from; d <= todayK; d = dayKey(Date.parse(d + 'T12:00') + 86400e3 + 5 * 3600e3)) byDay.set(d, []);
    for (const ev of items) {
      if (ev.status === 'cancelled' || !ev.start?.dateTime) continue;        // all-day events don't take time
      const me = (ev.attendees || []).find(a => a.self);
      const ent = { start: Date.parse(ev.start.dateTime), end: Date.parse(ev.end.dateTime),
        others: (ev.attendees || []).filter(a => !a.self && !a.resource).length, response: me?.responseStatus || 'organizer',
        video: !!(ev.hangoutLink || ev.conferenceData?.entryPoints?.some(x => x.entryPointType === 'video')),
        busy: ev.transparency !== 'transparent', kind: ev.eventType || 'default' };
      const d = dayKey(ent.start);
      if (byDay.has(d)) byDay.get(d).push(ent);
    }
    for (const [day, list] of byDay) {
      const rec = day === (await ensureToday()).day ? today : (histCache.get(day) || await loadDay(day));
      if (!list.length && !rec.cal && !rec.min.length) continue;          // don't create empty days
      rec.cal = list;
      await saveDay(rec);
    }
    return ` · calendar ✓`;
  } catch (e) {
    return e.code === 'invalid_grant' ? ' · calendar sign-in expired: press Connect calendar'
      : e.status === 403 ? ' · calendar refused: is the Google Calendar API enabled in your project?'
      : ` · calendar failed: ${e.message}`;
  }
}
// a meeting: someone else is in it and you didn't decline
const isMeeting = e => e.others > 0 && e.response !== 'declined' && e.kind !== 'workingLocation' && e.kind !== 'outOfOffice';
function dayCal(rec) {
  const cal = rec.cal;
  if (!cal?.length) return '';
  const meet = cal.filter(isMeeting);
  const minutes = new Set();
  for (const e of meet) for (let k = Math.floor(e.start / 60000); k < Math.ceil(e.end / 60000); k++) minutes.add(k);
  const hrs = rec.min.filter(m => minutes.has(m[0])).map(m => m[1]);
  const other = rec.min.filter(m => !minutes.has(m[0])).map(m => m[1]);
  if (!meet.length) return `<p class="note">Calendar: no meetings${cal.length ? ` (${cal.length} other event${cal.length > 1 ? 's' : ''})` : ''}</p>`;
  return `<p class="note">Calendar: ${meet.length} meeting${meet.length > 1 ? 's' : ''}, ${dur(minutes.size)}${meet.some(e => e.video) ? `, ${meet.filter(e => e.video).length} with video` : ''}${hrs.length ? ` · median heart rate ${Math.round(median(hrs))} bpm in meetings${other.length ? `, ${Math.round(median(other))} outside` : ''}` : ''}</p>`;
}

function fitShow(msg) {
  if (msg != null) fitStatus = msg;
  if (!$('fit-status')) return;
  $('fit-status').textContent = fitStatus || (fit.refresh ? 'Connected' : 'Not connected');
  $('fit-redirect').textContent = chrome.identity?.getRedirectURL?.() || '';
  $('fit-sync').hidden = $('fit-off').hidden = !fit.refresh && !fit.calRefresh;
  $('fit-cal').hidden = !fit.clientId || !!fit.calRefresh;
  $('fit-setup').open = !fit.refresh;
}
async function fitInit() {
  const { fitbitAuth } = await store.get('fitbitAuth');
  if (fitbitAuth) fit = { ...fit, ...fitbitAuth };
  $('fit-id').value = fit.clientId; $('fit-secret').value = fit.clientSecret;
  fitShow();
  $('fit-connect').addEventListener('click', () => fitConnect(false));
  $('fit-cal').addEventListener('click', () => fitConnect(true));
  $('fit-sync').addEventListener('click', () => fitSync(true));
  $('fit-off').addEventListener('click', async () => {
    for (const t of [fit.refresh, fit.calRefresh]) if (t) fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(t), { method: 'POST' }).catch(() => {});
    Object.assign(fit, { refresh: '', access: '', expires: 0, calRefresh: '', calAccess: '', calExpires: 0 }); await fitSave(); fitShow('Disconnected. The data already fetched stays.');
  });
  setTimeout(() => fitSync(), 20000);
  setInterval(() => fitSync(), 15 * 60 * 1000);
}
fitInit();

// ---- controls
for (const id of ['hrDelta', 'varPct']) {
  $(id).addEventListener('input', () => { settings[id] = +$(id).value; store.set({ settings }); guideBaseline(); render(baseline?.done ? current() : null); });
}
[0, 1, 2, 3].forEach(i => $('rp' + i).addEventListener('change', () => {
  const el = $('rp' + i), lo = i % 2 ? 0 : 1, v = Math.min(16, Math.max(lo, Math.round(+el.value * 2) / 2 || lo));
  el.value = v; settings.recoverPattern[i] = v; store.set({ settings });
}));
$('ci-on').addEventListener('change', () => { settings.checkin = $('ci-on').checked; store.set({ settings }); });
$('ci-away').addEventListener('change', () => {
  const v = Math.min(240, Math.max(10, Math.round(+$('ci-away').value) || 45));
  $('ci-away').value = v; settings.checkinAway = v; store.set({ settings });
});
$('export').addEventListener('click', exportAll);
$('connect').addEventListener('click', connect);
$('pause').addEventListener('click', async () => {
  // free the band for the phone or tablet; the monitor picks it up again afterwards
  if (Date.now() < pausedUntil) { pausedUntil = 0; stopped = false; render(); onDisconnect(); return; }
  pausedUntil = Date.now() + PAUSE;
  try { device.gatt.disconnect(); } catch (e) {}
});
$('rebase').addEventListener('click', () => startBaseline('manual'));
$('test').addEventListener('click', () => chrome.notifications.create('suggest-test', {
  type: 'basic', iconUrl: 'icon-128.png', title: 'A few minutes to settle?',
  message: 'This is a test. Clicking it starts a recovery in this tab.',
  buttons: [{ title: 'Start recovery' }, { title: 'Not now (1 h)' }], requireInteraction: true,
}, () => setTimeout(() => chrome.notifications.clear('suggest-test'), 10000)));

// ---- journal and check-in: the card at the top is always open for a note and three optional ratings. At the
// start of a computer session (Chrome starting, or back after a long time away) it asks, with a short notification;
// an untouched ask is put away after half an hour and kept as skipped. What you've typed is kept across reloads.
const CHECKIN_Q = [['tension', 'Tension', 'calm', 'tense'], ['energy', 'Energy', 'drained', 'energetic'], ['mood', 'Mood', 'low', 'good']];
let checkin = null;                  // a session check-in waiting for an answer: { t, reason }
let draft = { note: '' };            // what's in the card now: ratings and note
let draftTimer = 0;
const draftSave = () => { clearTimeout(draftTimer); draftTimer = setTimeout(() => store.set({ journalDraft: draft }), 400); };
const touched = () => CHECKIN_Q.some(([k]) => draft[k] != null) || !!draft.note.trim();
const esc = x => String(x).replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
async function offerCheckin(reason) {
  if (checkin || !settings.checkin) return;
  checkin = { t: Date.now(), reason };
  await chrome.storage.session.set({ checkin });
  renderCheckin();
  chrome.notifications.create('checkin', { type: 'basic', iconUrl: 'icon-128.png', title: 'Quick check-in?',
    message: 'A few taps on how you\'re starting this session. It\'s waiting in the Monitor tab.', silent: true }, () => setTimeout(() => chrome.notifications.clear('checkin'), 10000));
}
async function endCheckin() {
  checkin = null;
  await chrome.storage.session.remove('checkin');
  chrome.notifications.clear('checkin');
}
async function saveEntry() {
  if (!touched()) return;
  const rec = await ensureToday(), now = Date.now();
  const hrs = samples.filter(x => x.t >= now - HR_WIN).map(x => x.bpm);
  const entry = { t: checkin?.t ?? now, reason: checkin?.reason ?? 'journal', answered: now,
    tension: draft.tension ?? null, energy: draft.energy ?? null, mood: draft.mood ?? null, hr: hrs.length ? Math.round(mean(hrs)) : null };
  const note = draft.note.trim();
  if (note) entry.note = note;
  (rec.checkins ||= []).push(entry);
  await saveDay(rec);
  if (checkin) await endCheckin();
  draft = { note: '' }; clearTimeout(draftTimer); await store.set({ journalDraft: draft });
  $('ci-note').value = ''; noteSize();
  renderCheckin(); renderHistory();
}
async function skipCheckin() {
  if (!checkin) return;
  const rec = await ensureToday();
  (rec.checkins ||= []).push({ t: checkin.t, reason: checkin.reason, skipped: true });
  await saveDay(rec);
  await endCheckin();
  renderCheckin(); renderHistory();
}
function renderCheckin() {
  $('ci-title').textContent = checkin ? 'How are you starting?' : 'Journal';
  $('ci-hint').textContent = checkin ? 'a few taps, then carry on' : 'how you are, and anything that might matter';
  $('checkin').classList.toggle('asking', !!checkin);
  $('ci-skip').hidden = !checkin;
  $('ci-qs').innerHTML = CHECKIN_Q.map(([key, label, lo, hi]) => `<div class="ci-q"><span class="k">${label}</span><span class="ci-lo">${lo}</span>
    ${[1, 2, 3, 4, 5].map(v => `<button type="button" data-q="${key}" data-v="${v}" class="${draft[key] === v ? 'on' : ''}">${v}</button>`).join('')}<span class="ci-hi">${hi}</span></div>`).join('');
  $('ci-save').disabled = !touched();
}
// the note grows with what you write (up to a point, then it scrolls); it can also be dragged taller
function noteSize() {
  const el = $('ci-note');
  if (!el.style) return;
  el.style.height = 'auto';
  el.style.height = Math.min(Math.max(el.scrollHeight + 2, 0), 480) + 'px';
}
$('ci-qs').addEventListener('click', e => {
  const b = e.target.closest('button[data-q]');
  if (!b) return;
  draft[b.dataset.q] = draft[b.dataset.q] === +b.dataset.v ? undefined : +b.dataset.v;   // tap again to clear
  draftSave(); renderCheckin();
});
$('ci-note').addEventListener('input', () => { draft.note = $('ci-note').value; draftSave(); noteSize(); $('ci-save').disabled = !touched(); });
$('ci-note').addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveEntry(); } });
$('ci-save').addEventListener('click', saveEntry);
$('ci-skip').addEventListener('click', skipCheckin);
setInterval(() => { if (checkin && !touched() && Date.now() - checkin.t > CHECKIN_WAIT) skipCheckin(); }, 60000);
function dayJournal(rec) {
  const list = (rec.checkins || []).slice().sort((a, b) => (a.answered || a.t) - (b.answered || b.t));
  if (!list.length) return '';
  return `<div class="journal">${list.map(c => {
    if (c.skipped) return `<div class="j">${clock(c.t)} · check-in skipped</div>`;
    const bits = CHECKIN_Q.filter(([k]) => c[k] != null).map(([k, l]) => `${l.toLowerCase()} ${c[k]}`);
    if (c.hr) bits.push(`${c.hr} bpm`);
    if (c.reason !== 'journal') bits.push('start of session');
    return `<div class="j">${clock(c.answered || c.t)}${bits.length ? ' · ' + bits.join(' · ') : ''}${c.note ? `<div class="jn">${esc(c.note)}</div>` : ''}</div>`;
  }).join('')}</div>`;
}

// ---- start
(async () => {
  const s = await store.get(['settings', 'baseline']);
  // chrome.storage.session is cleared whenever Chrome restarts, so it tells a fresh start from a tab reload
  const { running } = await chrome.storage.session.get('running');
  await chrome.storage.session.set({ running: true });
  if (s.settings) settings = { ...settings, ...s.settings };
  $('hrDelta').value = settings.hrDelta; $('varPct').value = settings.varPct;
  settings.recoverPattern.forEach((v, i) => { $('rp' + i).value = v; });
  today = await loadDay(dayKey(Date.now()));
  if (today.min.length) lastData = (today.min[today.min.length - 1][0] + 1) * 60000;
  // a fresh Chrome start (or none yet) means a fresh baseline; a reload of this tab keeps the current one
  if (!running || !s.baseline) await startBaseline(running ? 'first' : 'chrome start'); else baseline = s.baseline;
  $('ci-on').checked = settings.checkin; $('ci-away').value = settings.checkinAway;
  ({ checkin = null } = await chrome.storage.session.get('checkin'));
  const { journalDraft } = await store.get('journalDraft');
  if (journalDraft) { draft = { note: '', ...journalDraft }; $('ci-note').value = draft.note; }
  renderCheckin(); noteSize();
  if (!running) offerCheckin('chrome start');
  // are you at the computer? (no new-day baseline and no notifications while away or locked)
  chrome.idle.setDetectionInterval(IDLE_S);
  chrome.idle.onStateChanged.addListener(onIdleState);
  const st0 = await chrome.idle.queryState(IDLE_S);
  userActive = st0 === 'active';
  if (!userActive) awaySince = Date.now() - IDLE_S * 1000;
  // the background worker reports what happened to a suggestion
  chrome.runtime.onMessage.addListener(async msg => {
    if (!msg?.alert) return;
    const rec = await ensureToday(), a = rec.alerts.find(x => x.t === msg.alert);
    if (a) { a[msg.what] = true; await saveDay(rec); render(); renderHistory(); }
  });
  // don't let Chrome's memory saver put this tab to sleep
  chrome.tabs.getCurrent(tab => tab && chrome.tabs.update(tab.id, { autoDiscardable: false }));
  checkGuideRequest();
  if (!navigator.bluetooth) { status('This Chrome has no Web Bluetooth'); $('connect').disabled = true; }
  else autoReconnect();
  render();
  initHistory().then(vmBackfill);
  setInterval(() => { const cur = baseline?.done && connected ? current() : null; checkBaseline(cur); render(cur); }, 15000);
})();

// ---- history dashboard: daily baselines over time, and any single day minute by minute
const histCache = new Map();
let range = 30, selDay = null;
const median = a => { if (!a.length) return null; const b = [...a].sort((x, y) => x - y), m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
const dur = mins => mins >= 60 ? `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, '0')}m` : `${mins}m`;
const svgText = (x, y, a, s, c = 'rgba(228,236,230,0.5)') => `<text x="${x}" y="${y}" text-anchor="${a}" fill="${c}" font-size="10" font-family="ui-monospace, monospace">${s}</text>`;
const dayLabel = (day, long) => new Date(day + 'T12:00').toLocaleDateString([], long ? { weekday: 'long', day: 'numeric', month: 'long' } : { day: 'numeric', month: 'short' });

async function initHistory() {
  const { days = [] } = await store.get('days');
  if (days.length) {
    const got = await store.get(days.map(d => 'd:' + d));
    for (const k in got) histCache.set(got[k].day, got[k]);
  }
  document.querySelectorAll('[data-range]').forEach(b => b.addEventListener('click', () => { range = +b.dataset.range; renderHistory(); }));
  document.querySelectorAll('[data-irange]').forEach(b => b.addEventListener('click', () => { range = +b.dataset.irange; renderHistory(); }));
  $('csv').addEventListener('click', downloadCSV);
  $('hist-rows').addEventListener('click', e => { const tr = e.target.closest('tr[data-day]'); if (tr) { selDay = tr.dataset.day; renderHistory(); $('day').scrollIntoView({ behavior: 'smooth' }); } });
  const step = dir => { const days = inRange(), i = days.indexOf(selDay) + dir; if (days[i]) { selDay = days[i]; renderHistory(); } };
  $('day-prev').addEventListener('click', () => step(-1));
  $('day-next').addEventListener('click', () => step(1));
  // the section menu: the one you're looking at is lit
  const links = [...document.querySelectorAll('#nav a')];
  const lit = () => {
    let cur = links[0];
    const atEnd = innerHeight + scrollY >= document.documentElement.scrollHeight - 4;
    for (const a of links) { const el = document.querySelector(a.getAttribute('href')); if (el && !el.hidden && el.getBoundingClientRect().top < 140) cur = a; }
    if (atEnd) cur = links[links.length - 1];
    links.forEach(a => a.classList.toggle('on', a === cur));
  };
  addEventListener('scroll', lit, { passive: true }); lit();
  renderHistory();
}

// the baseline that applied at minute k: the latest one finished by then (the day's first, before any)
function baseAt(rec, k) {
  let b = rec.bases[0] || null;
  for (const x of rec.bases) if (x.end <= k * 60000) b = x;
  return b;
}
function daySummary(rec) {
  const base = rec.bases[0] || null;     // the day's first baseline is its reference in the trend
  return {
    day: rec.day, base, med: median(rec.min.map(m => m[1])), mins: rec.min.length,
    over: base == null ? null : rec.min.filter(m => m[1] >= baseAt(rec, m[0]).hr + settings.hrDelta).length,
    alerts: rec.alerts.length, opened: rec.alerts.filter(a => a.opened).length,
    sleep: rec.fit?.sleep?.asleep ?? null, rhr: rec.fit?.rhr ?? null, steps: rec.fit?.steps ?? null,
  };
}

function inRange() {
  if (today) histCache.set(today.day, today);
  const cutoff = dayKey(Date.now() - (range - 1) * 86400e3);
  return [...histCache.keys()].sort().filter(d => {
    const r = histCache.get(d);
    return d >= cutoff && (r.min.length || r.bases.length || r.alerts.length || r.act?.length || r.aw?.length || r.fit || r.cal?.length || r.checkins?.length);
  });
}

function renderHistory() {
  if (!$('hist-rows')) return;
  const days = inRange(), sums = days.map(d => daySummary(histCache.get(d)));
  document.querySelectorAll('[data-range]').forEach(b => b.classList.toggle('on', +b.dataset.range === range));
  document.querySelectorAll('[data-irange]').forEach(b => b.classList.toggle('on', +b.dataset.irange === range));
  $('hist-empty').hidden = $('day-empty').hidden = days.length > 0;
  $('hist-body').hidden = $('day-body').hidden = !days.length;
  renderRecoveries();
  renderInsights();
  $('fit-charts').innerHTML = fitCharts();
  if (!days.length) return;

  $('trend').innerHTML = trendSVG(sums);
  const unit = k => k === 'rmssd' ? 'ms' : 'bpm';
  $('hist-rows').innerHTML = sums.slice().reverse().map(s => `<tr data-day="${s.day}" class="${s.day === selDay ? 'sel' : ''}">
    <td>${dayLabel(s.day)}</td>
    <td>${s.base ? Math.round(s.base.hr) + ' bpm' : '—'}</td>
    <td>${s.base?.v != null ? s.base.v.toFixed(1) + ' ' + unit(s.base.kind) : '—'}</td>
    <td>${s.med != null ? Math.round(s.med) + ' bpm' : '—'}</td>
    <td>${s.mins ? dur(s.mins) : '—'}</td>
    <td>${s.over == null ? '—' : s.over ? dur(s.over) : '0'}</td>
    <td>${s.alerts ? `${s.alerts}${s.opened ? ` · ${s.opened} opened` : ''}` : '—'}</td>
    <td>${s.sleep != null ? dur(s.sleep) : '—'}</td><td>${s.rhr != null ? s.rhr + ' bpm' : '—'}</td><td>${s.steps != null ? s.steps.toLocaleString() : '—'}</td></tr>`).join('');

  if (!selDay || !histCache.has(selDay)) selDay = days[days.length - 1];
  const rec = histCache.get(selDay);
  $('day-title').textContent = dayLabel(selDay, true);
  $('day-chart').innerHTML = dayDetailSVG(rec) || '<p class="note">No heart-rate data on this day.</p>';
  $('day-act').innerHTML = dayAlerts(rec) + dayJournal(rec) + daySessions(rec) + dayFit(rec) + dayCal(rec) + dayWriting(rec) + dayActivity(rec);
  document.querySelectorAll('#hist-rows tr').forEach(tr => tr.classList.toggle('sel', tr.dataset.day === selDay));
  const at = days.indexOf(selDay);
  $('day-prev').disabled = at <= 0; $('day-next').disabled = at < 0 || at >= days.length - 1;
}

// each day: its baseline (glow) and its median heart rate while you were at the computer (ember)
function trendSVG(sums) {
  const W = 600, H = 150, pl = 30, pr = 8, pt = 10, pb = 20;
  const vals = sums.flatMap(s => [s.base?.hr, s.med, s.rhr]).filter(v => v != null);
  if (!vals.length) return '';
  const lo = Math.floor(Math.min(...vals) - 3), hi = Math.ceil(Math.max(...vals) + 3);
  const n = range, first = Date.parse(dayKey(Date.now() - (range - 1) * 86400e3) + 'T12:00');
  const X = day => pl + ((Date.parse(day + 'T12:00') - first) / 86400e3 + 0.5) / n * (W - pl - pr);
  const Y = v => pt + (1 - (v - lo) / (hi - lo)) * (H - pt - pb);
  const series = (get, color, dash) => {
    const pts = sums.filter(s => get(s) != null).map(s => [X(s.day), Y(get(s))]);
    const line = pts.length > 1 ? `<path d="${pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('')}" fill="none" stroke="${color}" stroke-width="1.3" ${dash ? 'stroke-dasharray="3 3"' : ''} opacity="0.8"/>` : '';
    return line + pts.map(p => `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="2.6" fill="${color}"/>`).join('');
  };
  const ticks = [sums[0].day, sums[sums.length - 1].day].filter((d, i, a) => a.indexOf(d) === i);
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Daily baseline and median heart rate">
    <line x1="${pl}" x2="${W - pr}" y1="${Y(hi)}" y2="${Y(hi)}" stroke="rgba(228,236,230,0.08)"/>
    <line x1="${pl}" x2="${W - pr}" y1="${Y(lo)}" y2="${Y(lo)}" stroke="rgba(228,236,230,0.08)"/>
    ${svgText(pl - 5, Y(hi) + 4, 'end', hi)}${svgText(pl - 5, Y(lo) + 4, 'end', lo)}
    ${ticks.map(d => svgText(X(d), H - 5, 'middle', dayLabel(d))).join('')}
    ${series(s => s.rhr, 'rgba(228,236,230,0.6)', true)}${series(s => s.med, '#e8a08f', true)}${series(s => s.base?.hr, '#9fd4c4')}
  </svg>`;
}

// one day minute by minute, with its baseline, the alert line and the suggestions
function dayDetailSVG(rec) {
  if (!rec || rec.min.length < 2) return '';
  const W = 600, H = 170, pl = 30, pr = 8, pt = 14, pb = 20;
  const base = rec.bases[0];
  const t0 = rec.min[0][0], t1 = Math.max(rec.min[rec.min.length - 1][0], t0 + 30);
  const vals = rec.min.map(m => m[1]).concat(rec.bases.flatMap(b => [b.hr, b.hr + settings.hrDelta]));
  const lo = Math.floor(Math.min(...vals) - 3), hi = Math.ceil(Math.max(...vals) + 3);
  const X = k => pl + (k - t0) / (t1 - t0) * (W - pl - pr), Y = v => pt + (1 - (v - lo) / (hi - lo)) * (H - pt - pb);
  let d = '', prev = null;
  for (const [k, v] of rec.min) { d += `${prev != null && k - prev <= 3 ? 'L' : 'M'}${X(k).toFixed(1)},${Y(v).toFixed(1)}`; prev = k; }   // gaps stay gaps
  // each baseline holds from the moment it was set until the next one (the first also covers the time before it)
  const clampX = k => Math.min(W - pr, Math.max(pl, X(k)));
  const steps = (off, stroke, dash) => rec.bases.map((b, i) => {
    const a = i ? clampX(b.end / 60000) : pl, z = i < rec.bases.length - 1 ? clampX(rec.bases[i + 1].end / 60000) : W - pr;
    return z > a ? `<line x1="${a.toFixed(1)}" x2="${z.toFixed(1)}" y1="${Y(b.hr + off)}" y2="${Y(b.hr + off)}" stroke="${stroke}" stroke-dasharray="${dash}"/>` : '';
  }).join('');
  const last = rec.bases[rec.bases.length - 1];
  const ref = base ? `${steps(0, 'rgba(159,212,196,0.5)', '2 4')}${steps(settings.hrDelta, 'rgba(232,160,143,0.45)', '5 4')}
    ${svgText(W - pr, Y(last.hr) - 4, 'end', 'baseline', 'rgba(159,212,196,0.7)')}${svgText(W - pr, Y(last.hr + settings.hrDelta) - 4, 'end', 'alert', 'rgba(232,160,143,0.7)')}` : '';
  const shade = (rec.guides || []).map(([a, z]) => {
    const x0 = Math.max(pl, X(a / 60000)), x1 = Math.min(W - pr, X(z / 60000));
    return x1 > x0 ? `<rect x="${x0.toFixed(1)}" y="${pt}" width="${(x1 - x0).toFixed(1)}" height="${H - pt - pb}" fill="rgba(159,212,196,0.08)"><title>Breathing ${clock(a)} to ${clock(z)}</title></rect>` : '';
  }).join('');
  const marks = rec.alerts.map(a => {
    const x = X(a.t / 60000);
    return `<path d="M${(x - 4).toFixed(1)},${pt - 10} L${(x + 4).toFixed(1)},${pt - 10} L${x.toFixed(1)},${pt - 3} Z" fill="${a.opened ? '#e8a08f' : 'none'}" stroke="#e8a08f"><title>${clock(a.t)} · ${a.why}</title></path>`;
  }).join('');
  const hourTicks = [];
  for (let h = Math.ceil(t0 / 60) * 60; h <= t1; h += (t1 - t0 > 360 ? 120 : 60)) hourTicks.push(svgText(X(h), H - 5, 'middle', clock(h * 60000)));
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Heart rate through the day">
    ${svgText(pl - 5, Y(hi) + 4, 'end', hi)}${svgText(pl - 5, Y(lo) + 4, 'end', lo)}
    ${shade}${hourTicks.join('')}${ref}${marks}
    <path d="${d}" fill="none" stroke="#e8a08f" stroke-width="1.2" stroke-linejoin="round"/></svg>`;
}

// the night before and the day, from Fitbit
function dayFit(rec) {
  const f = rec.fit;
  if (!f) return '';
  const bits = [], sl = f.sleep;
  if (sl?.asleep != null) {
    const st = sl.stages || {}, part = (k, l) => st[k] != null ? `${l} ${dur(st[k])}` : '';
    bits.push(`Slept ${dur(sl.asleep)} (${clock(sl.start)}–${clock(sl.end)}${sl.efficiency != null ? `, ${sl.efficiency}% of the time in bed` : ''})${[part('deep', 'deep'), part('rem', 'REM'), part('awake', 'awake')].filter(Boolean).map(x => ' · ' + x).join('')}`);
  }
  if (f.naps?.length) bits.push(`${f.naps.length} nap${f.naps.length > 1 ? 's' : ''} (${dur(f.naps.reduce((n, x) => n + (x.asleep || 0), 0))})`);
  if (f.rhr != null) bits.push(`resting heart rate ${f.rhr} bpm`);
  if (f.hrv?.avg != null) bits.push(`HRV ${Math.round(f.hrv.avg)} ms`);
  if (f.steps != null) bits.push(`${f.steps.toLocaleString()} steps`);
  if (f.azm != null) bits.push(`${f.azm} active zone minutes${f.azmZones && Object.keys(f.azmZones).length ? ` (${['fat_burn', 'cardio', 'peak'].filter(z => f.azmZones[z]).map(z => `${z.replace('_', ' ')} ${f.azmZones[z]}`).join(', ')})` : ''}`);
  const ex = (f.ex || []).map(e => `${clock(e.start)} ${esc(exName(e))} ${dur(e.min)}${e.km ? `, ${e.km} km` : ''}${e.avgHr ? `, ${e.avgHr} bpm average` : ''}${e.kcal ? `, ${e.kcal} kcal` : ''}`);
  return (bits.length ? `<p class="note">Fitbit: ${bits.join(' · ')}</p>` : '') + (ex.length ? `<p class="note">Workouts: ${ex.join(' · ')}</p>` : '');
}

const exName = e => e.name || (e.type ? e.type[0] + e.type.slice(1).toLowerCase().replace(/_/g, ' ') : 'Workout');
// every day of the History range, oldest first
function rangeDays() {
  const out = [];
  for (let i = range - 1; i >= 0; i--) out.push(dayKey(Date.now() - i * 86400e3));
  return out;
}
const STAGE = { deep: ['#9fd4c4', 'deep'], light: ['rgba(159,212,196,0.42)', 'light'], rem: ['#b7a8dc', 'REM'], awake: ['#e8a08f', 'awake'] };
function fitCharts() {
  let days = rangeDays(), fits = days.map(d => histCache.get(d)?.fit || null);
  // start at the first day with Fitbit data (showing at least a week), so a short history isn't squeezed to one side
  const first = fits.findIndex(Boolean), cut = Math.max(0, Math.min(first, days.length - 7));
  if (first > 0) { days = days.slice(cut); fits = fits.slice(cut); }
  if (!fits.some(Boolean)) return `<p class="note">${fit.refresh ? 'No Fitbit data in this range yet.' : 'Connect Fitbit below to see sleep and activity here.'}</p>`;
  const asleep = fits.map(f => f?.sleep?.asleep).filter(v => v != null), steps = fits.map(f => f?.steps).filter(v => v != null);
  const workouts = fits.reduce((n, f) => n + (f?.ex?.length || 0), 0);
  return `<div class="charttitle">Sleep${asleep.length ? ` · typical night ${dur(Math.round(median(asleep)))} asleep` : ''}</div>${sleepSVG(days, fits)}
    <div class="legend">${Object.values(STAGE).map(([c, l]) => `<span><i style="background:${c};height:8px;width:8px"></i>${l}</span>`).join('')}<span>bars run from falling asleep (top) to waking</span></div>
    <div class="charttitle">Activity${steps.length ? ` · typical day ${Math.round(median(steps)).toLocaleString()} steps` : ''}${workouts ? ` · ${workouts} workout${workouts > 1 ? 's' : ''}` : ''}</div>${activitySVG(days, fits)}
    <div class="legend"><span><i style="background:rgba(228,236,230,0.4);height:8px;width:8px"></i>steps</span><span><i style="background:#9fd4c4;height:8px;width:8px"></i>${fits.some(f => f?.azm != null) ? 'active zone minutes' : 'workout minutes'}</span><span><i style="background:#e8a08f;height:8px;width:8px;border-radius:50%"></i>workout</span></div>`;
}
// each night as a bar on the clock, coloured by sleep stage, with the hours asleep below. The clock window fits
// the nights shown (an hour either side, whole even hours, at least 12 hours), so late nights and late mornings fit.
function sleepSVG(days, fits) {
  const W = 600, H = 210, pl = 38, pr = 8, pt = 8, pb = 30, n = days.length;
  const cw = (W - pl - pr) / n, bw = Math.max(2, Math.min(18, cw * 0.62));
  // minutes from 20:00 the evening before each day
  const rel = (d, t) => (t - (Date.parse(d + 'T00:00') - 4 * 3600e3)) / 60000;
  const ms = days.flatMap((d, i) => { const sl = fits[i]?.sleep; return sl?.start ? [rel(d, sl.start), rel(d, sl.end)] : []; });
  let lo = ms.length ? Math.floor((Math.min(...ms) - 60) / 120) * 120 : 0, hi = ms.length ? Math.ceil((Math.max(...ms) + 60) / 120) * 120 : 16 * 60;
  if (hi - lo < 12 * 60) { const mid = (lo + hi) / 2; lo = Math.floor((mid - 6 * 60) / 120) * 120; hi = lo + 12 * 60; }
  const span = hi - lo;
  const Y = m => pt + Math.min(span, Math.max(0, m - lo)) / span * (H - pt - pb);
  const grid = [], bars = [], every = span > 16 * 60 ? 240 : 120;
  for (let m = lo; m <= hi; m += 60) {
    const y = Y(m), lab = (m - lo) % every === 0;
    grid.push(`<line x1="${pl}" x2="${W - pr}" y1="${y}" y2="${y}" stroke="rgba(228,236,230,${lab ? 0.08 : 0.035})"/>`);
    if (lab) grid.push(svgText(pl - 5, y + 3, 'end', `${String(((20 * 60 + m) / 60 % 24 + 24) % 24).padStart(2, '0')}:00`));
  }
  const avg = [];
  days.forEach((d, i) => {
    const sl = fits[i]?.sleep; if (!sl?.start) return;
    const x = pl + i * cw + (cw - bw) / 2, M = t => rel(d, t);
    const st = sl.stages || {}, tip = `${dayLabel(d, true)}: ${sl.asleep != null ? dur(sl.asleep) + ' asleep, ' : ''}${clock(sl.start)}–${clock(sl.end)}${['deep', 'rem', 'light', 'awake'].filter(k => st[k] != null).map(k => `, ${STAGE[k][1]} ${dur(st[k])}`).join('')}`;
    const segs = sl.detail?.length ? sl.detail : [[sl.start, sl.end, 'light']];
    bars.push(`<g><title>${tip}</title>${segs.map(([a, z, k]) => {
      const y0 = Y(M(a)), y1 = Y(M(z));
      return y1 > y0 ? `<rect x="${x.toFixed(1)}" y="${y0.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(0.6, y1 - y0).toFixed(1)}" fill="${(STAGE[k] || STAGE.light)[0]}"/>` : '';
    }).join('')}</g>`);
    if (sl.asleep != null) { avg.push(sl.asleep); if (n <= 31) bars.push(svgText(x + bw / 2, H - pb + 12, 'middle', (sl.asleep / 60).toFixed(n <= 14 ? 1 : 0))); }
  });
  const ticks = [0, n - 1].map(i => svgText(pl + i * cw + cw / 2, H - 4, 'middle', dayLabel(days[i])));
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Sleep each night">${grid.join('')}${bars.join('')}${ticks.join('')}</svg>`;
}
// steps per day above; active zone minutes (or workout minutes) below, with a dot for each workout
function activitySVG(days, fits) {
  const W = 600, H = 190, pl = 38, pr = 8, n = days.length, cw = (W - pl - pr) / n, bw = Math.max(2, Math.min(18, cw * 0.62));
  const top = [8, 88], bot = [104, 164];
  const steps = fits.map(f => f?.steps ?? null), useAzm = fits.some(f => f?.azm != null);
  const act = fits.map(f => f ? (useAzm ? f.azm : (f.ex || []).reduce((s, e) => s + (e.min || 0), 0) || null) ?? null : null);
  const nice = v => { const p = 10 ** Math.floor(Math.log10(v)); return Math.ceil(v / p) * p; };
  const sMax = nice(Math.max(1000, ...steps.filter(v => v != null))), aMax = nice(Math.max(10, ...act.filter(v => v != null)));
  const out = [];
  for (const [[y0, y1], max, lab] of [[top, sMax, v => v >= 1000 ? (v / 1000) + 'k' : v], [bot, aMax, v => v + ' min']]) {
    out.push(`<line x1="${pl}" x2="${W - pr}" y1="${y0}" y2="${y0}" stroke="rgba(228,236,230,0.06)"/><line x1="${pl}" x2="${W - pr}" y1="${y1}" y2="${y1}" stroke="rgba(228,236,230,0.1)"/>`);
    out.push(svgText(pl - 5, y0 + 8, 'end', lab(max)));
  }
  days.forEach((d, i) => {
    const x = pl + i * cw + (cw - bw) / 2, f = fits[i];
    if (steps[i] != null) { const h = steps[i] / sMax * (top[1] - top[0]); out.push(`<rect x="${x.toFixed(1)}" y="${(top[1] - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" fill="rgba(228,236,230,0.32)"><title>${dayLabel(d, true)}: ${steps[i].toLocaleString()} steps</title></rect>`); }
    if (act[i] != null) { const h = act[i] / aMax * (bot[1] - bot[0]); out.push(`<rect x="${x.toFixed(1)}" y="${(bot[1] - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" fill="#9fd4c4" opacity="0.85"><title>${dayLabel(d, true)}: ${act[i]} ${useAzm ? 'active zone minutes' : 'workout minutes'}</title></rect>`); }
    (f?.ex || []).forEach((e, j) => out.push(`<circle cx="${(x + bw / 2).toFixed(1)}" cy="${(bot[1] + 7 + j * 6).toFixed(1)}" r="2.4" fill="#e8a08f"><title>${dayLabel(d)} ${clock(e.start)}: ${esc(exName(e))}, ${dur(e.min)}${e.km ? `, ${e.km} km` : ''}${e.avgHr ? `, ${e.avgHr} bpm average` : ''}</title></circle>`));
  });
  out.push(...[0, n - 1].map(i => svgText(pl + i * cw + cw / 2, H - 4, 'middle', dayLabel(days[i]))));
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Steps and activity each day">${out.join('')}</svg>`;
}

// the day's time by site, with the median heart rate in the minutes spent mostly on each
const topSite = a => { let best = null, max = 0; for (const [s, v] of Object.entries(a.sites)) if (v > max) { max = v; best = s; } return max >= 30 ? best : null; };
const topApp = row => { let best = null, max = 0; for (const [a, v] of Object.entries(row)) if (v > max) { max = v; best = a; } return max >= 30 ? best : null; };
function dayPrograms(rec) {
  const aw = rec.aw || [];
  if (!aw.length) return '';
  const hr = new Map(rec.min.map(m => [m[0], m[1]])), apps = new Map();
  for (const [k, row] of aw) {
    for (const [a, v] of Object.entries(row)) { const e = apps.get(a) || { sec: 0, hrs: [] }; e.sec += v; apps.set(a, e); }
    const top = topApp(row);
    if (top && hr.has(k)) apps.get(top).hrs.push(hr.get(k));
  }
  const rows = [...apps].filter(([, e]) => e.sec >= 60).sort((a, b) => b[1].sec - a[1].sec).slice(0, 12)
    .map(([a, e]) => `<tr><td>${a.replace(/[<>&]/g, '')}</td><td>${dur(Math.round(e.sec / 60))}</td><td>${e.hrs.length ? Math.round(median(e.hrs)) + ' bpm' : '—'}</td></tr>`).join('');
  return rows ? `<div class="tablewrap"><table><thead><tr><th>Program</th><th>Time</th><th>Median heart rate</th></tr></thead><tbody>${rows}</tbody></table></div>` : '';
}
function dayActivity(rec) {
  const act = rec.act || [];
  if (!act.length) return dayPrograms(rec);
  const hr = new Map(rec.min.map(m => [m[0], m[1]]));
  const tot = { active: 0, chrome: 0, other: 0, audio: 0, call: 0, tabs: 0, apps: 0 }, sites = new Map();
  for (const a of act) {
    for (const key in tot) tot[key] += a[key] || 0;
    for (const [s, v] of Object.entries(a.sites)) { const e = sites.get(s) || { sec: 0, hrs: [] }; e.sec += v; sites.set(s, e); }
    const top = topSite(a);
    if (top && hr.has(a.k)) sites.get(top).hrs.push(hr.get(a.k));
  }
  const m = sec => dur(Math.round(sec / 60));
  const hours = tot.active / 3600;
  const rows = [...sites].filter(([, e]) => e.sec >= 60).sort((a, b) => b[1].sec - a[1].sec).slice(0, 12)
    .map(([s, e]) => `<tr><td>${s.replace(/[<>&]/g, '')}</td><td>${m(e.sec)}</td><td>${e.hrs.length ? Math.round(median(e.hrs)) + ' bpm' : '—'}</td></tr>`).join('');
  const kinds = { typing: [], scrolling: [] }, kindMin = { typing: 0, scrolling: 0 };
  for (const a of act) { const kd = minuteKind(a); if (kd) { kindMin[kd]++; if (hr.has(a.k)) kinds[kd].push(hr.get(a.k)); } }
  const kindLine = kindMin.typing + kindMin.scrolling
    ? `<p class="note">Typing ${dur(kindMin.typing)}${kinds.typing.length ? ` (median ${Math.round(median(kinds.typing))} bpm)` : ''} · scrolling or reading ${dur(kindMin.scrolling)}${kinds.scrolling.length ? ` (median ${Math.round(median(kinds.scrolling))} bpm)` : ''}, in web pages</p>` : '';
  return `${kindLine}<p class="note">Active ${m(tot.active)} · in Chrome ${m(tot.chrome)} · other programs ${m(tot.other)}${tot.call >= 60 ? ` · calls ${m(tot.call)}` : ''}${tot.audio >= 60 ? ` · sound playing ${m(tot.audio)}` : ''}${hours >= 0.25 ? ` · ${Math.round(tot.tabs / hours)} tab switches and ${Math.round(tot.apps / hours)} switches in or out of Chrome an hour` : ''}</p>
    ${dayPrograms(rec)}
    ${rows ? `<div class="tablewrap"><table><thead><tr><th>Site</th><th>Time</th><th>Median heart rate</th></tr></thead><tbody>${rows}</tbody></table></div>` : ''}`;
}

// recoveries: by pattern (how long until back in range), and the latest ones
const mmss = sec => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`;
function renderRecoveries() {
  const all = [...histCache.values()].flatMap(d => d.recoveries || []).sort((a, b) => b.start - a.start);
  $('rec-empty').hidden = !!all.length; $('rec-body').hidden = !all.length;
  if (!all.length) return;
  const pat = p => `${p[0]}·${p[1]}·${p[2]}·${p[3]}`, what = t => t === 'hr' ? 'heart rate' : 'variability';
  const groups = new Map();
  for (const r of all) { const k = pat(r.pattern) + '|' + r.trigger; (groups.get(k) || groups.set(k, []).get(k)).push(r); }
  $('rec-sum').innerHTML = [...groups].map(([k, rs]) => {
    const ok = rs.filter(r => !r.early && r.backAfter != null).map(r => r.backAfter);
    const [p, t] = k.split('|');
    return `<tr><td>${p}</td><td>${what(t)}</td><td>${rs.length}</td><td>${ok.length ? mmss(median(ok)) : '—'}</td><td>${rs.length - ok.length || '—'}</td></tr>`;
  }).join('');
  $('rec-rows').innerHTML = all.slice(0, 12).map(r => `<tr><td>${dayLabel(dayKey(r.start))} ${clock(r.start)}</td><td>${what(r.trigger)}</td><td>${pat(r.pattern)}</td>
    <td>${r.startHr != null ? Math.round(r.startHr) : '—'} → ${r.endHr != null ? Math.round(r.endHr) : '—'}</td>
    <td>${r.early ? 'ended early' : r.backAfter != null ? mmss(r.backAfter) : '—'}</td></tr>`).join('');
}

// ---- was a suggestion right? Your answer is kept on the suggestion (`felt`), and the insights below use it to
// show whether the limits suit you
const FELT = [['stress', 'stressed'], ['moved', 'just moved'], ['other', 'coffee or other']];
function alertRow(a) {
  const btns = FELT.map(([k, l]) => `<button type="button" class="felt${a.felt === k ? ' on' : ''}" data-alert="${a.t}" data-felt="${k}">${l}</button>`).join('');
  return `<li>${clock(a.t)} · ${a.why}${a.opened ? ' · opened Breathfold' : a.snoozed ? ' · not now' : ''}<span class="felts">${a.felt ? '' : '<span>was it?</span>'}${btns}</span></li>`;
}
function dayAlerts(rec) {
  return rec.alerts.length ? `<ul class="log">${rec.alerts.map(alertRow).join('')}</ul>` : '';
}
document.addEventListener('click', async e => {
  const b = e.target.closest('button.felt');
  if (!b) return;
  const t = +b.dataset.alert, day = dayKey(t);
  const rec = day === today?.day ? today : histCache.get(day);
  const a = rec?.alerts.find(x => x.t === t);
  if (!a) return;
  a.felt = a.felt === b.dataset.felt ? undefined : b.dataset.felt;   // a second click takes it back
  if (!a.felt) delete a.felt;
  await saveDay(rec);
  insKey = ''; render(baseline?.done && connected ? current() : null); renderHistory();
});

// breathing sessions finished in the guide (recoveries are listed in their own card)
const SESSION_KIND = { adaptive: 'Settle heart rate', justrest: 'Just rest', pattern: 'Breathing' };
function daySessions(rec) {
  const ss = rec.sessions || [];
  if (!ss.length) return '';
  return `<p class="note">Breathing: ${ss.map(x => `${clock(x.t)} ${SESSION_KIND[x.kind] || 'Breathing'}${x.kind === 'pattern' && x.pattern && x.pattern !== 'pattern' ? ` (${esc(x.pattern)})` : ''}${x.min != null ? ` ${Math.round(x.min)} min` : ''}${x.hrBefore != null && x.hrAfter != null ? `, ${x.hrBefore} → ${x.hrAfter} bpm` : ''}`).join(' · ')}</p>`;
}

// ---- variability minute by minute: how much heart rate wobbles around its own 30-second mean within each
// minute (the same measure as the stand-in variability, over one minute). With a heart-rate-only band it mostly
// follows the breath, so it drops when breathing goes shallow or stops, as in writing apnea. Kept per day as
// `vm`: [[minute, bpm]]; days before this was added are filled in once from the raw readings.
function minuteWobble(pts, from, to) {
  // pts: [t, bpm] in time order; residuals from the ±15 s mean, for readings in [from, to) with a well-filled window
  const out = new Map();
  let lo = 0, hi = 0, sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const [t, b] = pts[i];
    while (hi < pts.length && pts[hi][0] <= t + 15000) sum += pts[hi++][1];
    while (pts[lo][0] < t - 15000) sum -= pts[lo++][1];
    if (t < from || t >= to || hi - lo < 20) continue;
    const k = Math.floor(t / 60000);
    (out.get(k) || out.set(k, []).get(k)).push(b - sum / (hi - lo));
  }
  const vm = [];
  for (const [k, r] of out) if (r.length >= 40) vm.push([k, +sd(r).toFixed(3)]);
  return vm.sort((a, b) => a[0] - b[0]);
}
async function keepMinuteVar(k) {
  const pts = samples.filter(p => p.t >= k * 60000 - 15000 && p.t < (k + 1) * 60000 + 15000).map(p => [p.t, p.bpm]);
  const [x] = minuteWobble(pts, k * 60000, (k + 1) * 60000);
  if (!x) return;
  const day = dayKey(k * 60000), rec = day === (await ensureToday()).day ? today : (histCache.get(day) || await loadDay(day));
  if ((rec.vm ||= []).length && rec.vm[rec.vm.length - 1][0] >= k) return;
  rec.vm.push(x);
  await saveDay(rec);
}
// once: earlier days, from the raw readings kept since they started
async function vmBackfill() {
  const { vmV } = await store.get('vmV');
  if (vmV === 1) return;
  const { days = [] } = await store.get('days');
  for (const day of days) {
    if (day === dayKey(Date.now())) continue;
    const rec = histCache.get(day) || await loadDay(day);
    if (rec.vm?.length) continue;
    const from = Date.parse(day + 'T00:00') + DAY_START_H * 3600e3, to = from + 24 * 3600e3;
    const keys = [];
    for (let h = Math.floor(from / 3600e3) - 1; h <= Math.floor(to / 3600e3); h++) keys.push('r:' + h);
    const got = await store.get(keys), pts = [];
    for (const key of keys) if (got[key]) for (const [dt, bpm] of got[key].s) pts.push([got[key].t0 + dt, bpm]);
    if (!pts.length) continue;
    pts.sort((a, b) => a[0] - b[0]);
    rec.vm = minuteWobble(pts, from, to);
    if (rec.vm.length) await saveDay(rec);
  }
  await store.set({ vmV: 1 });
  insKey = ''; renderHistory();
}

// what each minute was, for writing: typing in a writing place (email, documents, Claude, Gemini) or elsewhere in Chrome;
// in a writing program outside Chrome (where typing can't be counted, so only that it was in front and you were
// active); or at the desk without typing (the comparison)
const WRITE_CTX = [
  ['email', 'email', /^(mail\.google\.com|outlook\.(office|office365|live)\.com)$/, /^(outlook|olk|thunderbird)$/i],
  ['docs', 'documents', /^docs\.google\.com$/, /^(winword|soffice.*)$/i],
  ['claude', 'Claude', /^claude\.ai$/, /^claude$/i],
  ['gemini', 'Gemini', /^gemini\.google\.com$/, /(?!)/],
  ['antigravity', 'Antigravity', /(?!)/, /^antigravity( ide)?$/i],
];
function writeMinutes(rec) {
  const acts = new Map((rec.act || []).map(a => [a.k, a])), aws = new Map(rec.aw || []);
  const meet = new Set();
  for (const e of (rec.cal || []).filter(isMeeting)) for (let k = Math.floor(e.start / 60000); k < Math.ceil(e.end / 60000); k++) meet.add(k);
  const out = [];
  for (const [k, v] of rec.vm || []) {
    const a = acts.get(k), row = aws.get(k), prog = row ? topApp(row) : null;
    if (!a || a.call || meet.has(k)) continue;
    const site = topSite(a);
    if ((a.typed || 0) >= 15) {
      const c = WRITE_CTX.find(x => site && x[2].test(site));
      out.push({ k, v, kind: 'typing', ctx: c ? c[0] : 'other' });
    } else if ((a.other || 0) >= 30 && prog && WRITE_CTX.some(x => x[3].test(prog))) {
      out.push({ k, v, kind: 'program', ctx: WRITE_CTX.find(x => x[3].test(prog))[0] });
    } else if ((a.active || 0) >= 30 && (a.typed || 0) < 3) out.push({ k, v, kind: 'desk' });
  }
  return out;
}
const ctxName = c => WRITE_CTX.find(x => x[0] === c)?.[1] || 'other typing';
// variability while writing against the rest of the desk time: typical values and the difference in percent
function writingStats(recs) {
  const ms = recs.flatMap(writeMinutes), desk = ms.filter(m => m.kind === 'desk').map(m => m.v);
  if (desk.length < 30) return null;
  const ref = median(desk), groups = [];
  const typing = ms.filter(m => m.kind === 'typing');
  for (const c of [...WRITE_CTX.map(x => x[0]), 'other']) {
    const t = typing.filter(m => m.ctx === c).map(m => m.v), p = ms.filter(m => m.kind === 'program' && m.ctx === c).map(m => m.v);
    if (t.length >= 10) groups.push({ ctx: c, kind: 'typing', n: t.length, v: median(t), pct: (median(t) / ref - 1) * 100 });
    if (p.length >= 10) groups.push({ ctx: c, kind: 'program', n: p.length, v: median(p), pct: (median(p) / ref - 1) * 100 });
  }
  const all = typing.map(m => m.v);
  return { ref, nDesk: desk.length, all: all.length >= 10 ? { n: all.length, v: median(all), pct: (median(all) / ref - 1) * 100 } : null, groups };
}
const groupText = g => `${g.kind === 'program' ? `in the ${ctxName(g.ctx)} app` : ctxName(g.ctx)} ${plus(g.pct)}% (${dur(g.n)}${g.kind === 'program' ? ', typing or reading' : ''})`;
function dayWriting(rec) {
  const w = writingStats([rec]);
  if (!w?.all) return '';
  return `<p class="note">Writing and breathing: variability while typing ${w.all.v.toFixed(2)} against ${w.ref.toFixed(2)} at the desk otherwise (${plus(w.all.pct)}%)${w.groups.length ? ' · ' + w.groups.map(groupText).join(' · ') : ''}</p>`;
}

// ---- insights: plain arithmetic over the History range, done here; nothing leaves this computer. Each part
// shows only once there is enough data for it to mean something.
let insKey = '', insAt = 0;
const plus = v => (v >= 0 ? '+' : '−') + Math.abs(Math.round(v));
const pct = (a, b) => b ? Math.round(a / b * 100) : 0;
function corr(xs, ys) {
  const mx = mean(xs), my = mean(ys);
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < xs.length; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; syy += (ys[i] - my) ** 2; }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : null;
}
const overBase = (rec, t, hr) => { const b = baseAt(rec, t / 60000); return b && hr != null ? hr - b.hr : null; };
function insights(days) {
  const recs = days.map(d => histCache.get(d)).filter(Boolean), out = [];

  // suggestions, and what you said they were
  const alerts = recs.flatMap(r => r.alerts.map(a => ({ ...a, over: a.type === 'hr' ? overBase(r, a.t, a.hr) : null })));
  if (alerts.length) {
    const ans = alerts.filter(a => a.felt), lines = [];
    lines.push(`${alerts.length} suggestion${alerts.length > 1 ? 's' : ''}, ${ans.length} answered${ans.length ? ': ' + FELT.map(([k, l]) => [ans.filter(a => a.felt === k).length, l]).filter(([n]) => n).map(([n, l]) => `${n} ${l}`).join(', ') : ''}.`);
    const st = ans.filter(a => a.felt === 'stress' && a.over != null).map(a => a.over);
    const no = ans.filter(a => a.felt !== 'stress' && a.over != null).map(a => a.over);
    if (st.length && no.length) lines.push(`Heart rate over baseline when they came: typically ${plus(median(st))} bpm when you were stressed, ${plus(median(no))} when you weren't.`);
    if (ans.length >= 5) {
      if (!ans.some(a => a.felt === 'stress')) lines.push('None of the answered ones was stress. The limits may be too tight; try raising the heart-rate limit under Alert limits.');
      else if (st.length && no.length) {
        const keep = Math.floor(Math.min(...st)), gone = no.filter(o => o < keep).length;
        if (keep > settings.hrDelta && gone) lines.push(`A heart-rate limit of +${keep} bpm (now +${settings.hrDelta}) would have skipped ${gone} of the ${no.length} that weren't stress, and still caught every one that was.`);
        else if (pct(ans.filter(a => a.felt === 'stress').length, ans.length) >= 70) lines.push('Most were right: the limits look about right.');
      }
    } else lines.push('Answer a few more (stressed, just moved, other: under Today\'s suggestions or in the day view) to see whether the limits suit you.');
    const held = recs.flatMap(r => r.held || []);
    if (held.length) lines.push(`${held.length} more held back because you had just come back or weren't using the computer (probably movement).`);
    out.push({ title: 'Suggestions', lines });
  }

  // sleep and the day after (Fitbit's night is the one before the day it's filed under)
  const sl = recs.filter(r => r.fit?.sleep?.asleep != null && r.min.length >= 60);
  if (sl.length >= 6) {
    const cut = median(sl.map(r => r.fit.sleep.asleep));
    const group = g => {
      const base = mean(g.filter(r => r.bases[0]).map(r => r.bases[0].hr)), med = mean(g.map(r => median(r.min.map(m => m[1]))));
      const al = mean(g.map(r => r.alerts.length)), rhr = mean(g.filter(r => r.fit.rhr != null).map(r => r.fit.rhr));
      return [base != null ? `first baseline ${Math.round(base)} bpm` : '', med != null ? `median ${Math.round(med)} bpm at the computer` : '', rhr != null ? `resting ${Math.round(rhr)} bpm` : '', `${al.toFixed(1)} suggestions a day`].filter(Boolean).join(', ');
    };
    const lo = sl.filter(r => r.fit.sleep.asleep < cut), hi = sl.filter(r => r.fit.sleep.asleep >= cut);
    if (lo.length >= 3 && hi.length >= 3) out.push({ title: 'Sleep and the day after', lines: [
      `After nights under ${dur(Math.round(cut))} (${lo.length} days): ${group(lo)}.`,
      `After ${dur(Math.round(cut))} or more (${hi.length} days): ${group(hi)}.`] });
  }

  // meetings against the rest of the day, by weekday
  const wk = new Map();
  for (const r of recs) {
    if (!r.cal?.length || !r.min.length) continue;
    const mins = new Set();
    for (const e of r.cal.filter(isMeeting)) for (let k = Math.floor(e.start / 60000); k < Math.ceil(e.end / 60000); k++) mins.add(k);
    const wd = new Date(r.day + 'T12:00').getDay(), w = wk.get(wd) || { in: [], out: [], days: 0 };
    w.days++;
    for (const [k, v] of r.min) (mins.has(k) ? w.in : w.out).push(v);
    wk.set(wd, w);
  }
  const allIn = [...wk.values()].flatMap(w => w.in), allOut = [...wk.values()].flatMap(w => w.out);
  if (allIn.length >= 30 && allOut.length >= 30) {
    const lines = [`In meetings your heart rate is typically ${Math.round(median(allIn))} bpm, ${Math.round(median(allOut))} the rest of the time at the computer (${plus(median(allIn) - median(allOut))}).`];
    const by = [1, 2, 3, 4, 5, 6, 0].filter(d => wk.get(d)?.in.length >= 15).map(d => {
      const w = wk.get(d), name = new Date(2026, 0, 4 + d).toLocaleDateString([], { weekday: 'short' });
      return `${name} ${dur(Math.round(w.in.length / w.days))} a day in meetings, ${Math.round(median(w.in))} vs ${Math.round(median(w.out))}`;
    });
    if (by.length > 1) lines.push(by.join(' · '));
    out.push({ title: 'Meetings', lines });
  }

  // where you were in the 10 minutes before each suggestion, against how you spend your time overall
  if (alerts.length >= 3) {
    const before = new Map(), overall = new Map();
    const add = (m, k, v) => m.set(k, (m.get(k) || 0) + v);
    const skip = /^(chrome|msedge|breathfold-monitor|none|new tab)$/i;
    for (const r of recs) {
      const ks = r.alerts.map(a => Math.floor(a.t / 60000));
      const near = k => ks.some(a => k >= a - 10 && k < a);
      for (const a of r.act || []) for (const [site, sec] of Object.entries(a.sites)) if (!skip.test(site)) { add(overall, site, sec); if (near(a.k)) add(before, site, sec); }
      for (const [k, row] of r.aw || []) for (const [app, sec] of Object.entries(row)) if (!skip.test(app)) { add(overall, app, sec); if (near(k)) add(before, app, sec); }
    }
    const tb = [...before.values()].reduce((x, y) => x + y, 0), to = [...overall.values()].reduce((x, y) => x + y, 0);
    const top = [...before].map(([k, v]) => [k, pct(v, tb), pct(overall.get(k), to)]).filter(([, b, o]) => b >= 10 && b >= o * 1.5).sort((a, b) => b[1] - a[1]).slice(0, 4);
    if (tb >= 600 && top.length) out.push({ title: 'Before suggestions', lines: [
      `In the 10 minutes before a suggestion you were more often in ${top.map(([k, b, o]) => `${esc(k)} (${b}% of that time, ${o}% overall)`).join(', ')}.`] });
  }

  // how tense you said you were, against your heart rate then
  const ci = recs.flatMap(r => (r.checkins || []).filter(c => !c.skipped && c.tension != null && c.hr != null).map(c => ({ ten: c.tension, over: overBase(r, c.answered || c.t, c.hr) }))).filter(c => c.over != null);
  if (ci.length >= 6) {
    const lines = [], grp = [[1, 2, 'calm (1–2)'], [3, 3, 'middle (3)'], [4, 5, 'tense (4–5)']];
    lines.push('Heart rate over baseline when you wrote: ' + grp.map(([a, b, l]) => { const g = ci.filter(c => c.ten >= a && c.ten <= b); return g.length ? `${l} ${plus(median(g.map(c => c.over)))} bpm (${g.length})` : ''; }).filter(Boolean).join(' · ') + '.');
    const r = ci.length >= 8 ? corr(ci.map(c => c.ten), ci.map(c => c.over)) : null;
    if (r != null) lines.push(r >= 0.3 ? 'Your tension ratings and heart rate move together: the heart-rate alerts track what you feel.'
      : r <= -0.15 ? 'Oddly, your heart rate tends to be lower when you rate yourself tense: for you, heart rate may not be the best sign of stress.'
      : 'So far your tension ratings and heart rate barely move together: heart rate alone may miss what you feel, or catch things you don\'t.');
    out.push({ title: 'Tension and heart rate', lines });
  }

  // writing and breathing (writing apnea): variability while typing against the rest of the desk time, and by week
  const w = writingStats(recs);
  if (w?.all) {
    const lines = [`While typing, your heart rate's breath-to-breath wobble is typically ${w.all.v.toFixed(2)} bpm against ${w.ref.toFixed(2)} at the desk otherwise: ${plus(w.all.pct)}%. A drop means shallower or held breathing.`];
    if (w.groups.length) lines.push('By place: ' + w.groups.map(groupText).join(' · ') + '.');
    const weeks = new Map();
    for (const r of recs) { const d = new Date(r.day + 'T12:00'); d.setDate(d.getDate() - (d.getDay() + 6) % 7); const k = d.toISOString().slice(0, 10); (weeks.get(k) || weeks.set(k, []).get(k)).push(r); }
    const wk = [...weeks].sort().map(([k, rs]) => [k, writingStats(rs)]).filter(([, x]) => x?.all && x.all.n >= 30);
    if (wk.length > 1) lines.push('By week: ' + wk.map(([k, x]) => `${dayLabel(k)} ${plus(x.all.pct)}%`).join(' · ') + '.');
    lines.push('Typing is counted only in Chrome; in the Claude, Antigravity, Outlook or Word apps it is time with the app in front while you were active.');
    out.push({ title: 'Writing and breathing', lines });
  }

  // breathing
  const recov = recs.flatMap(r => r.recoveries || []), sess = recs.flatMap(r => r.sessions || []);
  if (recov.length || sess.length) {
    const back = recov.filter(r => !r.early && r.backAfter != null).map(r => r.backAfter);
    const drops = sess.filter(x => x.hrBefore != null && x.hrAfter != null).map(x => x.hrBefore - x.hrAfter);
    out.push({ title: 'Breathing', lines: [[
      recov.length ? `${recov.length} recover${recov.length > 1 ? 'ies' : 'y'}${back.length ? `, typically back in range after ${mmss(median(back))}` : ''}` : '',
      sess.length ? `${sess.length} other session${sess.length > 1 ? 's' : ''}${drops.length ? `, heart rate typically ${plus(-median(drops))} bpm from before to after` : ''}` : '',
    ].filter(Boolean).join(' · ') + '.'] });
  }
  return out;
}
function renderInsights() {
  const key = range + '|' + inRange().length;
  if (key === insKey && Date.now() - insAt < 10 * 60000) return;
  insKey = key; insAt = Date.now();
  const parts = insights(inRange());
  $('ins-empty').hidden = parts.length > 0;
  $('ins-body').innerHTML = parts.map(p => `<div class="ins"><div class="k">${p.title}</div>${p.lines.map(l => `<p class="note">${l}</p>`).join('')}</div>`).join('');
}
// the same, for the backup folder (last 30 days)
function insightsMarkdown() {
  const keep = range; range = 30;
  const parts = insights(inRange()); range = keep;
  const plain = x => x.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
  return ['# Breathfold insights', '', `_Last 30 days, written by the Breathfold Monitor on ${new Date().toLocaleString()}._`, '',
    ...parts.flatMap(p => [`## ${p.title}`, '', ...p.lines.map(l => '- ' + plain(l)), ''])].join('\n');
}

// everything kept, for analysis elsewhere: settings, every day, every recovery and every raw reading
async function exportBlob() {
  await flushRaw();
  const all = await chrome.storage.local.get(null);
  delete all.fitbitAuth;                       // client secret and tokens stay out of the file
  return { all, blob: new Blob([JSON.stringify({ exported: new Date().toISOString(), format: 'breathfold-monitor-1', ...all })], { type: 'application/json' }) };
}
async function exportAll() {
  const { blob } = await exportBlob();
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `breathfold-monitor-all-${dayKey(Date.now())}.json` });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// every minute in the chosen range, for a spreadsheet
function downloadCSV() {
  const rows = [['day', 'time', 'heart_rate', 'readings', 'baseline_hr', 'baseline_variability', 'variability_5min', 'suggestion',
    'active_s', 'chrome_s', 'other_programs_s', 'top_site', 'tab_switches', 'chrome_switches', 'audio_s', 'call_s', 'typed', 'other_keys', 'scroll_px', 'wheel', 'clicks', 'mouse_px', 'minute_kind', 'top_program', 'sleep_min_last_night', 'resting_hr_fitbit', 'hrv_fitbit_ms', 'steps_day', 'in_meeting', 'meeting_people', 'meeting_video', 'checkin_tension', 'checkin_energy', 'checkin_mood', 'checkin_note', 'variability_1min', 'writing']];
  for (const day of inRange()) {
    const rec = histCache.get(day);
    const vars = new Map(rec.vars), alerts = new Map(rec.alerts.map(a => [Math.floor(a.t / 60000), a]));
    const acts = new Map((rec.act || []).map(a => [a.k, a])), aws = new Map(rec.aw || []);
    const cis = new Map((rec.checkins || []).filter(c => !c.skipped).map(c => [Math.floor(c.answered / 60000), c]));
    const vm = new Map(rec.vm || []), wm = new Map(writeMinutes(rec).map(m => [m.k, m]));
    const q = x => x == null ? '' : `"${String(x).replace(/"/g, '""')}"`;
    for (const [k, bpm, n] of rec.min) {
      const t = new Date(k * 60000), a = alerts.get(k), base = baseAt(rec, k), x = acts.get(k);
      rows.push([day, t.toTimeString().slice(0, 5), bpm, n, base?.hr ?? '', base?.v ?? '', vars.get(k) ?? '',
        a ? `${a.type}${a.opened ? ' (opened)' : a.snoozed ? ' (not now)' : ''}` : '',
        x?.active ?? '', x?.chrome ?? '', x?.other ?? '', x ? topSite(x) ?? '' : '', x?.tabs ?? '', x?.apps ?? '', x?.audio ?? '', x?.call ?? '',
        x?.typed ?? '', x?.keys ?? '', x?.scroll ?? '', x?.wheel ?? '', x?.clicks ?? '', x?.move ?? '', x ? minuteKind(x) ?? '' : '', aws.has(k) ? topApp(aws.get(k)) ?? '' : '',
        rec.fit?.sleep?.asleep ?? '', rec.fit?.rhr ?? '', rec.fit?.hrv?.avg ?? '', rec.fit?.steps ?? '', ...(m => m ? [1, m.others, m.video ? 1 : 0] : [0, '', ''])((rec.cal || []).find(e => isMeeting(e) && e.start < (k + 1) * 60000 && e.end > k * 60000)),
        ...(c => c ? [c.tension ?? '', c.energy ?? '', c.mood ?? '', q(c.note)] : ['', '', '', ''])(cis.get(k)),
        vm.get(k) ?? '', (w => !w ? '' : w.kind === 'desk' ? 'desk, not typing' : w.kind === 'program' ? `${w.ctx} app` : `typing ${w.ctx}`)(wm.get(k))]);
    }
  }
  const blob = new Blob([rows.map(r => r.join(',')).join('\n')], { type: 'text/csv' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `breathfold-monitor-${dayKey(Date.now())}.csv` });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---- weekly backup to a folder you pick once (e.g. Documents\journaling). Chrome only lets a page write to a
// folder chosen in its own folder picker; the choice is kept in IndexedDB (chrome.storage can't hold it).
// The data goes in a `breathfold-data` folder inside it, one file per month (that month's days and every raw
// reading from the band), so each backup stays small: a week rewrites only this month and last month, plus any
// older month whose days changed since (a Fitbit refetch, say) or whose file is missing. Settings go in
// breathfold-settings.json (the Fitbit client secret and tokens left out), and the journal is written next to
// your other notes as readable Markdown, breathfold-journal.md.
const BACKUP_EVERY = 7 * 24 * 3600e3, BACKUP_SUB = 'breathfold-data';
let backupBusy = false;
function idb(mode, fn) {
  return new Promise((res, rej) => {
    const open = indexedDB.open('breathfold', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onerror = () => rej(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('kv', mode), req = fn(tx.objectStore('kv'));
      tx.oncomplete = () => res(req?.result); tx.onerror = () => rej(tx.error);
    };
  });
}
const backupDir = () => idb('readonly', st => st.get('backupDir'));
const monthOf = day => day.slice(0, 7);
const prevMonth = () => { const d = new Date(dayKey(Date.now()) + 'T12:00'); d.setMonth(d.getMonth() - 1, 1); return dayKey(d.getTime() + DAY_START_H * 3600e3).slice(0, 7); };
// an older month changed after it was backed up: noted, so the next backup rewrites it
let dirtyMonths = null;
async function markDirty(day) {
  const m = monthOf(day);
  if (m >= prevMonth()) return;                // those are rewritten every time anyway
  if (!dirtyMonths) dirtyMonths = new Set((await store.get('backupDirty')).backupDirty || []);
  if (dirtyMonths.has(m)) return;
  dirtyMonths.add(m); await store.set({ backupDirty: [...dirtyMonths] });
}
function journalMarkdown(recs) {
  const out = ['# Breathfold journal', '', `_Written by the Breathfold Monitor on ${new Date().toLocaleString()}. Newest day first._`, ''];
  for (const rec of [...recs].sort((a, b) => b.day.localeCompare(a.day))) {
    const list = (rec.checkins || []).filter(c => !c.skipped).sort((a, b) => (a.answered || a.t) - (b.answered || b.t));
    if (!list.length) continue;
    out.push(`## ${rec.day}`, '');
    for (const c of list) {
      const bits = CHECKIN_Q.filter(([q]) => c[q] != null).map(([q, l]) => `${l.toLowerCase()} ${c[q]}`);
      if (c.hr) bits.push(`${c.hr} bpm`);
      if (c.reason !== 'journal') bits.push('start of session');
      out.push(`- **${clock(c.answered || c.t)}**${bits.length ? ' · ' + bits.join(' · ') : ''}`);
      if (c.note) out.push(...c.note.split('\n').map(l => '  ' + l));
    }
    out.push('');
  }
  return out.join('\n');
}
async function writeFile(dir, name, data) {
  const f = await dir.getFileHandle(name, { create: true });
  const w = await f.createWritable();
  await w.write(data); await w.close();
}
// one month: its day records and the raw readings of every hour that falls in it
async function monthData(m) {
  const days = {};
  for (const [day, rec] of histCache) if (monthOf(day) === m) days[day] = rec;
  const [y, mo] = m.split('-').map(Number);
  const from = new Date(y, mo - 1, 1, DAY_START_H).getTime(), to = new Date(y, mo, 1, DAY_START_H).getTime();
  const keys = [];
  for (let h = Math.floor(from / 3600e3); h < Math.ceil(to / 3600e3); h++) keys.push('r:' + h);
  const raw = {};
  for (let i = 0; i < keys.length; i += 200) Object.assign(raw, await store.get(keys.slice(i, i + 200)));
  return { exported: new Date().toISOString(), format: 'breathfold-monitor-month-1', month: m, days, raw };
}
async function settingsData() {
  const keys = chrome.storage.local.getKeys ? (await chrome.storage.local.getKeys()).filter(k => !/^[dr]:/.test(k)) : null;
  const got = keys ? await store.get(keys) : Object.fromEntries(Object.entries(await chrome.storage.local.get(null)).filter(([k]) => !/^[dr]:/.test(k)));
  delete got.fitbitAuth;                       // client secret and tokens stay out of the file
  return { exported: new Date().toISOString(), format: 'breathfold-monitor-settings-1', ...got };
}
async function runBackup(interactive, everything) {
  if (backupBusy) return;
  const dir = await backupDir().catch(() => null);
  if (!dir) return renderBackup();
  let perm = await dir.queryPermission({ mode: 'readwrite' });
  if (perm !== 'granted' && interactive) perm = await dir.requestPermission({ mode: 'readwrite' });
  if (perm !== 'granted') {
    const { backupAsked = 0 } = await store.get('backupAsked');
    if (Date.now() - backupAsked > 24 * 3600e3) {
      await store.set({ backupAsked: Date.now() });
      chrome.notifications.create('backup', { type: 'basic', iconUrl: 'icon-128.png', title: 'Backup waiting',
        message: 'Chrome needs your OK to write to the backup folder. Open the monitor and click "Allow backup".', priority: 1 });
    }
    return renderBackup('needs permission');
  }
  backupBusy = true; renderBackup('backing up…');
  try {
    await flushRaw();
    if (today) histCache.set(today.day, today);
    const sub = await dir.getDirectoryHandle(BACKUP_SUB, { create: true });
    const have = new Set();
    for await (const [name, h] of sub.entries()) if (h.kind === 'file') have.add(name);
    const { backupDirty = [] } = await store.get('backupDirty');
    const recent = prevMonth(), months = [...new Set([...histCache.keys()].map(monthOf))].sort();
    let n = 0;
    for (const m of months) {
      const name = `breathfold-${m}.json`;
      if (!everything && m < recent && have.has(name) && !backupDirty.includes(m)) continue;
      renderBackup(`backing up ${m}…`);
      await writeFile(sub, name, new Blob([JSON.stringify(await monthData(m))], { type: 'application/json' }));
      n++;
    }
    await writeFile(sub, 'breathfold-settings.json', JSON.stringify(await settingsData()));
    await writeFile(dir, 'breathfold-journal.md', journalMarkdown([...histCache.values()]));
    await writeFile(dir, 'breathfold-insights.md', insightsMarkdown());
    // full backups from the first version of this feature, superseded by the monthly files
    const old = [];
    for await (const [name, h] of dir.entries()) if (h.kind === 'file' && /^breathfold-backup-\d{4}-\d{2}-\d{2}\.json$/.test(name)) old.push(name);
    for (const name of old) await dir.removeEntry(name).catch(() => {});
    dirtyMonths = new Set();
    await store.set({ backupLast: Date.now(), backupErr: null, backupDirty: [], backupMonths: n });
  } catch (e) {
    await store.set({ backupErr: String(e.message || e) });
  } finally { backupBusy = false; }
  renderBackup();
}
async function backupCheck() {
  const { backupLast = 0 } = await store.get('backupLast');
  if (Date.now() - backupLast >= BACKUP_EVERY) runBackup(false); else renderBackup();
}
async function renderBackup(state) {
  const dir = await backupDir().catch(() => null);
  const { backupLast, backupErr } = await store.get(['backupLast', 'backupErr']);
  const perm = dir ? await dir.queryPermission({ mode: 'readwrite' }) : null;
  $('bk-choose').textContent = dir ? 'Change folder…' : 'Choose backup folder…';
  $('bk-now').hidden = !dir;
  $('bk-now').textContent = dir && perm !== 'granted' ? 'Allow backup' : 'Back up now';
  $('bk-now').title = 'Shift-click to rewrite every month, not just the recent ones';
  const when = t => new Date(t).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
  $('bk-status').textContent = !dir ? 'No backup folder yet. Pick one (for example Documents\\journaling) and a backup is written every week.'
    : state?.startsWith('backing up') ? `${state[0].toUpperCase() + state.slice(1)} (to ${dir.name})`
    : `Weekly backup to “${dir.name}”: the journal (breathfold-journal.md), the insights for the last 30 days (breathfold-insights.md) and the data, month by month, in ${BACKUP_SUB}. ` + (backupLast ? `Last: ${when(backupLast)}, next: ${when(backupLast + BACKUP_EVERY)}.` : 'None yet.')
      + (perm !== 'granted' ? ' Chrome needs your OK again: click “Allow backup”.' : '')
      + (backupErr ? ` Last try failed: ${backupErr}` : '');
}
$('bk-choose').addEventListener('click', async () => {
  try {
    const dir = await showDirectoryPicker({ id: 'breathfold-backup', mode: 'readwrite', startIn: 'documents' });
    await idb('readwrite', st => st.put(dir, 'backupDir'));
    await runBackup(true);
  } catch (e) { if (e.name !== 'AbortError') $('bk-status').textContent = 'Could not use that folder: ' + e.message; }
});
$('bk-now').addEventListener('click', e => runBackup(true, e.shiftKey));   // Shift-click rewrites every month
backupCheck();
setInterval(backupCheck, 3600e3);
