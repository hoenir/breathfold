// Service workers have no Web Bluetooth, so the band lives in the monitor page (a pinned tab).
// This worker only keeps that tab around and handles notification clicks.
const MONITOR = chrome.runtime.getURL('monitor.html');

async function ensureMonitor(focus) {
  const [tab] = await chrome.tabs.query({ url: MONITOR });
  if (tab) {
    if (focus) { await chrome.tabs.update(tab.id, { active: true }); await chrome.windows.update(tab.windowId, { focused: true }); }
    return tab;
  }
  return chrome.tabs.create({ url: MONITOR, pinned: true, active: !!focus });
}

// open the monitor whenever Chrome starts; it takes a fresh baseline from the first five minutes of data
chrome.runtime.onStartup.addListener(() => ensureMonitor(false));
chrome.runtime.onInstalled.addListener(async () => {
  ensureMonitor(true);
  // pages already open don't get the counting script until they reload; add it to them now
  for (const tab of await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] })) {
    chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ['activity.js'] }).catch(() => {});
  }
});
chrome.action.onClicked.addListener(() => ensureMonitor(true));

// open the breathing guide over the monitor tab and start a recovery session straight away
// (an open guide is left as it is)
async function openApp(alertT) {
  await chrome.storage.session.set({ guide: { t: Date.now(), recover: true, alertT: alertT || null } });
  await ensureMonitor(true);
}

// tell the monitor page what happened to a suggestion, for the day's history
const report = (id, what) => {
  const t = +id.split('-')[1];
  if (t) chrome.runtime.sendMessage({ alert: t, what }).catch(() => {});
};

chrome.notifications.onClicked.addListener(id => {
  chrome.notifications.clear(id);
  if (id === 'reconnect' || id === 'baseline' || id === 'checkin' || id === 'backup') return ensureMonitor(true);
  report(id, 'opened');
  openApp(+id.split('-')[1] || null);
});
chrome.notifications.onButtonClicked.addListener(async (id, i) => {
  chrome.notifications.clear(id);
  if (id === 'reconnect') return ensureMonitor(true);
  if (i === 0) { report(id, 'opened'); return openApp(+id.split('-')[1] || null); }
  report(id, 'snoozed');
  await chrome.storage.local.set({ snoozeUntil: Date.now() + 60 * 60 * 1000 });   // "Not now": quiet for an hour
});
