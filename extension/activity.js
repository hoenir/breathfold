// Breathfold Monitor: counts how you're using the page you're on, never what you type. Every few seconds it
// sends the Monitor tab plain counts: characters typed, other keys, scroll distance, wheel turns, clicks and
// how far the mouse moved. Key identities, text and addresses never leave the page; password fields aren't counted.
(() => {
  if (window.__breathfoldCounts) return;            // injected once per frame
  window.__breathfoldCounts = true;
  let c = { typed: 0, keys: 0, scroll: 0, wheel: 0, clicks: 0, move: 0 };
  const editable = el => el && (el.isContentEditable || /^(INPUT|TEXTAREA)$/.test(el.tagName) || el.ownerDocument?.designMode === 'on');
  addEventListener('keydown', e => {
    const el = e.target;
    if (el?.type === 'password' || e.repeat && !editable(el)) return;
    // a character, Enter, Backspace or Delete in an editable place is typing; anything else is a key (arrows, page down…)
    const typing = (e.key?.length === 1 && !e.ctrlKey && !e.metaKey) || /^(Enter|Backspace|Delete)$/.test(e.key);
    if (typing && (editable(el) || editable(document.activeElement))) c.typed++;
    else c.keys++;
  }, { capture: true, passive: true });
  addEventListener('wheel', () => { c.wheel++; }, { capture: true, passive: true });
  addEventListener('pointerdown', () => { c.clicks++; }, { capture: true, passive: true });
  let lx = null, ly = null;
  addEventListener('pointermove', e => {
    if (e.pointerType !== 'mouse') return;
    if (lx != null) c.move += Math.abs(e.screenX - lx) + Math.abs(e.screenY - ly);
    lx = e.screenX; ly = e.screenY;
  }, { capture: true, passive: true });
  // vertical scroll distance of the page or any scrolling box inside it, in pixels
  const last = new WeakMap();
  const page = () => document.scrollingElement || document.documentElement;
  const notePage = () => { const el = page(); if (el && !last.has(el)) last.set(el, el.scrollTop); };
  notePage(); document.addEventListener('DOMContentLoaded', notePage);
  addEventListener('scroll', e => {
    const el = e.target === document ? page() : e.target;
    if (!el || el.scrollTop == null) return;
    const prev = last.get(el);
    if (prev != null) c.scroll += Math.abs(el.scrollTop - prev);
    last.set(el, el.scrollTop);
  }, { capture: true, passive: true });
  setInterval(() => {
    if (!c.typed && !c.keys && !c.scroll && !c.wheel && !c.clicks && !c.move) return;
    const send = { ...c, scroll: Math.round(c.scroll), move: Math.round(c.move) };
    c = { typed: 0, keys: 0, scroll: 0, wheel: 0, clicks: 0, move: 0 };
    try { chrome.runtime.sendMessage({ counts: send }).catch(() => {}); } catch (e) {}   // extension reloaded: nothing to do
  }, 5000);
})();
