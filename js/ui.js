// Small DOM / dialog / file helpers shared by the app modules.

// iPhone/iPad. iPadOS Safari reports itself as a Mac, but a Mac has no touch screen.
export const IS_IOS = typeof navigator !== 'undefined' &&
  (/iPad|iPhone|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1));

export const $ = (s, el = document) => el.querySelector(s);
export const $$ = (s, el = document) => [...el.querySelectorAll(s)];
export const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) el.append(c.nodeType ? c : document.createTextNode(c));
  return el;
};
export const uid = p => p + Math.random().toString(36).slice(2, 9);
export const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export const safeName = s => String(s).replace(/[\\/:*?"<>|]+/g, '_').trim() || 'untitled';

// 2026-11-09_1412 (local time) so repeated saves do not overwrite each other
export function dateStamp(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

let toastT;
// stay: true keeps the message up until the next toast (e.g. while a file is being written)
export function toast(msg, isError = false, { stay = false, ms } = {}) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false; t.className = 'toast' + (isError ? ' error' : '') + (stay ? ' busy' : '');
  clearTimeout(toastT);
  if (!stay) toastT = setTimeout(() => (t.hidden = true), ms ?? (isError ? 9000 : 2800));
}
const fmtSize = n => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

// ---- modal ----
let modalClose = null;
export function openModal(title, body, { onClose, wide } = {}) {
  $('#modalTitle').textContent = title;
  const b = $('#modalBody'); b.innerHTML = ''; b.append(body);
  $('#modal').hidden = false;
  $('#modal .modal-box').classList.toggle('wide', !!wide);
  modalClose = onClose || null;
}
export function closeModal() {
  if ($('#modal').hidden) return;
  $('#modal').hidden = true;
  const f = modalClose; modalClose = null;
  if (f) f();
}
export const modalOpen = () => !$('#modal').hidden;

// Promise-based choice dialog: resolves with the chosen button's value (or null if dismissed)
export function choose(title, message, buttons) {
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (done) return; done = true; closeModal(); resolve(v); };
    const body = h('div', {}, h('p', { style: 'margin-top:0;max-width:440px;line-height:1.45' }, message),
      h('div', { class: 'row', style: 'justify-content:flex-end' },
        buttons.map(b => h('button', { class: 'btn' + (b.primary ? ' primary' : ''), onclick: () => finish(b.value) }, b.label))));
    openModal(title, body, { onClose: () => finish(null) });
  });
}

// ---- drags ----
// Track a drag (mouse, trackpad, finger or pen: Pointer Events) until it is released. Safari/WebKit can miss the final mouseup
// (e.g. when a popover closes as the drag starts), which left drags "stuck" to the pointer, so a
// move with no button pressed, a lost window focus or a cancelled pointer also ends the drag.
// Pass the pointerdown event to keep tracking when the pointer leaves the dragged element.
// Returns a function that stops tracking without calling onEnd.
export function trackDrag(onMove, onEnd, startEvent) {
  const target = startEvent?.currentTarget, id = startEvent?.pointerId;
  const matches = e => id === undefined || e.pointerId === id;
  let done = false;
  const off = () => {
    window.removeEventListener('pointermove', move, true);
    window.removeEventListener('pointerup', pointerEnd, true);
    window.removeEventListener('pointercancel', pointerEnd, true);
    window.removeEventListener('blur', end);
    document.removeEventListener('visibilitychange', end);
    target?.removeEventListener('lostpointercapture', pointerEnd);
    if (target?.hasPointerCapture?.(id)) target.releasePointerCapture(id);
  };
  const end = e => { if (done) return; done = true; off(); onEnd(e); };
  const pointerEnd = e => { if (matches(e)) end(e); };
  const move = e => {
    if (!matches(e)) return;
    if (e.buttons === 0) end(e); else onMove(e);
  };
  window.addEventListener('pointermove', move, true);
  window.addEventListener('pointerup', pointerEnd, true);
  window.addEventListener('pointercancel', pointerEnd, true);
  window.addEventListener('blur', end);
  document.addEventListener('visibilitychange', end);
  if (target) {
    try {
      target.setPointerCapture(id);
      target.addEventListener('lostpointercapture', pointerEnd);
    } catch { /* window listeners still track the drag if capture is unavailable */ }
  }
  return () => { if (!done) { done = true; off(); } };
}

// ---- popover (small floating panel) ----
// Placed under its anchor, or with { beside: element } just outside that element (e.g. a plot card)
// so it does not cover the plot being changed. `sides` lists the preferred sides in order
// ('left', 'right', 'below', 'above'); the panel is lined up with the anchor (e.g. the click point)
// and an arrow points back at it.
let popEl = null, popAway = null;
// Double-click for touch and pen: two taps within 350 ms and 16 px (a mouse or trackpad gives a real dblclick).
export function onDoubleTap(el, handler) {
  let last = null;
  el.addEventListener('pointerup', e => {
    if (e.pointerType === 'mouse') return;
    const now = performance.now();
    if (last && now - last.t < 350 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 16) { last = null; handler(e); }
    else last = { t: now, x: e.clientX, y: e.clientY };
  });
}

export function closePopover() {
  if (popAway) { document.removeEventListener('pointerdown', popAway, true); popAway = null; }
  if (popEl) { popEl.remove(); popEl = null; }
}
export function popover(anchor, content, { beside, sides = ['right', 'left', 'below', 'above'] } = {}) {
  closePopover();
  popEl = h('div', { class: 'popover' }, content);
  document.body.append(popEl);
  const pw = popEl.offsetWidth, ph = popEl.offsetHeight, W = window.innerWidth, H = window.innerHeight;
  const clamp = (v, a, b) => Math.min(Math.max(v, a), Math.max(a, b));
  const r = anchor.getBoundingClientRect();
  const ax = (r.left + r.right) / 2, ay = (r.top + r.bottom) / 2; // point to line up with
  const c = beside?.isConnected ? beside.getBoundingClientRect() : null;
  const GAP = 12; // room for the arrow
  let left, top, side = null;
  if (c) {
    for (const sd of sides) {
      if (sd === 'left' && c.left - GAP - pw >= 8) { left = c.left - GAP - pw; top = clamp(ay - ph / 2, 8, H - ph - 8); }
      else if (sd === 'right' && c.right + GAP + pw <= W - 8) { left = c.right + GAP; top = clamp(ay - ph / 2, 8, H - ph - 8); }
      else if (sd === 'below' && c.bottom + GAP + ph <= H - 8) { top = c.bottom + GAP; left = clamp(ax - pw / 2, 8, W - pw - 8); }
      else if (sd === 'above' && c.top - GAP - ph >= 8) { top = c.top - GAP - ph; left = clamp(ax - pw / 2, 8, W - pw - 8); }
      else continue;
      side = sd; break;
    }
  }
  if (!side) {
    left = clamp(r.right - pw, 8, W - pw - 8);
    top = r.bottom + ph + 8 > H ? Math.max(8, r.top - ph - 4) : r.bottom + 4;
  }
  popEl.style.left = left + 'px'; popEl.style.top = top + 'px';
  // arrow on the side facing the plot, pointing at the anchor
  if (side) {
    popEl.classList.add('arrow-' + { left: 'right', right: 'left', below: 'top', above: 'bottom' }[side]);
    popEl.style.setProperty('--arrow', (side === 'left' || side === 'right' ? clamp(ay - top, 14, ph - 14) : clamp(ax - left, 14, pw - 14)) + 'px');
  }
  popEl.dataset.side = side || 'anchor';
  const el = popEl;
  setTimeout(() => {
    if (popEl !== el) return;
    popAway = e => { if (popEl && !popEl.contains(e.target) && e.target !== anchor) closePopover(); };
    document.addEventListener('pointerdown', popAway, true);
  });
  return popEl;
}

// "Done" for a popover: commits a value still being typed (its change event), then closes.
// mousedown is cancelled so the click lands on this button even if the panel redraws on change.
export function doneButton(label = 'Done') {
  return h('div', { class: 'pop-actions' }, h('button', {
    class: 'btn small primary',
    onmousedown: e => e.preventDefault(),
    onclick: () => { document.activeElement?.blur?.(); closePopover(); },
  }, label));
}

// ---- saving files ----
export const canPickLocation = () => typeof window.showSaveFilePicker === 'function';

const MIME = {
  json: ['application/json', 'Workspace / template (JSON)'], csv: ['text/csv', 'CSV table'], png: ['image/png', 'PNG image'],
  svg: ['image/svg+xml', 'SVG vector image'], pdf: ['application/pdf', 'PDF document'], fcs: ['application/octet-stream', 'FCS file'],
  zip: ['application/zip', 'Workspace with FCS files (zip)'],
  tflow: ['application/octet-stream', 'Thistle Flow file'],
};

function downloadBlob(name, blob) {
  const a = h('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a); a.click(); a.remove();
  // Safari on iPad first asks whether to download: keep the file available for a while
  setTimeout(() => URL.revokeObjectURL(a.href), 120000);
}

// Save a file. Where the browser supports it (Chrome/Edge), a native dialog lets the user pick
// the folder and name; elsewhere the browser's download handling applies.
// Returns the saved file name, or null if the user cancelled.
// data may be a function (sync or async) so slow content (e.g. a zip) is built after the
// location is chosen: browsers only allow the picker shortly after a click.
export async function saveFile(name, data, ext) {
  ext = ext || (name.split('.').pop() || '').toLowerCase();
  const [mime, desc] = MIME[ext] || ['application/octet-stream', 'File'];
  const toBlob = async () => { const d = typeof data === 'function' ? await data() : data; return d instanceof Blob ? d : new Blob([d], { type: mime }); };
  if (canPickLocation()) {
    let handle = null;
    try {
      handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: desc, accept: { [mime]: ['.' + ext] } }] });
    } catch (err) {
      if (err && err.name === 'AbortError') return null;
      console.warn('Save picker unavailable, falling back to download:', err);
    }
    if (handle) {
      // The browser has already created the (empty) file: say so until it is complete, and check it afterwards,
      // because a file on a USB stick or network drive takes a while and removing the drive early leaves it empty.
      toast(`Saving ${handle.name}… keep the drive connected until “Saved” appears.`, false, { stay: true });
      let blob = null;
      try {
        blob = await toBlob();
        const w = await handle.createWritable();
        await w.write(blob); await w.close();
        const f = handle.getFile ? await handle.getFile() : null;
        if (f && f.size !== blob.size) throw new Error(`only ${fmtSize(f.size)} of ${fmtSize(blob.size)} reached the file`);
        toast(`Saved ${handle.name} (${fmtSize(blob.size)}${f ? ', checked' : ''})`);
        return handle.name;
      } catch (err) {
        console.error('Saving failed', err);
        if (blob) downloadBlob(name, blob);
        toast(`Could not write ${handle.name}: ${err.message}. The file there may be empty or incomplete.` +
          (blob ? ' A copy was put in your Downloads folder instead.' : ''), true, { ms: 20000 });
        return null;
      }
    }
  }
  const blob = await toBlob();
  downloadBlob(name, blob);
  toast(`Saved ${name} (${fmtSize(blob.size)}) to your downloads`);
  return name;
}

// Save dialog with an editable, date-stamped file name (workspaces, templates).
// makeData() is called after the user confirms. Resolves with the saved name or null.
// ext may be a function (e.g. .zip or .json depending on a checkbox in `extra`); makeData may be async.
export function saveDialog({ title, baseName, ext = 'json', note, extra, makeData }) {
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (done) return; done = true; resolve(v); };
    const extOf = () => (typeof ext === 'function' ? ext() : ext);
    const suffixEl = h('span', { class: 'hint' }, `.${extOf()}`);
    const input = h('input', { type: 'text', value: `${safeName(baseName)}_${dateStamp()}`, style: 'flex:1;min-width:280px' });
    let saving = false;
    // the content (e.g. a zip of all the FCS files) is prepared while the dialog is open, so the file is
    // written as soon as its location is chosen instead of staying empty while it is built
    let prepared = null;
    const prepare = () => { prepared = Promise.resolve().then(makeData); prepared.catch(() => {}); };
    const go = async () => {
      const e = extOf();
      const name = safeName(input.value.replace(/\.(tflow|json|zip)$/i, '')) + '.' + e;
      saving = true;
      closeModal();
      try {
        const data = prepared;
        const saved = await saveFile(name, () => data, e);
        finish(saved);
      } catch (err) { toast('Could not save: ' + err.message, true); finish(null); }
    };
    input.addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
    const body = h('div', {},
      note ? h('div', { class: 'hint-box', style: 'margin:0 0 8px;max-width:520px' }, note) : null,
      h('div', { class: 'row' }, h('label', {}, 'File name'), input, suffixEl),
      extra || null,
      h('p', { class: 'hint' }, canPickLocation()
        ? 'Next, choose the folder to save in. The date and time are added so earlier saves are not overwritten.'
        : IS_IOS ? 'Safari asks to download the file, then saves it in the Files app (Downloads). The date and time are added so earlier saves are not overwritten.'
          : 'Your browser saves to its Downloads folder (or asks where, depending on its settings). The date and time are added so earlier saves are not overwritten.'),
      h('div', { class: 'row', style: 'justify-content:flex-end' },
        h('button', { class: 'btn', onclick: () => { closeModal(); } }, 'Cancel'),
        h('button', { class: 'btn primary', onclick: go }, canPickLocation() ? 'Choose location…' : 'Save')));
    body.addEventListener('change', e => { if (e.target === input) return; suffixEl.textContent = `.${extOf()}`; prepare(); });
    prepare();
    openModal(title, body, { onClose: () => { if (!saving) finish(null); } });
    setTimeout(() => { input.focus(); input.select(); }, 0);
  });
}

// Pick several files, or a whole folder (folder=true; works in Chrome, Edge, Firefox and Safari)
export function pickFiles({ accept = '', folder = false } = {}) {
  // iOS has no file type for .fcs, so an extension filter would grey the files out
  if (IS_IOS && /\.(fcs|tflow)/i.test(accept)) accept = '';
  for (const old of document.querySelectorAll('input.file-input')) old.remove();
  return new Promise(resolve => {
    const inp = h('input', { type: 'file', accept, multiple: true, class: 'file-input', onchange: () => { resolve([...inp.files]); inp.remove(); } });
    if (folder) inp.setAttribute('webkitdirectory', '');
    // no 'cancel' handler: Firefox may report cancel before the chosen files arrive
    document.body.append(inp); inp.click();
  });
}

// Pixel scale for a high-resolution PNG export: about 3× (300 dpi at figure size), reduced when the image
// would exceed what the browser can draw (iPad Safari: 16.7 million pixels per canvas, 16,384 px per side).
export function exportScale(w, h, ios = IS_IOS) {
  const maxPx = ios ? 16.7e6 : 120e6, maxSide = ios ? 16384 : 32767;
  return Math.max(0.5, Math.min(3, Math.sqrt(maxPx / Math.max(1, w * h)), maxSide / Math.max(1, w, h)));
}

// Read a user-picked text file
export function pickFile(accept) {
  for (const old of document.querySelectorAll('input.file-input')) old.remove();
  return new Promise(resolve => {
    const inp = h('input', { type: 'file', accept: IS_IOS && /\.(fcs|tflow)/i.test(accept || '') ? '' : accept, class: 'file-input', onchange: () => { resolve(inp.files[0] || null); inp.remove(); } });
    document.body.append(inp); inp.click();
  });
}
