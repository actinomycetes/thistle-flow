// Thistle Flow application controller.
import { parseFCS, writeFCS, exportRanges } from './fcs.js';
import { Sample, invertMatrix } from './model.js';
import { defaultTransformFor, scaleProblem } from './transforms.js';
import { COLOR_SCHEMES, GATE_COLORS, STAT_DEFS, missingPhrase, populationStats, statValue, formatStat, exportStat, fmtPct, gateChannels, pickGeom, isCustom, customSampleKeys, isGrouped, isOneD, gateFor, quadMode } from './gates.js';
import { PlotView, buildSpec, plotGateName, shortLabel, subsampleIdx, overlayColor, QUAD_NUM, PLOT_SIZES, EVENT_LIMITS } from './plotview.js';
import { renderPlot, prepareCanvas, SERIES_COLORS, THEMES, PLOT_KINDS, HIST_OFFSETS, DOT_SIZES, DEFAULT_DOT, normalizeKind } from './render.js';
import { renderSVG, renderPDF } from './vector.js';
import { demoFiles } from './demo.js';
import { $, $$, h, uid, esc, safeName, dateStamp, toast, openModal, closeModal, modalOpen, choose, popover, closePopover, doneButton, trackDrag, saveFile, saveDialog, pickFile, pickFiles, onDoubleTap, IS_IOS, exportScale } from './ui.js';
import { createZip, readZip, isZip } from './zip.js';
import { Workspace, FILE_EXT, checkThistleFlowFile } from './workspace.js';
// Files that "Load workspace" / "Apply template" accept: .tflow, and the older .json / .zip
const OPEN_ACCEPT = '.tflow,.json,.zip';
import { renderProperties } from './properties.js';
import { FigureView, batchGrid } from './figureview.js';
import { CompPreview } from './compview.js';
import { APP_NAME, APP_VERSION } from './version.js';
import { sessionSupported, openSessionChannel, writeSession, readSession, clearSession } from './session.js';

const MODE_NAMES = { gating: 'Gating', comp: 'Compensation', layout: 'Layout', stats: 'Statistics', properties: 'Properties' };
const fmtEvents = n => (n ? n.toLocaleString() : 'All');

const app = {
  workspaces: [],
  ws: null,
  tool: 'select',
  gateEditMode: 'all', // 'all': gate edits apply to every sample; 'sample': only to the active sample
  views: new Map(),
  figDrawing: null, // id of the Layout figure whose Range-gate tool is active
  theme: 'light',
  toast,
};
app.version = APP_VERSION;
window.thistleFlow = app; // handy for debugging from the console

app.activeSample = () => app.ws.activeSample();
// Samples picked with Ctrl/⌘- or Shift-click for a quick overlay in the Gating plots (null if fewer than 2)
app.overlaySamples = () => {
  const ws = app.ws, ids = new Set(ws.selSamples || []);
  const list = ws.samples.filter(s => ids.has(s.id));
  return list.length > 1 ? list : null;
};

function sampleClicked(s, e) {
  const ws = app.ws;
  const cur = new Set(ws.selSamples?.length ? ws.selSamples : [ws.activeId].filter(Boolean));
  if (e.shiftKey && ws.activeId) {
    const a = ws.samples.findIndex(x => x.id === ws.activeId), b = ws.samples.indexOf(s);
    ws.selSamples = ws.samples.slice(Math.min(a, b), Math.max(a, b) + 1).map(x => x.id);
  } else if (e.ctrlKey || e.metaKey) {
    if (cur.has(s.id)) cur.delete(s.id); else cur.add(s.id);
    if (!cur.size) cur.add(s.id);
    if (!cur.has(ws.activeId)) ws.activeId = [...cur][0];
    ws.selSamples = ws.samples.filter(x => cur.has(x.id)).map(x => x.id);
  } else {
    ws.activeId = s.id;
    ws.selSamples = [];
  }
  renderAll();
}

// Show the previous (-1) or next (+1) sample in the list: ▲▼ in the Samples header, beside
// "Active sample", and the ↑ ↓ keys. Stops at the ends; leaves any multi-sample overlay.
function stepSample(d) {
  const ws = app.ws;
  if (!ws.samples.length) return;
  const i = ws.samples.findIndex(x => x.id === ws.activeId);
  const j = Math.max(0, Math.min(ws.samples.length - 1, (i < 0 ? 0 : i + d)));
  if (j === i && !ws.selSamples?.length) return;
  ws.activeId = ws.samples[j].id;
  ws.selSamples = [];
  renderAll();
  document.querySelector(`#sampleList li[data-sample="${ws.activeId}"]`)?.scrollIntoView({ block: 'nearest' });
}
app.stepSample = stepSample;
function sampleStepButtons(cls = 'icon') {
  const ws = app.ws, i = ws.samples.findIndex(x => x.id === ws.activeId), n = ws.samples.length;
  return [
    h('button', { class: cls + ' sample-step', title: 'Previous sample (↑)', disabled: n < 2 || i <= 0, onclick: e => { e.stopPropagation(); stepSample(-1); } }, '▲'),
    h('button', { class: cls + ' sample-step', title: 'Next sample (↓)', disabled: n < 2 || i >= n - 1, onclick: e => { e.stopPropagation(); stepSample(1); } }, '▼'),
  ];
}

// ---------- persistence of per-viewer UI preferences (best effort) ----------
const pref = {
  get(k, d) { try { const v = localStorage.getItem('tf-' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('tf-' + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
};

// ---------- theme ----------
// Same convention as Thistle Plot: dark by default, 🌙 shown in dark mode and ☀️ in light mode
// Only an explicit click is remembered ('themeChoice'); the old 'theme' key also stored the
// automatic choice of earlier versions, which kept some viewers in light mode, so it is ignored.
function applyTheme(t, { remember = false } = {}) {
  app.theme = t;
  document.documentElement.dataset.theme = t;
  $('#btnTheme').textContent = t === 'dark' ? '🌙' : '☀️';
  $('#btnTheme').title = `Switch to ${t === 'dark' ? 'light' : 'dark'} mode (exports always use a white background)`;
  if (remember) pref.set('themeChoice', t);
}

// ---------- workspaces (tabs) ----------
function newWorkspace(name) {
  const ws = new Workspace(name);
  app.workspaces.push(ws);
  switchWorkspace(ws);
  return ws;
}

function switchWorkspace(ws) {
  if (app.ws) app.ws.commit();
  app.ws = ws;
  closePopover();
  renderAll();
}

function renderWsTabs() {
  const nav = $('#wsTabs');
  nav.innerHTML = '';
  for (const ws of app.workspaces) {
    nav.append(h('div', {
      class: 'ws-tab' + (ws === app.ws ? ' active' : ''),
      title: `${ws.name} — ${ws.samples.length} sample(s)${ws.dirty ? ' · unsaved changes' : ''}\nDouble-click to rename`,
      onclick: () => { if (ws !== app.ws) switchWorkspace(ws); },
      ondblclick: () => { const n = prompt('Workspace name', ws.name); if (n && n.trim()) { ws.name = n.trim(); renderWsTabs(); } },
    },
      h('span', { class: 'ws-name' }, ws.name), ws.dirty ? h('span', { class: 'ws-dirty', title: 'Unsaved changes' }, '●') : null,
      h('button', { class: 'icon', title: 'Close workspace', onclick: e => { e.stopPropagation(); closeWorkspace(ws); } }, '×')));
  }
  nav.append(h('button', { class: 'ws-add', title: 'New workspace tab (load another group of samples)', onclick: () => newWorkspace() }, '+'));
}

async function closeWorkspace(ws) {
  if (ws !== app.ws) switchWorkspace(ws);
  ws.commit();
  const choice = await choose('Close workspace', `Save “${ws.name}” before closing? Unsaved gates, settings and edits will be lost.`, [
    { label: 'Cancel', value: 'cancel' }, { label: 'Don’t save', value: 'discard' }, { label: 'Save…', value: 'save', primary: true }]);
  if (!choice || choice === 'cancel') return;
  if (choice === 'save' && !(await app.saveWorkspace(ws))) return;
  const i = app.workspaces.indexOf(ws);
  app.workspaces.splice(i, 1);
  if (!app.workspaces.length) newWorkspace();
  else switchWorkspace(app.workspaces[Math.max(0, i - 1)]);
}

// ---------- kept session (IndexedDB): survives a refresh or a closed tab ----------
// Every change is copied to this browser shortly after it is made; the next visit reopens it.
// Not inside another page (Thistle Notebook embeds Thistle Flow and loads its own data into it).
const EMBEDDED = (() => { try { return window.top !== window.self; } catch { return true; } })();
const KEEP = !EMBEDDED && sessionSupported() && !/[?&]nosession\b/.test(location.search);
const fileKeys = new WeakMap(); // sample.source -> key of its stored copy
let restoreDone = !KEEP, keptJSON = null, keepT = null, keepBusy = false, keepWarned = false, keptChangedElsewhere = false;
const keptSessionChannel = KEEP ? openSessionChannel() : null;
if (keptSessionChannel) keptSessionChannel.onmessage = () => { keptChangedElsewhere = true; };

function sessionMeta() {
  const workspaces = app.workspaces.map(ws => ({
    data: (({ saved, ...d }) => d)(ws.serialize()), // without the save time, so an unchanged workspace compares equal
    files: [...ws.sourceEntries()].map(([f, sampleKeys]) => {
      if (!fileKeys.has(f)) fileKeys.set(f, uid('f'));
      return { key: fileKeys.get(f), name: f.name, sampleKeys };
    }),
    dirty: !!ws.dirty,
  }));
  return { workspaces, active: Math.max(0, app.workspaces.indexOf(app.ws)), appVersion: APP_VERSION };
}
// true when what is on screen is already kept (so leaving the page loses nothing)
function sessionKept() {
  if (!KEEP || !restoreDone) return false;
  try { return !keepBusy && !keptChangedElsewhere && keptJSON === JSON.stringify(sessionMeta()); } catch { return false; }
}
async function keepNow() {
  if (!KEEP || !restoreDone) return;
  if (keepBusy) { keepSoon(); return; }
  let meta, json;
  try { meta = sessionMeta(); json = JSON.stringify(meta); } catch (err) { console.warn(err); return; }
  if (json === keptJSON) return;
  const sources = new Map();
  app.workspaces.forEach(ws => ws.sourceFiles().forEach(f => sources.set(fileKeys.get(f), f.data)));
  keepBusy = true;
  try {
    await writeSession({ ...JSON.parse(json), savedAt: Date.now() }, sources);
    keptJSON = json;
    keptChangedElsewhere = false;
    keptSessionChannel?.postMessage('saved');
  } catch (err) {
    console.warn('Could not keep the session in this browser', err);
    if (!keepWarned) { keepWarned = true; toast('This browser could not keep a copy of your work (storage full or blocked). Save the workspace to keep it.', true); }
  } finally { keepBusy = false; }
}
function keepSoon(delay = 800) { if (!KEEP || !restoreDone) return; clearTimeout(keepT); keepT = setTimeout(keepNow, delay); }
app.keepNow = keepNow;
app.sessionKept = sessionKept;

async function restoreSession() {
  if (!KEEP) return;
  let kept = null;
  try { kept = await readSession(); } catch (err) { console.warn('Could not read the kept session', err); }
  if (window.TF_RESTORE_DELAY) await new Promise(r => setTimeout(r, window.TF_RESTORE_DELAY)); // tests: a slow restore
  try {
    const useful = kept?.meta.workspaces.filter(w => w.files.length || (w.data.gates || []).length || (w.data.plots || []).length);
    if (useful?.length) {
      const errors = [];
      // Reading the kept copy can take a moment (large files, a slow disk). If the user has already opened or
      // started something meanwhile (e.g. dropped a workspace right after the page loaded), never replace it:
      // the previous session comes back in extra tabs next to it.
      const started = app.workspaces.filter(w => w.samples.length || w.engine.list().length || w.figures.length);
      const current = app.ws;
      app.workspaces = started.slice();
      for (const w of useful) {
        const ws = new Workspace(w.data.name);
        app.workspaces.push(ws);
        const byBuffer = new Map();
        const items = w.files.filter(f => kept.files.has(f.key)).map(f => {
          const buffer = bufferOf(kept.files.get(f.key));
          byBuffer.set(buffer, f.key);
          return { name: f.name, buffer, sampleKeys: Workspace.storedSampleKeys(w.data, f) };
        });
        errors.push(...addSamples(ws, items).errors);
        ws.samples.forEach(s => fileKeys.set(s.source, byBuffer.get(s.source.data.buffer)));
        ws.deserialize(w.data);
        ws.rebase(); ws.dirty = !!w.dirty;
      }
      app.ws = started.length ? (started.includes(current) ? current : started[0])
        : app.workspaces[Math.min(kept.meta.active || 0, app.workspaces.length - 1)];
      renderAll();
      showRestoreNote(kept.meta.savedAt, started.length > 0);
      if (errors.length) toast('Some kept files could not be read: ' + errors.join('; '), true);
    }
  } catch (err) {
    console.error(err);
    toast('Your last session could not be reopened: ' + err.message, true);
  }
  restoreDone = true;
  keptJSON = null;
  keepSoon(0);
}

// A small notice after reopening, with the way back to an empty start.
function showRestoreNote(savedAt, besides = false) {
  const when = savedAt ? new Date(savedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
  const note = h('div', { class: 'restore-note', role: 'status' },
    h('span', {}, besides
      ? `Your last session${when ? ` (${when})` : ''} was reopened in extra tabs, next to what you opened. It is kept in this browser only; save a .tflow file to keep or share it.`
      : `Reopened your last session${when ? ` (${when})` : ''}. It is kept in this browser only; save a .tflow file to keep or share it.`),
    h('button', { class: 'btn small', onclick: () => note.remove() }, 'OK'),
    // next to work just opened, "Start fresh" would remove that too: the extra tabs can be closed with × instead
    besides ? null : h('button', { class: 'btn small', onclick: async () => { note.remove(); await startFresh(); } }, 'Start fresh'));
  document.body.append(note);
  setTimeout(() => note.isConnected && note.classList.add('fade'), 15000);
  setTimeout(() => note.remove(), 16000);
}
async function startFresh() {
  if (app.workspaces.some(w => w.samples.length || w.engine.list().length) &&
    !confirm('Close all workspaces and start with an empty one? Anything not saved as a .tflow file will be lost.')) return;
  try {
    await clearSession();
    keptSessionChannel?.postMessage('cleared');
  } catch (err) { console.warn(err); }
  keptJSON = null;
  app.workspaces = [];
  newWorkspace('Workspace 1');
}
app.startFresh = startFresh;

// ---------- undo / redo ----------
let commitT = null;
app.scheduleCommit = (delay = 0) => {
  clearTimeout(commitT);
  commitT = setTimeout(() => { if (app.ws.commit()) renderWsTabs(); updateUndoButtons(); keepSoon(); }, delay);
};
function updateUndoButtons() {
  const m = app.ws.tab;
  $('#btnUndo').disabled = !app.ws.canUndo(m) && app.ws.snapshot(m) === app.ws.last[m];
  $('#btnRedo').disabled = !app.ws.canRedo(m);
  $('#btnUndo').title = `Undo in ${MODE_NAMES[m]} (Ctrl+Z)`;
  $('#btnRedo').title = `Redo in ${MODE_NAMES[m]} (Ctrl+Shift+Z)`;
}
function undo() {
  const m = app.ws.tab;
  if (app.ws.undoStep(m)) renderAll(); else toast(`Nothing to undo in ${MODE_NAMES[m]}`);
}
function redo() {
  const m = app.ws.tab;
  if (app.ws.redoStep(m)) renderAll(); else toast(`Nothing to redo in ${MODE_NAMES[m]}`);
}

// ---------- loading ----------
// Parse FCS files into a workspace (no rendering). An optional dataset index to sample key
// mapping selects the datasets referenced by a workspace and restores their saved keys.
function addSamples(ws, items) {
  const errors = [], added = [];
  const usedKeys = new Set(ws.samples.map(s => s.key));
  for (const { name, buffer, sampleKeys } of items) {
    try {
      const source = { name, data: new Uint8Array(buffer) };
      const datasets = parseFCS(buffer, name);
      for (const ds of datasets) {
        const savedKey = sampleKeys?.[ds.dataset];
        if (sampleKeys && !savedKey) continue;
        if (!ds.events) { errors.push(`${ds.name}: no events`); continue; }
        const sample = new Sample(ds);
        sample.source = source;
        sample.key = savedKey ?? ds.name;
        while (usedKeys.has(sample.key)) sample.key = `${ds.name} (${uid('')})`;
        usedKeys.add(sample.key);
        ws.samples.push(sample); added.push(sample);
      }
      if (sampleKeys && Object.keys(sampleKeys).some(i => !datasets[i])) {
        errors.push(`${name}: the file does not contain every requested dataset`);
      }
    } catch (err) { console.error(err); errors.push(`${name}: ${err.message}`); }
  }
  if (!ws.activeId && ws.samples.length) ws.activeId = ws.samples[0].id;
  ws.refreshAutoTransforms();
  ws.engine.invalidate();
  ws.rebase(); ws.dirty = true; // loading data is not an undoable step
  return { added, errors };
}

const bufferOf = u8 => (u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength ? u8.buffer : u8.slice().buffer);

async function loadBuffers(items) {
  const ws = app.ws;
  const { added, errors } = addSamples(ws, items);
  if (!ws.plots.length && ws.samples.length) defaultPlots(ws);
  ws.rebase();
  if (errors.length) toast('Could not load: ' + errors.join('; '), true);
  else toast(`Loaded ${added.length} sample(s) into “${ws.name}”`);
  renderAll();
  warnOldFCS(added);
}

// FCS 2.0 files usually hold each channel as a 10-bit (1,024-level) number, often after log
// amplification: much less resolution and dynamic range than FCS 3.x, so say so once per load.
function fcsVersion(s) { const m = /FCS(\d+\.\d+)/.exec(s.version || ''); return m ? +m[1] : NaN; }
function warnOldFCS(samples) {
  const old = samples.filter(s => fcsVersion(s) < 3);
  const notes = samples.filter(s => s.warnings?.length);
  if (!old.length) { if (notes.length) fileNotes(notes); return; }
  const fl = s => s.params.filter(p => !/^(FSC|SSC|FS|SS|BSC|TIME)/i.test(p.name));
  const levels = Math.max(...old.flatMap(s => fl(s).map(p => p.range)).filter(Number.isFinite), 0);
  const logAmp = old.some(s => fl(s).some(p => p.ampE[0] > 0));
  const list = h('ul', {}, old.slice(0, 8).map(s => h('li', {}, `${s.name} (${s.version.trim()})`)), old.length > 8 ? h('li', {}, `… and ${old.length - 8} more`) : '');
  const body = h('div', { style: 'max-width:520px;line-height:1.45' },
    h('p', { style: 'margin-top:0' }, `${old.length === 1 ? 'This file is' : `${old.length} files are`} in the older FCS 2 format:`), list,
    h('p', {}, `FCS 2 files store each channel with far fewer levels${levels ? ` (here up to ${levels.toLocaleString()} channels per parameter)` : ''} than FCS 3.x (usually 262,144 or more, often as floating point)${logAmp ? ', and the fluorescence data were log-amplified by the instrument' : ''}. Expect lower resolution and dynamic range: populations can look banded or stepped, especially near zero, negative values are lost, and compensation and biexponential display are less accurate.`),
    h('p', {}, 'If you can, export the data again from the instrument software as FCS 3.0 or 3.1. The files have been loaded and can be analysed as they are.'),
    notes.length ? noteList(notes) : '',
    h('div', { class: 'row', style: 'justify-content:flex-end' }, h('button', { class: 'btn primary', onclick: () => closeModal() }, 'OK')));
  openModal('Older FCS format', body);
}
// Problems found while reading files (inconsistent offsets, fewer events than $TOT, unusable $COMP…)
function noteList(samples) {
  return h('div', {}, h('p', {}, h('b', {}, 'Notes from reading the files:')),
    h('ul', {}, samples.flatMap(s => s.warnings.map(w => h('li', {}, `${s.name}: ${w}`)))));
}
function fileNotes(samples) {
  openModal('Notes on the loaded files', h('div', { style: 'max-width:560px;line-height:1.45' }, noteList(samples),
    h('p', {}, 'The files were loaded; check these samples before relying on their results.'),
    h('div', { class: 'row', style: 'justify-content:flex-end' }, h('button', { class: 'btn primary', onclick: () => closeModal() }, 'OK'))));
}

async function readFiles(files) {
  return Promise.all([...files].map(async f => ({ name: f.name, buffer: await f.arrayBuffer() })));
}

async function loadFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  toast(`Reading ${files.length} file(s)…`);
  await loadBuffers(await readFiles(files));
}

// Starting plots: FSC-A vs SSC-A (cells), FSC-A vs FSC-H (singlets) and, if there is a time
// channel, Time vs SSC-A (acquisition stability)
function defaultPlots(ws) {
  const s = ws.samples[0];
  const chans = s.channelNames;
  const find = re => chans.find(c => re.test(c));
  const fsc = find(/^FSC.*-A$/i) || find(/^FSC/i) || find(/^FS/i) || chans[0];
  const ssc = find(/^SSC.*-A$/i) || find(/^SSC/i) || find(/^(BSC|SS)/i) || chans[1] || chans[0];
  const add = (x, y) => ws.plots.push({ id: uid('p'), pop: null, x, y, kind: 'pseudo' });
  add(fsc, ssc);
  const fscH = find(/^FSC.*-H$/i) || find(/^FSC.*HEIGHT/i) || find(/^FS.*H$/i);
  const sscH = find(/^SSC.*-H$/i) || find(/^SSC.*HEIGHT/i);
  const fscW = find(/^FSC.*-W$/i) || find(/^FSC.*WIDTH/i);
  if (fscH && fscH !== fsc) add(fsc, fscH);
  else if (sscH && sscH !== ssc) add(ssc, sscH);
  else if (fscW) add(fsc, fscW);
  const time = chans.find(c => /^time$/i.test(c)) || find(/^time|time$/i);
  if (time) add(time, ssc);
}

// ---------- clear ----------
async function clearSamples() {
  const ws = app.ws;
  if (!ws.samples.length) return toast('No samples to clear');
  const choice = await choose('Clear samples', `Remove all ${ws.samples.length} sample(s) from “${ws.name}”? The FCS files on your computer are not affected.`, [
    { label: 'Cancel', value: null },
    { label: 'Start fresh (also remove gates and plots)', value: 'all' },
    { label: 'Remove samples, keep gates and plots', value: 'samples', primary: true }]);
  if (!choice) return;
  if (choice === 'all') {
    const fresh = new Workspace(ws.name);
    app.workspaces[app.workspaces.indexOf(ws)] = fresh;
    app.ws = fresh;
  } else {
    ws.samples = [];
    ws.activeId = null;
    ws.engine.invalidate();
    ws.figures.forEach(f => { if (f.series) f.series = []; });
    ws.refreshAutoTransforms();
    ws.rebase(); ws.dirty = true;
  }
  renderAll();
  toast(choice === 'all' ? 'Workspace cleared' : 'Samples removed — gates and plots are kept for the next files you load');
}

// ---------- sample list ----------
function renderSamples() {
  const ws = app.ws;
  const ul = $('#sampleList');
  ul.innerHTML = '';
  $('#sampleCount').textContent = ws.samples.length ? `(${ws.samples.length})` : '';
  $('#sampleStep').replaceChildren(...(ws.samples.length > 1 ? sampleStepButtons() : []));
  $('#dropHint').style.display = ws.samples.length ? 'none' : '';
  const overlay = app.overlaySamples();
  for (const s of ws.samples) {
    const compTag = s.spill ? h('span', { class: 'badge' + (s.compEnabled ? '' : ' off'), title: 'Compensation' }, s.compEnabled ? 'comp' : 'uncomp') : null;
    const oi = overlay ? overlay.indexOf(s) : -1;
    ul.append(h('li', {
      'data-sample': s.id,
      class: (s.id === ws.activeId ? 'active' : '') + (oi >= 0 ? ' in-overlay' : ''),
      title: 'Click: show this sample · Ctrl/⌘-click or Shift-click: overlay several samples in the Gating plots',
      onclick: e => sampleClicked(s, e),
      onmousedown: e => { if (e.shiftKey) e.preventDefault(); }, // no text selection on Shift-click
    },
      h('span', { class: 'drag-handle', title: 'Drag to change the order of the samples', onpointerdown: e => startSampleDrag(e, s), onclick: e => e.stopPropagation() }, '☰'),
      h('div', { class: 'meta' },
        h('div', { class: 'name', title: s.name }, oi >= 0 ? h('span', { class: 'ov-swatch', style: `background:${overlayColor(oi, ws.palette)}` }) : null, s.name),
        h('div', { class: 'sub' }, `${s.events.toLocaleString()} events · ${s.params.length} par · ${s.version}`, compTag,
          ws.engine.list().some(g => isCustom(g, s)) ? h('span', { class: 'badge custom', title: 'Some gates are adjusted for this sample' }, '✎ gates') : null),
        h('div', { class: 'sub', title: s.instrument }, s.instrument)),
      h('button', { class: 'icon', title: 'Properties', onclick: e => { e.stopPropagation(); ws.activeId = s.id; switchTab('properties'); } }, 'ⓘ'),
      h('button', { class: 'icon', title: 'Replace this sample’s FCS file (keeps gates and settings)', onclick: async e => {
        e.stopPropagation();
        const f = await pickFile('.fcs,.FCS,.lmd,.LMD');
        if (f) { await replaceSampleFile(ws, s, f); renderAll(); }
      } }, '⇄'),
      h('button', { class: 'icon', title: 'Remove sample', onclick: e => { e.stopPropagation(); removeSample(s.id); } }, '×')));
  }
}

// Reorder samples by dragging the ☰ handle (mouse events, so the file-drop overlay is not triggered)
function startSampleDrag(e, s) {
  if (e.button !== 0) return;
  e.preventDefault(); e.stopPropagation();
  const ws = app.ws, ul = $('#sampleList');
  const items = [...ul.children];
  const from = ws.samples.indexOf(s);
  let to = from;
  items[from]?.classList.add('dragging');
  document.body.classList.add('reordering');
  const move = ev => {
    // insertion index from the pointer position relative to the middle of each row
    to = items.length;
    for (let i = 0; i < items.length; i++) { const r = items[i].getBoundingClientRect(); if (ev.clientY < r.top + r.height / 2) { to = i; break; } }
    items.forEach((li, i) => { li.classList.toggle('drop-before', i === to && to !== from && to !== from + 1); li.classList.toggle('drop-after', to === items.length && i === items.length - 1 && from !== items.length - 1); });
  };
  const up = () => {
    document.body.classList.remove('reordering');
    items.forEach(li => li.classList.remove('dragging', 'drop-before', 'drop-after'));
    const target = to > from ? to - 1 : to;
    if (target === from) return;
    ws.samples.splice(from, 1);
    ws.samples.splice(target, 0, s);
    ws.dirty = true;
    renderAll();
  };
  trackDrag(move, up);
}

function removeSample(id) {
  const ws = app.ws;
  ws.samples = ws.samples.filter(s => s.id !== id);
  if (ws.selSamples) ws.selSamples = ws.selSamples.filter(x => x !== id);
  ws.engine.invalidate(id);
  for (const f of ws.figures) if (f.series) f.series = f.series.filter(se => se.sampleId !== id);
  if (ws.activeId === id) ws.activeId = ws.samples[0]?.id || null;
  ws.rebase(); ws.dirty = true; // loading data is not an undoable step
  renderAll();
}

// ---------- gate tree ----------
function renderGatePalette(ws) {
  const colors = ws.palette || GATE_COLORS;
  const apply = palette => {
    const groups = new Map();
    ws.engine.list().forEach((gate, i) => {
      const key = gate.group || gate.id;
      if (!groups.has(key)) groups.set(key, palette[i % palette.length]);
      gate.color = groups.get(key);
    });
    ws.palette = palette.slice();
    renderAll();
  };
  const selected = Object.keys(COLOR_SCHEMES).find(k => COLOR_SCHEMES[k].every((c, i) => c === colors[i])) || 'Custom';
  const menu = h('select', { 'aria-label': 'Gate and overlay colour scheme', onchange: e => apply(COLOR_SCHEMES[e.target.value]) },
    Object.keys(COLOR_SCHEMES).map(k => h('option', { selected: k === selected }, k)),
    selected === 'Custom' ? h('option', { selected: true, disabled: true }, 'Custom') : null);
  $('#gatePalette').replaceChildren(menu, ...colors.map((color, i) => h('input', {
    type: 'color', value: color, 'aria-label': 'Palette colour ' + (i + 1),
    onchange: e => { const edited = colors.slice(); edited[i] = e.target.value; apply(edited); },
  })));
}

function seriesColor(ws, series) {
  const i = SERIES_COLORS.indexOf(series.color);
  return ws.palette && !series.customColor && i >= 0 ? ws.palette[i] : series.color;
}

function renderGateTree() {
  const ws = app.ws, eng = ws.engine;
  renderGatePalette(ws);
  const root = $('#gateTree');
  root.innerHTML = '';
  const s = ws.activeSample();
  const node = g => {
    const id = g ? g.id : null;
    let pct = '', count = '', why = '';
    if (s) {
      const st = id ? populationStats(eng, s, id) : { count: s.events, available: true };
      if (!st.available) why = missingPhrase(st.missing); // not measured: never "0"
      else { count = st.count.toLocaleString(); pct = id ? fmtPct(st.pctParent) : ''; }
    }
    const row = h('div', {
      class: 'node' + (ws.selectedGate === id && id ? ' selected' : ''),
      onclick: () => app.selectGate(id),
      ondblclick: () => { if (g) app.renameGate(g); },
      title: id ? eng.fullName(id) : 'All Events',
    },
      h('span', { class: 'swatch', style: `background:${g ? g.color : '#999'}` }),
      h('span', { class: 'gname' }, g ? (g.type === 'quad' && QUAD_NUM[g.q] ? `${QUAD_NUM[g.q]} · ${g.name}` : g.name) : 'All Events'),
      g && customSampleKeys(g).length ? h('span', {
        class: 'custom-mark' + (s && isCustom(g, s) ? ' here' : ''),
        title: `Adjusted for ${customSampleKeys(g).length} sample(s): ${ws.samples.filter(x => isCustom(g, x)).map(x => x.name).join(', ')}${s && isCustom(g, s) ? ' (including this one)' : ''}`,
      }, `✎${customSampleKeys(g).length}`) : null,
      why ? h('span', { class: 'gpct', title: why }, '–') : h('span', { class: 'gpct' }, pct ? `${pct} · ${count}` : count),
      h('button', { class: 'icon', title: 'Open plot of this population', onclick: e => { e.stopPropagation(); openPopulationPlot(id); } }, '＋'),
      s ? h('button', { class: 'icon', disabled: !!why,
        title: why ? `Cannot be exported (FCS): ${why}` : 'Export events of this population (FCS)',
        onclick: e => { e.stopPropagation(); exportPopulation(s, id); } }, '⤓') : null,
      g ? h('button', { class: 'icon', title: 'Move under another population… (e.g. put Singlets inside Lymphocytes)', onclick: e => { e.stopPropagation(); moveGateMenu(g, e.currentTarget); } }, '↳') : null,
      g ? h('button', { class: 'icon', title: 'Delete gate', onclick: e => { e.stopPropagation(); deleteGate(g.id); } }, '×') : null);
    const kids = eng.children(id);
    const li = h('li', {}, row);
    if (kids.length) li.append(h('ul', {}, kids.map(node)));
    return li;
  };
  root.append(h('ul', {}, node(null)));
}

app.renameGate = g => {
  const name = prompt('Gate name', g.name);
  if (name && name.trim()) { g.name = name.trim(); renderAll(); }
};

function deleteGate(id) {
  const ws = app.ws, eng = ws.engine;
  const g = eng.get(id); if (!g) return;
  const nKids = eng.list().filter(x => eng.path(x.id).some(p => p.id === id)).length - 1;
  if (nKids > 0 && !confirm(`Delete "${g.name}" and its ${nKids} descendant gate(s)?`)) return;
  eng.remove(id);
  const exists = gid => !gid || eng.get(gid);
  ws.plots.forEach(p => { if (!exists(p.pop)) p.pop = g.parent && exists(g.parent) ? g.parent : null; });
  ws.figures.forEach(f => { if (!exists(f.pop)) f.pop = null; (f.series || []).forEach(se => { if (!exists(se.pop)) se.pop = null; }); });
  if (ws.statsCfg.pops) ws.statsCfg.pops = ws.statsCfg.pops.filter(exists);
  if (!exists(ws.selectedGate)) ws.selectedGate = null;
  renderAll();
}

function openPopulationPlot(id) {
  const ws = app.ws;
  const g = id ? ws.engine.get(id) : null;
  const base = ws.plots.find(p => p.id === ws.focusedPlot) || ws.plots[0];
  ws.plots.push({ id: uid('p'), pop: id, x: g?.x || base?.x || ws.allChannels()[0], y: g ? (g.y || null) : (base?.y ?? null), kind: 'pseudo' });
  switchTab('gating');
}

function exportPopulation(s, gateId) {
  const ws = app.ws;
  // A gate (or a gate above it) that needs a channel this sample lacks is not measured: a 0-event file would read as a
  // measured empty population (re-review, v0.21.1). A measurable empty gate still exports a valid 0-event file.
  const missing = gateId ? ws.engine.missingChannels(s, gateId) : [];
  if (missing.length) { toast(`Cannot export: ${missingPhrase(missing, s.name)}.`, true); return false; }
  const pop = ws.engine.population(s, gateId);
  const cols = s.raw.map(c => { const o = new Float32Array(pop.count); for (let i = 0; i < pop.count; i++) o[i] = c[pop.idx[i]]; return o; });
  // carry over (edited) metadata; layout keywords are rewritten by the writer
  const extra = {};
  for (const [k, v] of Object.entries(s.text)) {
    if (Sample.isStructural(k) || /^\$P\d+[NS]$/.test(k) || /^(\$SPILLOVER|SPILL|SPILLOVER|\$COMP)$/.test(k)) continue;
    extra[k] = v;
  }
  if (s.spill) {
    extra['$SPILLOVER'] = [s.spill.names.length, ...s.spill.names, ...s.spill.matrix.flat()].join(',');
    if (s.compEnabled) { if ('APPLY_COMPENSATION' in extra) extra['APPLY_COMPENSATION'] = 'TRUE'; }
    else extra['APPLY_COMPENSATION'] = 'FALSE';
  }
  const popName = gateId ? ws.engine.fullName(gateId).replace(/[\\/:*?"<>|]+/g, '_') : 'All';
  extra['$FIL'] = `${s.name.replace(/\.fcs$/i, '')}_${popName}.fcs`;
  const buf = writeFCS({ names: s.channelNames, labels: s.params.map(p => p.label), columns: cols, ranges: exportRanges(s.params), extraText: extra });
  saveFile(extra['$FIL'], buf, 'fcs');
  return true;
}
app.exportPopulation = exportPopulation;

// ---------- gating tab ----------
function channelOptions(sel, { allowHist = false } = {}) {
  const ws = app.ws;
  const opts = ws.allChannels().map(c => h('option', { value: c, selected: c === sel }, ws.channelLabel(c)));
  if (allowHist) opts.push(h('option', { value: '', selected: !sel }, '— Histogram —'));
  return opts;
}
function popOptions(sel) {
  const eng = app.ws.engine;
  const out = [h('option', { value: '', selected: !sel }, 'All Events')];
  const walk = (pid, depth) => eng.children(pid).forEach(g => {
    // quadrants carry the Q1–Q4 label shown on the plot, as in the gate tree
    const label = g.type === 'quad' && QUAD_NUM[g.q] ? `${QUAD_NUM[g.q]} · ${g.name}` : g.name;
    out.push(h('option', { value: g.id, selected: g.id === sel }, '  '.repeat(depth) + label));
    walk(g.id, depth + 1);
  });
  walk(null, 1);
  return out;
}
function dotSizeOptions(sel) { return DOT_SIZES.map(([v, l]) => h('option', { value: v, selected: (sel || DEFAULT_DOT) === v }, `${l} (${v} px)`)); }
function kindOptions(sel) { return PLOT_KINDS.map(([v, l]) => h('option', { value: v, selected: normalizeKind(sel) === v }, l)); }
function eventLimitOptions(sel, { withDefault = false } = {}) {
  const out = withDefault ? [h('option', { value: 'default', selected: sel === undefined || sel === null }, `Workspace default (${fmtEvents(app.ws.displayMax)})`)] : [];
  for (const n of EVENT_LIMITS) out.push(h('option', { value: n, selected: sel === n }, n ? n.toLocaleString() : 'All events'));
  return out;
}

// Plots a settings change should apply to: the whole selection if this plot is part of it
function targetsFor(p) {
  const ws = app.ws;
  return ws.selPlots.has(p.id) && ws.selPlots.size > 1 ? ws.plots.filter(q => ws.selPlots.has(q.id)) : [p];
}
function applyPlots(p, fn, { full = false } = {}) {
  const targets = targetsFor(p);
  targets.forEach(fn);
  if (full || targets.length > 1) renderGating(); else app.views.get(p.id)?.draw();
}

function renderGating() {
  const ws = app.ws;
  const grid = $('#plotGrid');
  grid.innerHTML = '';
  app.views.clear();
  const s = ws.activeSample();
  const ov = app.overlaySamples();
  $('#activeSampleInfo').replaceChildren(...(ov
    ? [h('span', { class: 'sel-info' }, `Overlay of ${ov.length} samples (Ctrl/⌘- or Shift-click in the sample list) `,
      h('button', { class: 'btn small', onclick: () => { ws.selSamples = []; renderAll(); } }, 'Show one sample'))]
    : s ? [h('span', { class: 'sample-nav' }, ...(ws.samples.length > 1 ? sampleStepButtons('btn small') : []), ` Active sample: ${s.name}`)] : ['']));
  $('#displayMax').replaceChildren(...eventLimitOptions(ws.displayMax));
  if (!ws.samples.length) {
    grid.append(h('div', { class: 'empty-state' },
      h('h2', {}, 'Lightweight flow cytometry analysis'),
      h('p', {}, 'Open or drop FCS files exported from BD (FACSDiva/FACSuite), Attune NxT, Sony spectral analysers, CytoFLEX, Cytek, etc. Everything runs locally in your browser — no data is uploaded.'),
      h('p', {}, h('button', { class: 'btn primary', onclick: () => $('#fileInput').click() }, 'Open FCS file(s)…'), ' ',
        h('button', { class: 'btn', onclick: loadDemo }, 'Try demo data')),
      h('p', { class: 'hint' }, 'Use the + tab above to analyse another group of samples side by side.')));
    updateSelectionUI();
    return;
  }
  for (const p of ws.plots) {
    const canvas = h('canvas');
    const btnSettings = h('button', { class: 'icon', title: 'Plot settings (type, events shown, size, axis scales)' }, '⚙');
    const btnExport = h('button', { class: 'icon', title: 'Export plot (PNG / SVG / PDF)' }, '⤓');
    btnSettings.addEventListener('click', () => plotSettings(p, btnSettings));
    btnExport.addEventListener('click', () => exportMenu(btnExport, `${s.name.replace(/\.fcs$/i, '')}_${p.x}${p.y ? '_' + p.y : ''}`, () => plotComposite(p)));
    const card = h('div', {
      class: 'plot-card' + (p.id === ws.focusedPlot ? ' focused' : '') + (ws.selPlots.has(p.id) ? ' selected' : ''),
      'data-plot': p.id,
      onpointerdown: e => { if (e.target.closest('.plot-head') && !e.target.closest('select,button')) app.plotClicked(p.id, e); },
    },
      h('div', { class: 'plot-head' },
        h('select', { title: 'Population (parent gate)', onchange: e => applyPlots(p, q => { q.pop = e.target.value || null; }) }, popOptions(p.pop)),
        h('select', { title: 'X axis', onchange: e => applyPlots(p, q => { q.x = e.target.value; clearZoom(q); }, { full: true }) }, channelOptions(p.x)),
        h('select', { title: 'Y axis', onchange: e => applyPlots(p, q => { q.y = e.target.value || null; clearZoom(q); }, { full: true }) }, channelOptions(p.y, { allowHist: true })),
        p.y ? h('select', { title: 'Plot type', onchange: e => applyPlots(p, q => { q.kind = e.target.value; }) }, kindOptions(p.kind)) : null,
        h('span', { class: 'grow' }),
        p.zoom ? h('button', { class: 'icon zoom-btn', title: 'Unzoom: back to the previous view', onclick: () => unzoomPlot(p) }, '↩') : null,
        p.zoom ? h('button', { class: 'icon zoom-btn', title: 'Reset zoom: show the whole axis range', onclick: () => { clearZoom(p); renderGating(); } }, '⤢') : null,
        btnSettings, btnExport,
        h('button', { class: 'icon', title: 'Close plot', onclick: () => { ws.plots = ws.plots.filter(q => q.id !== p.id); ws.selPlots.delete(p.id); renderGating(); } }, '×')),
      canvas);
    grid.append(card);
    const view = new PlotView(app, p, canvas);
    card.style.width = (view.w + 14) + 'px';
    app.views.set(p.id, view);
    view.draw();
  }
  updateSelectionUI();
}

function plotSettings(p, anchor) {
  const n = targetsFor(p).length;
  const set = fn => applyPlots(p, fn, { full: true });
  const body = h('div', { class: 'pop-form' },
    h('div', { class: 'pop-title' }, n > 1 ? `Settings for ${n} selected plots` : 'Plot settings'),
    p.y ? h('label', {}, h('span', {}, 'Type'), h('select', { onchange: e => set(q => { if (q.y) q.kind = e.target.value; }) }, kindOptions(p.kind))) : null,
    p.y ? h('label', {}, h('span', {}, 'Events shown'), h('select', { onchange: e => set(q => { q.maxEvents = e.target.value === 'default' ? undefined : +e.target.value; }) }, eventLimitOptions(p.maxEvents, { withDefault: true }))) : null,
    h('label', {}, h('span', {}, 'Size'), h('select', { onchange: e => set(q => { q.size = e.target.value; }) },
      Object.keys(PLOT_SIZES).map(k => h('option', { value: k, selected: (p.size || 'M') === k }, `${k} (${PLOT_SIZES[k][0]}×${PLOT_SIZES[k][1]})`)))),
    p.y ? h('label', {}, h('span', {}, 'Contour step'), h('select', { onchange: e => set(q => { q.contourStep = +e.target.value; }) },
      [[0.05, '5% of events'], [0.1, '10%'], [0.2, '20%']].map(([v, l]) => h('option', { value: v, selected: (p.contourStep || 0.1) === v }, l)))) : null,
    p.y ? h('label', {}, h('span', {}, 'Outliers'), h('input', { type: 'checkbox', checked: p.outliers !== false, onchange: e => set(q => { q.outliers = e.target.checked; }) }), h('small', { class: 'hint' }, 'dots outside contours')) : null,
    p.y ? h('label', {}, h('span', {}, 'Dot size'), h('select', { onchange: e => set(q => { q.dotSize = +e.target.value; }) }, dotSizeOptions(p.dotSize))) : null,
    !p.y ? h('label', {}, h('span', {}, 'Smooth'), h('input', { type: 'checkbox', checked: p.smooth !== false, onchange: e => set(q => { q.smooth = e.target.checked; }) })) : null,
    h('div', { class: 'row' },
      h('button', { class: 'btn small', onclick: () => axisMenu(p, 'x', anchor) }, 'X axis…'),
      h('button', { class: 'btn small', onclick: () => axisMenu(p, 'y', anchor) }, p.y ? 'Y axis…' : 'Y: histogram…')),
    h('div', { class: 'hint-box' }, n > 1 ? 'Changes apply to all selected plots.' : 'Tip: shift-click plots or drag a box around them to change several at once.'),
    doneButton());
  popover(anchor, body, { beside: anchor.closest?.('.plot-card'), sides: ['right', 'left', 'below'] });
}

// ---- quick axis menu: channel and scale of one axis of this plot (or of the selected plots) ----
const SCALE_KINDS = [['linear', 'Linear'], ['log', 'Log'], ['logicle', 'Biex'], ['arcsinh', 'Arcsinh']];
function axisMenu(p, axis, anchor) {
  const ws = app.ws;
  const body = h('div', { class: 'pop-form axis-menu' });
  const draw = () => {
    const n = targetsFor(p).length;
    const ch = axis === 'x' ? p.x : p.y;
    const label = ch ? ws.channelLabel(ch) : '';
    const cfg = ch ? { ...ws.getCfg(ch) } : null;
    if (cfg) delete cfg.auto;
    const apply = () => { ws.transforms[ch] = { ...cfg }; ws.engine.invalidate(); renderGating(); renderGateTree(); draw(); };
    const num = (key, text, step = 'any') => h('label', {}, h('span', {}, text), h('input', { type: 'number', step, value: cfg[key], style: 'width:100px', onchange: e => setNum(key, e.target) }));
    // a setting that cannot be used is refused (with the reason) instead of being changed silently
    const setNum = (key, input) => {
      const next = { ...cfg, [key]: parseFloat(input.value) }, why = scaleProblem(next);
      if (why) { toast(why, true); input.value = cfg[key]; return; }
      cfg[key] = next[key]; apply();
    };
    const setKind = kind => {
      const { range } = ws.channelRange(ch);
      if (kind === cfg.kind) return;
      Object.keys(cfg).forEach(k => delete cfg[k]);
      Object.assign(cfg, kind === 'logicle' ? (({ auto, ...c }) => c)(defaultTransformFor('FL', range)) : kind === 'arcsinh' ? { kind, cofactor: 150, min: -1000, max: range } : kind === 'log' ? { kind, min: 10, max: range } : { kind, min: 0, max: range });
      apply();
    };
    body.replaceChildren(...[
      h('div', { class: 'pop-title' }, `${axis.toUpperCase()} axis`, label ? h('span', { class: 'pop-sub' }, ` · ${label}`) : null, n > 1 ? h('span', { class: 'pop-sub' }, ` · ${n} selected plots`) : null),
      h('label', {}, h('span', {}, 'Channel'), h('select', { onchange: e => { applyPlots(p, q => { q[axis] = e.target.value || null; clearZoom(q); }, { full: true }); draw(); } }, channelOptions(ch, { allowHist: axis === 'y' }))),
      cfg ? h('div', { class: 'seg', role: 'group', 'aria-label': 'Scale' }, SCALE_KINDS.map(([k, l]) => h('button', { class: 'btn small' + (cfg.kind === k ? ' primary' : ''), onclick: () => setKind(k) }, l))) : null,
      cfg && (cfg.kind === 'linear' || cfg.kind === 'log') ? [num('min', 'Minimum'), num('max', 'Maximum')] : null,
      cfg && cfg.kind === 'arcsinh' ? [num('cofactor', 'Cofactor'), num('min', 'Minimum'), num('max', 'Maximum')] : null,
      cfg && cfg.kind === 'logicle' ? h('label', {}, h('span', {}, 'Width (W)'), h('input', { type: 'number', step: 0.05, min: 0, value: cfg.W, style: 'width:70px', onchange: e => setNum('W', e.target) }),
        h('button', { class: 'btn small', title: 'Estimate W from the negative events of the active sample', onclick: () => { const W = autoW(ch, cfg); if (W !== null) { cfg.W = W; apply(); } } }, 'Auto')) : null,
      cfg ? h('div', { class: 'hint-box' }, `The scale belongs to ${label}: every plot showing it uses the same scale, so gates select the same events everywhere.`) : null,
      doneButton(),
    ].flat().filter(Boolean));
  };
  draw();
  popover(anchor, body, { beside: $(`.plot-card[data-plot="${p.id}"]`), sides: axis === 'y' ? ['left', 'right', 'below', 'above'] : ['below', 'right', 'above', 'left'] });
}

// Logicle W from the 5th percentile of negative values in the active sample (Parks et al. 2006)
function autoW(ch, cfg) {
  const col = app.ws.activeSample()?.column(ch); if (!col) return null;
  const negs = []; for (let i = 0; i < col.length; i++) if (Number.isFinite(col[i]) && col[i] < 0) negs.push(col[i]);
  if (negs.length < 20) { toast('Too few negative events to estimate W'); return null; }
  negs.sort((a, b) => a - b);
  const r = negs[Math.floor(negs.length * 0.05)];
  const lo = Math.max(0, -(cfg.A || 0));
  const hi = Math.max(lo, Math.min(cfg.M, cfg.M - (cfg.A || 0)) / 2 - 0.01);
  const raw = Math.max(lo, Math.min(hi, (cfg.M - Math.log10(cfg.T / Math.abs(r))) / 2));
  return Math.max(lo, Math.min(hi, +raw.toFixed(2)));
}

// ---- zoom (view only: gates, percentages and statistics are unaffected) ----
function clearZoom(q) { delete q.zoom; delete q.zoomStack; }
app.zoomPlot = (def, zoom) => {
  def.zoomStack = [...(def.zoomStack || []), def.zoom || null];
  def.zoom = zoom;
  renderGating(); // the Zoom tool stays active (zoom again) until Select or another tool is chosen
};
app.resetZoom = def => { clearZoom(def); renderGating(); };
function unzoomPlot(def) {
  const prev = (def.zoomStack || []).pop();
  if (prev) def.zoom = prev; else clearZoom(def);
  if (def.zoomStack && !def.zoomStack.length) delete def.zoomStack;
  renderGating();
}

// ---- plot selection (shift-click, rubber band) ----
app.plotClicked = (id, e, { keepSelection = false } = {}) => {
  const ws = app.ws;
  ws.focusedPlot = id;
  if (e && e.shiftKey && !keepSelection) { if (ws.selPlots.has(id)) ws.selPlots.delete(id); else ws.selPlots.add(id); }
  else if (!ws.selPlots.has(id)) ws.selPlots = new Set([id]);
  updateSelectionUI();
};
function updateSelectionUI() {
  const ws = app.ws;
  $$('.plot-card').forEach(c => { c.classList.toggle('selected', ws.selPlots.has(c.dataset.plot)); c.classList.toggle('focused', c.dataset.plot === ws.focusedPlot); });
  const n = ws.selPlots.size;
  const info = $('#selInfo');
  info.hidden = n < 2;
  if (n >= 2) info.replaceChildren(`${n} plots selected — settings changes apply to all `,
    h('button', { class: 'btn small', onclick: () => { ws.selPlots.clear(); updateSelectionUI(); } }, 'Clear'));
}
function setupRubberBand() {
  const grid = $('#plotGrid');
  grid.addEventListener('pointerdown', e => {
    // a finger on the background scrolls the plots; the box selection is for mouse and trackpad
    if (e.target !== grid || e.button !== 0 || e.pointerType === 'touch') return;
    e.preventDefault();
    const r = grid.getBoundingClientRect();
    const start = [e.clientX - r.left + grid.scrollLeft, e.clientY - r.top + grid.scrollTop];
    const base = e.shiftKey ? new Set(app.ws.selPlots) : new Set();
    const band = h('div', { class: 'rubber-band' });
    grid.append(band);
    const move = ev => {
      const x = ev.clientX - r.left + grid.scrollLeft, y = ev.clientY - r.top + grid.scrollTop;
      const [x0, y0] = [Math.min(x, start[0]), Math.min(y, start[1])], [x1, y1] = [Math.max(x, start[0]), Math.max(y, start[1])];
      Object.assign(band.style, { left: x0 + 'px', top: y0 + 'px', width: (x1 - x0) + 'px', height: (y1 - y0) + 'px' });
      const sel = new Set(base);
      for (const c of $$('.plot-card', grid)) {
        const cx0 = c.offsetLeft, cy0 = c.offsetTop, cx1 = cx0 + c.offsetWidth, cy1 = cy0 + c.offsetHeight;
        if (cx0 < x1 && cx1 > x0 && cy0 < y1 && cy1 > y0) sel.add(c.dataset.plot);
      }
      app.ws.selPlots = sel; updateSelectionUI();
    };
    const up = () => { band.remove(); updateSelectionUI(); };
    trackDrag(move, up);
    move(e);
  });
}

app.redrawAll = () => { for (const v of app.views.values()) v.draw(); renderGateTree(); };

app.selectGate = (id, { quiet = false } = {}) => {
  app.ws.selectedGate = id || null;
  updateGateButtons();
  if (!quiet) app.redrawAll(); else renderGateTree();
};

function nextColor() { return (app.ws.palette || GATE_COLORS)[app.ws.engine.list().length % GATE_COLORS.length]; }

app.createGate = (def, geom) => {
  const ws = app.ws, s = ws.activeSample();
  let suggestion = `Gate ${ws.engine.list().length + 1}`;
  if (geom.type === 'interval') suggestion = `${shortLabel(s, def.x)}+`;
  else if (/^FSC/i.test(def.x) && /^FSC/i.test(def.y || '')) suggestion = 'Singlets';
  else if (/^FSC/i.test(def.x) && /^SSC/i.test(def.y || '')) suggestion = ws.engine.children(def.pop).length ? 'Cells' : 'Lymphocytes';
  const name = prompt('Name this gate', suggestion);
  setTool('select'); // after drawing a gate, go back to Select so it (and its label) can be adjusted
  if (name === null) { app.redrawAll(); return; }
  const g = { id: uid('g'), name: name.trim() || suggestion, parent: def.pop || null, x: def.x, y: def.y || null, color: nextColor(), ...geom };
  ws.engine.add(g);
  ws.selectedGate = g.id;
  renderAll();
  // A common slip: drawing the next gate (e.g. Singlets) on a plot still showing All Events puts it next to the
  // first gate (e.g. Lymphocytes) instead of inside it. Say so, and how to put it inside.
  const other = !g.parent && ws.engine.children(null).find(o => o.id !== g.id && !isGrouped(o) && (o.x !== g.x || o.y !== g.y));
  if (other) toast(`“${g.name}” was gated on All Events, next to “${other.name}” (not inside it). To gate it inside “${other.name}”, use ↳ next to “${g.name}” in the gate tree, or set the plot's population to “${other.name}” before drawing.`, false, { ms: 14000 });
};

// Move a gate (with its linked quadrants/split side and everything gated inside it) under another population.
app.moveGate = (id, parentId) => {
  const ws = app.ws, eng = ws.engine, g = eng.get(id);
  if (!g) return false;
  parentId = parentId || null;
  const group = isGrouped(g) ? eng.list().filter(o => o.group === g.group) : [g];
  const inside = new Set();
  const walk = pid => eng.children(pid).forEach(c => { inside.add(c.id); walk(c.id); });
  group.forEach(m => { inside.add(m.id); walk(m.id); });
  if (parentId && inside.has(parentId)) { toast('A gate cannot be moved inside itself or one of its own subpopulations.', true); return false; }
  group.forEach(m => { m.parent = parentId; });
  eng.invalidate();
  app.scheduleCommit();
  renderAll();
  toast(`“${g.name}” is now gated inside ${parentId ? `“${eng.get(parentId).name}”` : 'All Events'}; percentages and plots follow.`);
  return true;
};
function moveGateMenu(g, anchor) {
  const eng = app.ws.engine;
  const group = isGrouped(g) ? eng.list().filter(o => o.group === g.group) : [g];
  const bad = new Set();
  const walk = pid => eng.children(pid).forEach(c => { bad.add(c.id); walk(c.id); });
  group.forEach(m => { bad.add(m.id); walk(m.id); });
  const sel = h('select', { id: 'moveGateTo', onchange: e => { closePopover(); app.moveGate(g.id, e.target.value); } },
    popOptions(g.parent).filter(o => !bad.has(o.value)));
  popover(anchor, h('div', { class: 'pop-form' }, h('div', { class: 'pop-title' }, `Move “${g.name}” under…`), sel,
    h('p', { class: 'hint' }, isGrouped(g) ? 'Its linked gates and every population inside it move too.' : 'Every population inside it moves too. The gate keeps its shape; its percentages are recalculated.')));
}

app.createQuadrant = (def, [cx, cy]) => {
  const ws = app.ws, s = ws.activeSample();
  const xl = shortLabel(s, def.x), yl = shortLabel(s, def.y);
  const group = uid('q');
  const color = nextColor();
  const names = { UL: `${xl}- ${yl}+`, UR: `${xl}+ ${yl}+`, LR: `${xl}+ ${yl}-`, LL: `${xl}- ${yl}-` };
  let first;
  for (const q of ['UL', 'UR', 'LR', 'LL']) {
    const g = { id: uid('g'), name: names[q], parent: def.pop || null, type: 'quad', q, group, x: def.x, y: def.y, cx, cy, color };
    ws.engine.add(g); first = first || g;
  }
  ws.selectedGate = first.id;
  setTool('select');
  renderAll();
};

// Quadrant style: standard (straight cross), angled (each arm at its own angle) or staggered (each arm slides on its own).
// Switching style starts from the straight cross at the current centre. Follows "Gate edits apply to".
app.setQuadMode = mode => {
  const ws = app.ws, g = ws.selectedGate && ws.engine.get(ws.selectedGate);
  if (!g || g.type !== 'quad') return;
  const s = ws.activeSample(), perSample = app.gateEditMode === 'sample' && s;
  const eff = gateFor(g, perSample || null);
  if (quadMode(eff) === mode) return;
  const w = { ...eff, quadMode: mode, angles: null, offsets: null };
  if (mode === 'angled') w.angles = { up: 90, right: 0, down: 270, left: 180 };
  if (mode === 'staggered') w.offsets = { up: eff.cx, down: eff.cx, right: eff.cy, left: eff.cy };
  app.setGateGeometry(g, w, perSample || null);
  app.gateChanged(g);
  app.scheduleCommit?.();
  if (mode !== 'standard') app.toast(mode === 'angled' ? 'Angled quadrant: drag the round handles to turn each arm.' : 'Staggered quadrant: drag the round handles to slide each arm on its own.');
};

// ---- per-sample gates ----
// Write a gate's geometry, either globally or as an adjustment for one sample
// (quadrant gates move together with their group).
app.setGateGeometry = (base, w, sample) => {
  const ws = app.ws, geom = pickGeom(w);
  const targets = isGrouped(base) ? ws.engine.list().filter(q => q.group === base.group) : [base];
  for (const t of targets) {
    if (sample) t.overrides = { ...(t.overrides || {}), [sample.key]: { ...pickGeom(t), ...geom } };
    else Object.assign(t, geom);
  }
  if (sample) { // remembered so that switching back to "All samples" can offer to share the change
    const keys = app.sampleEdits.get(base.id) || new Set();
    keys.add(sample.key); app.sampleEdits.set(base.id, keys);
  }
};
app.sampleEdits = new Map(); // gate id -> sample keys adjusted while in "This sample" mode
// Back to the global gate for one sample (key) or for every sample (key = null)
function useGlobalGate(g, key) {
  const ws = app.ws;
  const targets = isGrouped(g) ? ws.engine.list().filter(q => q.group === g.group) : [g];
  for (const t of targets) {
    if (!t.overrides) continue;
    if (key) delete t.overrides[key]; else t.overrides = {};
    if (!Object.keys(t.overrides).length) delete t.overrides;
  }
  app.gateChanged(g);
}
async function revertSelectedGate() {
  const ws = app.ws, g = ws.engine.get(ws.selectedGate), s = ws.activeSample();
  if (!g) return;
  const keys = customSampleKeys(g);
  if (!keys.length) return toast('This gate is the same for all samples');
  const here = s && keys.includes(s.key);
  const others = keys.filter(k => k !== s?.key).length;
  let choice = here ? 'this' : 'all';
  if (here && others) {
    choice = await choose('Use the global gate', `“${g.name}” is adjusted for ${keys.length} samples. Return to the global gate for:`, [
      { label: 'Cancel', value: null }, { label: `All ${keys.length} samples`, value: 'all' }, { label: `${s.name} only`, value: 'this', primary: true }]);
    if (!choice) return;
  }
  useGlobalGate(g, choice === 'this' ? s.key : null);
  toast(choice === 'this' ? `“${g.name}” now uses the global gate for ${s.name}` : `“${g.name}” now uses the global gate for every sample`);
}
// Leaving "This sample" after adjusting gates: share the change with all samples, keep it, or stay
async function switchGateEditMode(m) {
  if (m === app.gateEditMode) return;
  const ws = app.ws;
  // only edits that still exist (not undone / reverted / deleted)
  const edits = [...app.sampleEdits].map(([id, keys]) => [ws.engine.get(id), [...keys].filter(k => ws.engine.get(id)?.overrides?.[k])])
    .filter(([g, keys]) => g && keys.length);
  if (m === 'all' && edits.length) {
    const keys = [...new Set(edits.flatMap(([, k]) => k))];
    const nameOf = k => ws.samples.find(x => x.key === k)?.name || k;
    const active = ws.activeSample();
    const source = active && keys.includes(active.key) ? active.key : keys[0];
    const gates = edits.map(([g]) => g.type === 'quad' || g.type === 'split' ? `${g.name} (and its linked gates)` : g.name);
    const msg = keys.length === 1
      ? `You adjusted ${gates.length === 1 ? 'a gate' : `${gates.length} gates`} (${gates.join(', ')}) for ${nameOf(source)} only. Apply ${gates.length === 1 ? 'this change' : 'these changes'} to all samples?`
      : `You adjusted gates (${gates.join(', ')}) for ${keys.length} samples: ${keys.map(nameOf).join(', ')}. Use the version of ${nameOf(source)} for all samples?`;
    const choice = await choose('Apply to all samples?', msg, [
      { label: 'Cancel', value: null },
      { label: keys.length === 1 ? `Keep for ${nameOf(source)} only` : 'Keep each sample’s own', value: 'keep' },
      { label: 'Apply to all samples', value: 'apply', primary: true }]);
    if (!choice) return; // stay in "This sample"
    if (choice === 'apply') {
      for (const [g, gkeys] of edits) {
        const ov = g.overrides?.[source] ?? g.overrides?.[gkeys[0]];
        if (ov) app.setGateGeometry(g, { ...g, ...ov }, null); // becomes the shared gate
        const targets = isGrouped(g) ? ws.engine.list().filter(q => q.group === g.group) : [g];
        for (const t of targets) {
          for (const k of gkeys) if (t.overrides) delete t.overrides[k];
          if (t.overrides && !Object.keys(t.overrides).length) delete t.overrides;
        }
        app.gateChanged(g, { live: true });
      }
      toast(`Applied to all samples`);
    }
  }
  app.sampleEdits.clear();
  setGateEditMode(m);
  renderAll();
}

function setGateEditMode(m) {
  app.gateEditMode = m;
  $$('#gateEditMode button').forEach(b => b.classList.toggle('primary', b.dataset.mode === m));
  updateGateButtons();
}
function updateGateButtons() {
  const ws = app.ws, g = ws.selectedGate && ws.engine.get(ws.selectedGate);
  $('#btnDeleteGate').disabled = !g;
  const n = g ? customSampleKeys(g).length : 0;
  const b = $('#btnGlobalGate');
  b.disabled = !n;
  // quadrant style (Standard / Angled / Staggered) for the selected quadrant group, as it applies to the active sample
  const qs = $('#quadStyle');
  if (qs) {
    const s = ws.activeSample(), eff = g && g.type === 'quad' ? gateFor(g, s) : null;
    qs.hidden = !eff;
    if (eff) qs.querySelectorAll('button').forEach(x => x.classList.toggle('primary', x.dataset.qmode === quadMode(eff)));
  }
  b.title = n ? `“${g.name}” is adjusted for ${n} sample(s): ${ws.samples.filter(s => isCustom(g, s)).map(s => s.name).join(', ')}` : 'The selected gate is the same for all samples';
}

// Split gate on a histogram: two linked gates, left (marker-) and right (marker+) of one line
app.createSplit = (def, cx) => {
  const ws = app.ws, s = ws.activeSample();
  const m = shortLabel(s, def.x), group = uid('s'), color = nextColor();
  let first;
  for (const side of ['L', 'R']) {
    const g = { id: uid('g'), name: `${m}${side === 'L' ? '-' : '+'}`, parent: def.pop || null, type: 'split', side, group, x: def.x, y: null, cx, color };
    ws.engine.add(g); first = first || g;
  }
  ws.selectedGate = first.id;
  setTool('select');
  renderAll();
};

// During drags only descendants of the changed gate need recomputation.
app.gateChanged = (g, { live = false } = {}) => {
  if (!g) return;
  const eng = app.ws.engine;
  const affected = new Set();
  for (const x of eng.list()) if (eng.path(x.id).some(p => p.id === g.id || (g.group && p.group === g.group))) affected.add(x.id);
  for (const sc of eng.cache.values()) for (const id of affected) sc.delete(id);
  if (live) return;
  renderAll({ keepGating: true });
};

app.drillDown = (gate, fromDef) => {
  const ws = app.ws;
  const fl = ws.fluorChannels();
  let x = fromDef.x, y = fromDef.y;
  if (/^FSC/i.test(x) && /^SSC/i.test(y || '')) {
    const fsch = ws.allChannels().find(c => /^FSC.*-H$/i.test(c));
    if (fsch && !ws.engine.list().some(g => g.parent === gate.id)) { x = fromDef.x; y = fsch; }
    else if (fl.length >= 2) { x = fl[0]; y = fl[1]; }
  } else if (/^FSC/i.test(x) && /^FSC/i.test(y || '') && fl.length >= 2) { x = fl[0]; y = fl[1]; }
  ws.plots.push({ id: uid('p'), pop: gate.id, x, y, kind: fromDef.kind || 'pseudo', maxEvents: fromDef.maxEvents, size: fromDef.size });
  renderGating();
  $('#plotGrid').lastElementChild?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
};

// ---------- export (PNG / SVG / PDF) ----------
// A composite is { w, h, items: [{ spec, x, y }], texts: [{ text, x, y }] } drawn with the light theme.
function drawComposite(ctx, comp) {
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, comp.w, comp.h);
  for (const t of comp.texts || []) {
    ctx.fillStyle = '#222'; ctx.font = '600 13px Helvetica, Arial, sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    ctx.fillText(t.text, t.x, t.y);
  }
  for (const it of comp.items) { ctx.save(); ctx.translate(it.x, it.y); renderPlot(ctx, it.spec); ctx.restore(); }
  for (const a of comp.arrows || []) { // gating-strategy arrows (drawn, not text, so they work in PDF)
    ctx.strokeStyle = '#444'; ctx.fillStyle = '#444'; ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.moveTo(a.x0, a.y); ctx.lineTo(a.x1 - 6, a.y); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(a.x1, a.y); ctx.lineTo(a.x1 - 8, a.y - 4.5); ctx.lineTo(a.x1 - 8, a.y + 4.5); ctx.closePath(); ctx.fill();
  }
}
async function exportComposite(comp, baseName, fmt) {
  if (!comp || !comp.items.length) return toast('Nothing to export', true);
  const name = `${safeName(baseName)}_${dateStamp()}.${fmt}`;
  if (fmt === 'svg') return saveFile(name, renderSVG(comp.w, comp.h, ctx => drawComposite(ctx, comp)), 'svg');
  if (fmt === 'pdf') return saveFile(name, renderPDF(comp.w, comp.h, ctx => drawComposite(ctx, comp)), 'pdf');
  const scale = exportScale(comp.w, comp.h); // ~300 dpi at typical figure sizes, less if too large for the browser
  const c = document.createElement('canvas'); c.width = Math.round(comp.w * scale); c.height = Math.round(comp.h * scale);
  const ctx = c.getContext('2d'); ctx.scale(scale, scale);
  drawComposite(ctx, comp);
  const blob = await new Promise(r => c.toBlob(r, 'image/png'));
  return saveFile(name, blob, 'png');
}
function exportMenu(anchor, baseName, makeComposite) {
  const pick = fmt => { closePopover(); exportComposite(makeComposite(), baseName, fmt); };
  popover(anchor, h('div', { class: 'pop-form' }, h('div', { class: 'pop-title' }, 'Export'),
    h('button', { class: 'btn', onclick: () => pick('png') }, 'PNG (high resolution)'),
    h('button', { class: 'btn', onclick: () => pick('svg') }, 'SVG (vector)'),
    h('button', { class: 'btn', onclick: () => pick('pdf') }, 'PDF (vector)'),
    h('p', { class: 'hint' }, 'Exports use a white background. Density images are embedded as bitmaps; axes, gates, contours and text are vector.')));
}
function plotComposite(p) {
  const v = app.views.get(p.id);
  const spec = buildSpec(app.ws, app.ws.activeSample(), p, v.w, v.h, { selectedGate: null, overlay: app.overlaySamples() });
  return spec ? { w: v.w, h: v.h, items: [{ spec, x: 0, y: 0 }] } : null;
}

// ---------- layout / figures ----------
function addFigure(kind) {
  const ws = app.ws;
  if (!ws.samples.length) return toast('Load samples first');
  const fl = ws.fluorChannels();
  const x = fl[0] || ws.allChannels()[0];
  const pop = ws.selectedGate || null;
  const f = { id: uid('f'), kind, x, y: kind === 'overlay-hist' ? null : (fl[1] || ws.allChannels()[1]), pop, title: '', mode: 'mode', offset: 0, smooth: true, fill: true, w: 440, h: kind === 'overlay-dot' ? 440 : 340, plotKind: 'pseudo' };
  if (kind === 'strategy') {
    // the gating path of one sample: All events -> ... -> the selected (or deepest) population
    let target = pop;
    if (!target) { let g = ws.engine.children(null)[0]; while (g) { target = g.id; g = ws.engine.children(g.id)[0]; } }
    Object.assign(f, { pop: target || null, sampleKey: (ws.activeSample() || ws.samples[0]).key, w: 230, h: 230, x: null, y: null });
  } else if (kind !== 'batch') f.series = ws.samples.map((s, i) => ({ sampleId: s.id, pop, color: SERIES_COLORS[i % SERIES_COLORS.length] }));
  else { f.w = 230; f.h = 230; f.y = ws.plots.find(p => p.id === ws.focusedPlot)?.y ?? f.y; }
  ws.figures.push(f);
  renderFigures();
}

function seriesLabel(se) {
  const ws = app.ws, s = ws.sampleById(se.sampleId);
  if (!s) return '(missing sample)';
  return se.label || (s.name.replace(/\.fcs$/i, '') + (se.pop && ws.engine.get(se.pop) ? ` · ${ws.engine.get(se.pop).name}` : ''));
}

function figureSpec(f, theme, { selectedGate = app.ws.selectedGate } = {}) {
  const ws = app.ws;
  const cfgX = ws.getCfg(f.x), cfgY = f.y ? ws.getCfg(f.y) : null;
  const series = [];
  const max = f.maxEvents ?? ws.displayMax;
  f.series.forEach((se, si) => {
    const s = ws.sampleById(se.sampleId);
    if (!s || !s.hasChannel(f.x) || (f.y && !s.hasChannel(f.y))) return;
    if (se.pop && !ws.engine.get(se.pop)) return;
    const pop = ws.engine.population(s, se.pop);
    const idx = f.kind === 'overlay-hist' ? pop.idx : subsampleIdx(pop.idx, max);
    series.push({ ux: s.unit(f.x, cfgX), uy: f.y ? s.unit(f.y, cfgY) : null, idx, color: seriesColor(ws, se), label: seriesLabel(se), labelPos: se.labelPos, si });
  });
  return {
    w: f.w, h: f.h, theme, kind: f.kind === 'overlay-hist' ? 'histogram' : 'dot', title: f.title,
    x: { name: f.x, label: ws.channelLabel(f.x), cfg: cfgX }, y: f.y ? { name: f.y, label: ws.channelLabel(f.y), cfg: cfgY } : null,
    series, labels: { mode: f.labelMode || 'inside', legendPos: f.legendPos }, gateLabels: f.gateLabels !== false, dotSize: f.dotSize,
    hist: { mode: f.mode, offset: f.offset, smooth: f.smooth, fill: f.fill },
    gates: f.showGates !== false ? overlayGates(f, selectedGate) : [],
  };
}

// The population every series of an overlay is drawn from (range gates are created under it),
// or undefined when the series mix populations.
function overlayParent(f) {
  const ws = app.ws;
  const pops = new Set((f.series || []).filter(se => ws.sampleById(se.sampleId) && (!se.pop || ws.engine.get(se.pop))).map(se => se.pop || null));
  return pops.size === 1 ? [...pops][0] : undefined;
}

// Overlay shared gates on their own axes, with each sample’s percentage in its series colour.
function overlayGates(f, selectedGate = app.ws.selectedGate) {
  const ws = app.ws, parent = overlayParent(f);
  if (parent === undefined) return [];
  const series = f.series.filter(se => {
    const s = ws.sampleById(se.sampleId);
    return s?.hasChannel(f.x) && (!f.y || s.hasChannel(f.y));
  });
  const items = [];
  for (const gate of ws.engine.children(parent)) {
    if (gate.x !== f.x || (f.y ? isOneD(gate) || gate.y !== f.y : !isOneD(gate))) continue;
    const shapes = new Map();
    for (const se of series) {
      const sample = ws.sampleById(se.sampleId);
      // A dot overlay can include samples with individually adjusted quadrant boundaries.
      const custom = f.y && isCustom(gate, sample);
      const key = custom ? sample.key : null;
      if (!shapes.has(key)) {
        const color = custom ? seriesColor(ws, se) : gate.color;
        shapes.set(key, { gate: custom ? gateFor(gate, sample) : gate, color, text: plotGateName(gate),
          selected: selectedGate === gate.id, labelPos: f.labelPos?.[gate.id],
          lines: [{ text: plotGateName(gate), color }] });
      }
      const name = se.label || sample.name.replace(/\.fcs$/i, '');
      const pct = fmtPct(populationStats(ws.engine, sample, gate.id).pctParent);
      shapes.get(key).lines.push({ text: `${name}${isCustom(gate, sample) ? ' ✎' : ''}  ${pct}`, color: seriesColor(ws, se) });
    }
    items.push(...shapes.values());
  }
  return items;
}

app.createFigureGate = (f, geom) => {
  const ws = app.ws, parent = overlayParent(f);
  app.figDrawing = null;
  if (parent === undefined) { toast('The series use different populations, so one gate cannot cover them all.', true); renderFigures(); return; }
  const s = ws.activeSample() || ws.samples[0];
  const suggestion = `${shortLabel(s, f.x)}+`;
  const name = prompt('Name this gate (it applies to every sample)', suggestion);
  if (name === null) { renderFigures(); return; }
  const g = { id: uid('g'), name: name.trim() || suggestion, parent, type: 'interval', x: f.x, y: null, color: nextColor(), ...geom };
  ws.engine.add(g);
  ws.selectedGate = g.id;
  renderAll();
  toast(`Gate “${g.name}” added for all samples — it also appears in the gate tree and Statistics`);
};

function batchSamples(f) {
  const samples = app.ws.samples;
  return f.sampleKeys ? samples.filter(s => f.sampleKeys.includes(s.key)) : samples;
}

function batchSpec(f, s, theme, { selectedGate = app.ws.selectedGate } = {}) {
  const ws = app.ws;
  const pop = f.pop && ws.engine.get(f.pop) ? f.pop : null;
  const spec = buildSpec(ws, s, { pop, x: f.x, y: f.y, kind: f.plotKind, maxEvents: f.maxEvents, dotSize: f.dotSize }, f.w, f.h, {
    theme, titleName: s.name.replace(/\.fcs$/i, ''),
    noGates: f.showGates === false, compactLabels: true, selectedGate,
  });
  if (spec) {
    for (const it of spec.gates) it.labelPos = f.labelPos?.[it.gate.id]; // positions are per figure
    spec.gateLabels = f.gateLabels !== false;
  }
  return spec;
}

// ---- gating strategy: one plot per gate on the way to a population, for one sample ----
function strategySample(f) { const ws = app.ws; return ws.samples.find(s => s.key === f.sampleKey) || ws.activeSample() || ws.samples[0]; }
// Steps: each gate on the path shown on its parent's events, on the gate's own axes; optionally one
// more plot of the final population on chosen channels (e.g. the markers of interest).
function strategySteps(f) {
  const ws = app.ws;
  const path = f.pop && ws.engine.get(f.pop) ? ws.engine.path(f.pop) : [];
  const steps = path.map(g => ({ pop: g.parent || null, x: g.x, y: isOneD(g) ? null : g.y, gate: g }));
  if (f.endX) steps.push({ pop: path.length ? f.pop : null, x: f.endX, y: f.endY || null, gate: null });
  return steps;
}
function strategySpec(f, step, s, theme) {
  const ws = app.ws, eng = ws.engine;
  let only = null; // just the gate on the path (with its linked quadrants / split side), unless all gates are wanted
  if (step.gate && !f.allGates) only = new Set(step.gate.group ? eng.list().filter(g => g.group === step.gate.group).map(g => g.id) : [step.gate.id]);
  if (!step.gate && !f.allGates) only = new Set();
  const name = step.pop ? eng.get(step.pop).name : 'All Events';
  const spec = buildSpec(ws, s, { pop: step.pop, x: step.x, y: step.y, kind: f.plotKind, maxEvents: f.maxEvents, dotSize: f.dotSize }, f.w, f.h, {
    theme, titleName: name,
    noGates: f.showGates === false, onlyGates: only, selectedGate: null,
  });
  if (spec) {
    for (const it of spec.gates) it.labelPos = f.labelPos?.[it.gate.id];
    spec.gateLabels = f.gateLabels !== false;
  }
  return spec;
}

// Composite (for export) of a figure, laid out as on screen
function figureComposite(f, out) {
  const base = out.getBoundingClientRect();
  const items = [], texts = [];
  let W = 0, H = 0;
  const arrows = [];
  if (f.kind === 'strategy') {
    const s = strategySample(f), steps = strategySteps(f);
    const t = out.querySelector('.fig-title');
    if (t) { texts.push({ text: t.textContent, x: 0, y: 0 }); H = 18; }
    for (const c of out.querySelectorAll('canvas')) {
      const r = c.getBoundingClientRect(), step = steps[+c.dataset.step];
      const spec = step && s && strategySpec(f, step, s, THEMES.light);
      if (!spec) continue;
      const x = r.left - base.left, y = r.top - base.top;
      items.push({ spec, x, y }); W = Math.max(W, x + f.w); H = Math.max(H, y + f.h);
    }
    for (const a of out.querySelectorAll('.strategy-arrow')) {
      const r = a.getBoundingClientRect();
      arrows.push({ x0: r.left - base.left + 3, x1: r.right - base.left - 3, y: r.top - base.top + r.height / 2 });
    }
  } else if (f.kind === 'batch') {
    if (f.title) { texts.push({ text: f.title, x: 0, y: 0 }); H = 18; }
    for (const c of out.querySelectorAll('canvas')) {
      const r = c.getBoundingClientRect();
      const s = app.ws.sampleById(c.dataset.sample);
      const spec = s && batchSpec(f, s, THEMES.light, { selectedGate: null });
      if (!spec) continue;
      const x = r.left - base.left, y = r.top - base.top;
      items.push({ spec, x, y }); W = Math.max(W, x + f.w); H = Math.max(H, y + f.h);
    }
  } else {
    const spec = figureSpec(f, THEMES.light, { selectedGate: null });
    if (spec.series.length) items.push({ spec, x: 0, y: 0 });
    W = f.w; H = f.h;
  }
  return { w: Math.ceil(W), h: Math.ceil(H), items, texts, arrows };
}

function renderFigures() {
  const ws = app.ws;
  const root = $('#figures');
  root.innerHTML = '';
  if (!ws.figures.length) {
    root.append(h('div', { class: 'empty-state' }, h('h2', {}, 'Layouts & overlays'),
      h('p', {}, 'Build publication-style figures: overlay histograms of several samples/populations (normalised to mode, with half or full offset), overlay dot plots coloured by sample, or a batch row showing the same plot for every sample, or the gating strategy of one sample (All Events → singlets → … → your population). Export each figure or the whole layout as PNG, SVG or PDF.')));
    return;
  }
  for (const f of ws.figures) root.append(figureCard(f));
}

function figureCard(f) {
  const ws = app.ws;
  const ctrl = h('div', { class: 'fig-controls' });
  const out = h('div', { class: 'fig-out' });
  const rangeRow = h('div');
  const redraw = () => { drawFigure(f, out); if (f.kind === 'overlay-hist') updateRangeRow(f, rangeRow); };
  const field = (label, el) => {
    el.setAttribute('aria-label', label);
    return h('label', {}, h('span', {}, label), el);
  };
  const resetLabelsBtn = () => h('button', { class: 'btn small', title: 'Put all labels of this figure back in their default places', onclick: () => {
    delete f.labelPos; delete f.legendPos; (f.series || []).forEach(se => delete se.labelPos); redraw();
  } }, 'Reset label positions');
  const kindName = { 'overlay-hist': 'Histogram overlay', 'overlay-dot': 'Dot-plot overlay', batch: 'Batch', strategy: 'Gating strategy' }[f.kind];
  const btnExport = h('button', { class: 'btn small' }, 'Export ▾');
  btnExport.addEventListener('click', () => exportMenu(btnExport, f.title || kindName, () => figureComposite(f, out)));
  ctrl.append(h('div', { style: 'display:flex;align-items:center;gap:6px' }, h('b', { style: 'flex:1' }, kindName), btnExport,
    h('button', { class: 'icon', title: 'Remove', onclick: () => { ws.figures = ws.figures.filter(x => x !== f); renderFigures(); } }, '×')));
  ctrl.append(field('Title', h('input', { type: 'text', value: f.title, placeholder: '(optional)', oninput: e => { f.title = e.target.value; redraw(); } })));
  if (f.kind === 'strategy') {
    ctrl.append(field('Sample', h('select', { onchange: e => { f.sampleKey = e.target.value; redraw(); } },
      ws.samples.map(s => h('option', { value: s.key, selected: s === strategySample(f) }, s.name)))));
    ctrl.append(field('Down to', h('select', { title: 'The population to reach: one plot is drawn for every gate on the way, starting from All Events', onchange: e => { f.pop = e.target.value || null; redraw(); } }, popOptions(f.pop))));
    const endY = h('select', { disabled: !f.endX, onchange: e => { f.endY = e.target.value || null; redraw(); } }, channelOptions(f.endY, { allowHist: true }));
    ctrl.append(field('Then show', h('select', { title: 'Optional last plot of the final population, e.g. the markers of interest', onchange: e => { f.endX = e.target.value || null; endY.disabled = !f.endX; if (f.endX && f.endY === undefined) { f.endY = null; } redraw(); } },
      h('option', { value: '', selected: !f.endX }, '(nothing more)'), channelOptions(f.endX))));
    ctrl.append(field('against', endY));
  } else ctrl.append(field('X', h('select', { onchange: e => { f.x = e.target.value; redraw(); } }, channelOptions(f.x))));
  if (f.kind !== 'overlay-hist' && f.kind !== 'strategy') ctrl.append(field('Y', h('select', { onchange: e => { f.y = e.target.value || null; redraw(); } }, channelOptions(f.y, { allowHist: f.kind === 'batch' }))));
  if (f.kind !== 'overlay-hist') ctrl.append(field('Dot size', h('select', { onchange: e => { f.dotSize = +e.target.value; redraw(); } }, dotSizeOptions(f.dotSize))));
  if (f.kind !== 'overlay-hist') ctrl.append(field('Events', h('select', { title: 'Events shown per plot / series', onchange: e => { f.maxEvents = e.target.value === 'default' ? undefined : +e.target.value; redraw(); } }, eventLimitOptions(f.maxEvents, { withDefault: true }))));
  if (f.kind === 'strategy') {
    ctrl.append(field('Style', h('select', { onchange: e => { f.plotKind = e.target.value; redraw(); } }, kindOptions(f.plotKind))));
    ctrl.append(h('div', { style: 'display:flex;gap:12px;flex-wrap:wrap' },
      h('label', {}, h('input', { type: 'checkbox', checked: f.showGates !== false, onchange: e => { f.showGates = e.target.checked; redraw(); } }), 'Gates'),
      h('label', { title: 'Also draw the other gates on the same axes (otherwise only the gate on the path)' }, h('input', { type: 'checkbox', checked: !!f.allGates, onchange: e => { f.allGates = e.target.checked; redraw(); } }), 'Other gates too'),
      h('label', {}, h('input', { type: 'checkbox', checked: f.gateLabels !== false, onchange: e => { f.gateLabels = e.target.checked; redraw(); } }), 'Gate labels'),
      resetLabelsBtn()));
  } else if (f.kind === 'batch') {
    ctrl.append(field('Population', h('select', { onchange: e => { f.pop = e.target.value || null; redraw(); } }, popOptions(f.pop))));
    // plots per row and column (e.g. 3 × 2); set one and the other follows from the number of samples
    const samples = h('details', {}, h('summary', {}, 'Samples'));
    for (const sample of ws.samples) {
      samples.append(h('label', {}, h('input', { type: 'checkbox', checked: !f.sampleKeys || f.sampleKeys.includes(sample.key),
        onchange: e => {
          const keys = new Set(batchSamples(f).map(s => s.key));
          if (e.target.checked) keys.add(sample.key); else keys.delete(sample.key);
          if (keys.size === ws.samples.length) delete f.sampleKeys; else f.sampleKeys = [...keys];
          syncGrid(); redraw();
        } }), sample.name));
    }
    ctrl.append(samples);
    const num = (key, other, label) => h('input', { type: 'number', min: 1, max: Math.max(1, batchSamples(f).length), step: 1, class: 'grid-' + key, title: label, placeholder: 'auto',
      onchange: e => { const v = parseInt(e.target.value, 10); f[key] = v > 0 ? Math.min(v, Math.max(1, batchSamples(f).length)) : null; if (f[key]) delete f[other]; syncGrid(); redraw(); } });
    const colsIn = num('cols', 'rows', 'Plots per row (columns)'), rowsIn = num('rows', 'cols', 'Rows of plots');
    const fillSel = h('select', { class: 'grid-fill', title: 'Order of the samples in the grid', onchange: e => { f.fill = e.target.value; redraw(); } },
      h('option', { value: 'rows' }, 'Fill across rows'), h('option', { value: 'cols' }, 'Fill down columns'));
    const syncGrid = () => {
      const n = batchSamples(f).length;
      colsIn.max = rowsIn.max = Math.max(1, n);
      const g = batchGrid(n, f);
      colsIn.value = g ? g.cols : ''; rowsIn.value = g ? g.rows : '';
      fillSel.value = f.fill === 'cols' ? 'cols' : 'rows'; fillSel.disabled = !g;
    };
    syncGrid();
    ctrl.append(h('label', { class: 'grid-row' }, h('span', {}, 'Grid'), colsIn, h('span', { class: 'times' }, '×'), rowsIn,
      h('button', { class: 'btn small', title: 'Automatic: as many plots per row as fit', onclick: () => { delete f.cols; delete f.rows; syncGrid(); redraw(); } }, 'Auto')),
      h('label', {}, h('span', {}, ''), fillSel));
    ctrl.append(field('Style', h('select', { onchange: e => { f.plotKind = e.target.value; redraw(); } }, kindOptions(f.plotKind))));
    ctrl.append(h('div', { style: 'display:flex;gap:12px' },
      h('label', {}, h('input', { type: 'checkbox', checked: f.showGates !== false, onchange: e => { f.showGates = e.target.checked; redraw(); } }), 'Gates'),
      h('label', {}, h('input', { type: 'checkbox', checked: f.gateLabels !== false, onchange: e => { f.gateLabels = e.target.checked; redraw(); } }), 'Gate labels'),
      resetLabelsBtn()));
  } else {
    if (f.kind === 'overlay-dot') {
      ctrl.append(h('label', {}, h('input', { type: 'checkbox', checked: f.showGates !== false, onchange: e => { f.showGates = e.target.checked; redraw(); } }), 'Gates'),
        h('label', {}, h('input', { type: 'checkbox', checked: f.gateLabels !== false, onchange: e => { f.gateLabels = e.target.checked; redraw(); } }), 'Gate labels'));
    }
    if (f.kind === 'overlay-hist') {
      ctrl.append(field('Y scale', h('select', { onchange: e => { f.mode = e.target.value; redraw(); } },
        h('option', { value: 'mode', selected: f.mode === 'mode' }, 'Normalized to mode'), h('option', { value: 'count', selected: f.mode === 'count' }, 'Count'))));
      const isPreset = () => HIST_OFFSETS.some(([v]) => v === f.offset);
      const preset = h('select', { onchange: e => { if (e.target.value !== 'custom') { f.offset = +e.target.value; slider.value = f.offset; } slider.hidden = e.target.value !== 'custom' && isPreset(); redraw(); } },
        HIST_OFFSETS.map(([v, l]) => h('option', { value: v, selected: f.offset === v }, l)),
        h('option', { value: 'custom', selected: !isPreset() }, 'Custom…'));
      const slider = h('input', { type: 'range', min: 0, max: 1, step: 0.05, value: f.offset, hidden: isPreset(), title: 'Custom offset', oninput: e => { f.offset = +e.target.value; redraw(); } });
      ctrl.append(field('Offset', preset), h('label', {}, h('span', {}, ''), slider));
      ctrl.append(h('div', { style: 'display:flex;gap:12px' },
        h('label', {}, h('input', { type: 'checkbox', checked: f.smooth, onchange: e => { f.smooth = e.target.checked; redraw(); } }), 'Smooth'),
        h('label', {}, h('input', { type: 'checkbox', checked: f.fill, onchange: e => { f.fill = e.target.checked; redraw(); } }), 'Fill'),
        h('label', {}, h('input', { type: 'checkbox', checked: f.showGates !== false, onchange: e => { f.showGates = e.target.checked; redraw(); } }), 'Gates'),
        h('label', {}, h('input', { type: 'checkbox', checked: f.gateLabels !== false, onchange: e => { f.gateLabels = e.target.checked; redraw(); } }), 'Gate labels')));
      // refreshed on every redraw, so it follows changes to the series' populations
      ctrl.append(rangeRow);
    }
    ctrl.append(field('Labels', h('select', { title: 'Sample labels / legend', onchange: e => { f.labelMode = e.target.value; redraw(); } },
      [['inside', 'In the plot (drag to move)'], ['outside', 'Outside, right'], ['off', 'Off']].map(([v, l]) => h('option', { value: v, selected: (f.labelMode || 'inside') === v }, l)))),
      h('div', { style: 'display:flex;justify-content:flex-end' }, resetLabelsBtn()));
    const list = h('div', { class: 'series-list' });
    const renderSeries = () => {
      list.innerHTML = '';
      f.series.forEach((se, i) => list.append(h('div', { class: 'series-row' },
        h('input', { type: 'color', value: seriesColor(ws, se), oninput: e => { se.customColor = true; se.color = e.target.value; redraw(); } }),
        h('select', { onchange: e => { se.sampleId = e.target.value; redraw(); } }, ws.samples.map(s => h('option', { value: s.id, selected: s.id === se.sampleId }, s.name))),
        h('select', { onchange: e => { se.pop = e.target.value || null; syncAllPop(); redraw(); } }, popOptions(se.pop)),
        h('button', { class: 'icon', title: 'Move up', onclick: () => { if (i) { [f.series[i - 1], f.series[i]] = [f.series[i], f.series[i - 1]]; renderSeries(); redraw(); } } }, '↑'),
        h('button', { class: 'icon', onclick: () => { f.series.splice(i, 1); renderSeries(); syncAllPop(); redraw(); } }, '×'))));
    };
    // one menu that sets the population of every series at once (e.g. Singlets for all samples)
    const allPop = h('select', { title: 'Set the population of every series at once', onchange: e => {
      if (e.target.value === '__mixed') return;
      f.series.forEach(se => { se.pop = e.target.value || null; });
      renderSeries(); redraw();
    } });
    const commonPop = () => { const pops = new Set(f.series.map(se => se.pop || null)); return pops.size === 1 ? [...pops][0] : undefined; };
    const syncAllPop = () => {
      const common = commonPop();
      allPop.replaceChildren(...(common === undefined ? [h('option', { value: '__mixed', selected: true, disabled: true }, '— different per series —')] : []),
        ...popOptions(common === undefined ? '__none' : common));
    };
    const popSel = { get value() { return allPop.value === '__mixed' ? (f.series[0]?.pop || '') : allPop.value; } };
    renderSeries();
    syncAllPop();
    ctrl.append(h('label', {}, h('span', {}, 'Population'), allPop),
      h('div', { class: 'hint' }, 'Sets the gate for every series in one go; each series can still be changed below.'));
    ctrl.append(h('div', {}, h('b', {}, 'Series'), ' ', h('small', { class: 'hint' }, '(sample · population)')), list,
      h('div', { style: 'display:flex;gap:4px;flex-wrap:wrap' },
        h('button', { class: 'btn small', onclick: () => {
          const s = ws.activeSample() || ws.samples[0];
          f.series.push({ sampleId: s.id, pop: f.series.at(-1)?.pop ?? null, color: SERIES_COLORS[f.series.length % SERIES_COLORS.length] });
          renderSeries(); syncAllPop(); redraw();
        } }, '+ Series'),
        h('button', { class: 'btn small', title: 'One series per sample, using the population above', onclick: () => { f.series = ws.samples.map((s, i) => ({ sampleId: s.id, pop: popSel.value || null, color: SERIES_COLORS[i % SERIES_COLORS.length] })); renderSeries(); syncAllPop(); redraw(); } }, 'All samples'),
        h('button', { class: 'btn small', title: 'One series per child gate of the chosen population (active sample)', onclick: () => {
          const s = ws.activeSample() || ws.samples[0];
          const gates = ws.engine.list().filter(g => !popSel.value || g.parent === popSel.value);
          f.series = gates.map((g, i) => ({ sampleId: s.id, pop: g.id, color: g.color || SERIES_COLORS[i % SERIES_COLORS.length] }));
          renderSeries(); syncAllPop(); redraw();
        } }, 'Child gates')));
  }
  // size; with Keep ratio (default) changing one side scales the other
  const clampSize = v => Math.round(Math.min(1600, Math.max(150, v)));
  const wIn = h('input', { type: 'number', value: f.w, min: 150, max: 1600, step: 10 });
  const hIn = h('input', { type: 'number', value: f.h, min: 150, max: 1600, step: 10 });
  const slider = (side, label) => h('input', { type: 'range', min: 150, max: 1600, step: 1, value: f[side],
    'aria-label': label, oninput: e => setSize(side, +e.target.value) });
  const wSlider = slider('w', 'Figure width'), hSlider = slider('h', 'Figure height');
  const setSize = (side, v) => {
    if (!Number.isFinite(v) || v <= 0) return;
    const ratio = f.h / f.w;
    if (f.keepRatio !== false) {
      const factor = side === 'w' ? ratio : 1 / ratio;
      v = Math.min(1600 / factor, Math.max(150 / factor, v));
    }
    if (side === 'w') { f.w = clampSize(v); if (f.keepRatio !== false) f.h = clampSize(f.w * ratio); }
    else { f.h = clampSize(v); if (f.keepRatio !== false) f.w = clampSize(f.h / ratio); }
    wSlider.value = wIn.value = f.w; hSlider.value = hIn.value = f.h;
    redraw();
  };
  wIn.addEventListener('change', e => setSize('w', +e.target.value));
  hIn.addEventListener('change', e => setSize('h', +e.target.value));
  ctrl.append(h('div', { class: 'wh', style: 'display:flex;gap:12px;align-items:center;flex-wrap:wrap' },
    field('W', wIn), wSlider, field('H', hIn), hSlider,
    h('label', { title: 'Changing the width or height scales the other side to keep the shape' },
      h('input', { type: 'checkbox', checked: f.keepRatio !== false, onchange: e => { f.keepRatio = e.target.checked; } }), 'Keep ratio')));
  const card = h('div', { class: 'figure-card', 'data-fig': f.id }, ctrl, out);
  redraw();
  return card;
}

function updateRangeRow(f, row) {
  const drawing = app.figDrawing === f.id;
  const parent = overlayParent(f);
  const why = !f.series?.length ? 'Add series first' : 'The series use different populations; set them all to one (e.g. with “Set all to”)';
  row.replaceChildren(
    h('div', { style: 'display:flex;gap:6px;align-items:center;flex-wrap:wrap' },
      h('button', {
        class: 'btn small' + (drawing ? ' primary' : ''), disabled: parent === undefined,
        title: parent === undefined ? why : 'Drag across the histogram to draw one range gate that applies to every sample',
        onclick: () => { app.figDrawing = drawing ? null : f.id; renderFigures(); },
      }, drawing ? '↔ Drawing… (Esc to cancel)' : '↔ Range gate'),
      h('span', { class: 'hint' }, parent === undefined ? why : `gate goes under ${app.ws.engine.fullName(parent)}`)),
    drawing ? h('div', { class: 'hint-box' }, 'Drag across the overlay. The gate is shared by all samples, so each sample’s % is shown in its colour. Drag the label to move it, or the gate ends to adjust.') : '');
}

function drawFigure(f, out) {
  const ws = app.ws, theme = THEMES[app.theme];
  out.innerHTML = '';
  if (f.kind === 'strategy') {
    const s = strategySample(f), steps = strategySteps(f);
    out.append(h('div', { class: 'fig-title' }, f.title || `Gating strategy · ${s.name.replace(/\.fcs$/i, '')}`));
    if (!steps.length) { out.append(h('p', { class: 'hint' }, 'Choose the population to reach in “Down to” (or a channel in “Then show”).')); return; }
    const row = h('div', { class: 'batch-grid strategy-row' });
    steps.forEach((step, i) => {
      const c = h('canvas', { 'data-step': i, title: step.gate ? `${step.gate.name}: drag its label to move it` : 'Final population' });
      // each arrow stays with the plot it points to when the row wraps
      row.append(h('span', { class: 'strategy-step' }, i ? h('span', { class: 'strategy-arrow', 'aria-hidden': 'true' }, '→') : '', c));
      new FigureView(app, f, c, () => strategySpec(f, step, s, theme) || `${s.name}: channel missing`, { onLabelDone: () => drawFigure(f, out) }).draw();
    });
    out.append(row);
    return;
  }
  if (f.kind === 'batch') {
    const grid = h('div', { class: 'batch-grid' });
    const samples = batchSamples(f);
    const g = batchGrid(samples.length, f);
    if (g) { // fixed columns × rows (in the export too, which copies the positions on screen)
      grid.classList.add('fixed');
      grid.style.gridTemplateColumns = `repeat(${g.cols}, max-content)`;
      if (f.fill === 'cols') { grid.style.gridAutoFlow = 'column'; grid.style.gridTemplateRows = `repeat(${g.rows}, max-content)`; }
    }
    if (f.title) out.append(h('div', { class: 'fig-title' }, f.title));
    if (!samples.length) out.append(h('p', { class: 'hint' }, 'Select samples to include in this batch.'));
    for (const s of samples) {
      const c = h('canvas', { 'data-sample': s.id, title: 'Drag a gate label to move it (in every plot of this figure)' });
      grid.append(c);
      new FigureView(app, f, c, () => batchSpec(f, s, theme) || `${s.name}: channel missing`, { onLabelDone: () => drawFigure(f, out) }).draw();
    }
    out.append(grid);
    return;
  }
  const c = h('canvas');
  out.append(c);
  const view = new FigureView(app, f, c, () => { const spec = figureSpec(f, theme); return spec.series.length ? spec : 'No series with this channel'; },
    { editable: f.kind === 'overlay-hist' });
  view.draw();
}

function layoutComposite() {
  const gap = 24;
  let y = 0, W = 0;
  const items = [], texts = [], arrows = [];
  for (const card of $$('#figures .figure-card')) {
    const f = app.ws.figures.find(x => x.id === card.dataset.fig);
    if (!f) continue;
    const c = figureComposite(f, card.querySelector('.fig-out'));
    if (!c.items.length) continue;
    c.items.forEach(it => items.push({ ...it, y: it.y + y }));
    c.texts.forEach(t => texts.push({ ...t, y: t.y + y }));
    (c.arrows || []).forEach(a => arrows.push({ ...a, y: a.y + y }));
    W = Math.max(W, c.w); y += c.h + gap;
  }
  return { w: W, h: Math.max(0, y - gap), items, texts, arrows };
}

// ---------- statistics ----------
function statsColumns() {
  const ws = app.ws, cfg = ws.statsCfg;
  const pops = (cfg.pops ?? [null, ...ws.engine.list().map(g => g.id)]).filter(pid => !pid || ws.engine.get(pid));
  const chans = cfg.channels ?? ws.fluorChannels();
  const cols = [];
  for (const pid of pops) {
    const pname = ws.engine.fullName(pid);
    for (const sk of cfg.stats) {
      const def = STAT_DEFS.find(d => d.key === sk);
      if (!def) continue;
      if (!def.perChannel) { if (pid === null && sk === 'pctParent') continue; cols.push({ pid, stat: sk, ch: null, label: `${pname} | ${def.label}` }); }
      else for (const ch of chans) cols.push({ pid, stat: sk, ch, label: `${pname} | ${def.label} | ${ws.channelLabel(ch)}` });
    }
  }
  return cols;
}

// Raw values (NaN = blank) plus, per sample, why cells are blank because a channel is missing
function statsMatrix() {
  const ws = app.ws, eng = ws.engine;
  const cols = statsColumns();
  const missing = []; // [{ sample, channels: [], gates: [] }]
  const rows = ws.samples.map(s => {
    const cache = new Map(), chans = new Set(), gates = new Set();
    const row = [s.name, ...cols.map(c => {
      if (c.pid) for (const g of eng.path(c.pid)) {
        const lack = gateChannels(gateFor(g, s)).filter(ch => !s.hasChannel(ch));
        if (lack.length) { lack.forEach(ch => chans.add(ch)); gates.add(g.name); break; }
      }
      if (c.ch && !s.hasChannel(c.ch)) chans.add(c.ch);
      return statValue(eng, s, c.pid, c.stat, c.ch, cache);
    })];
    if (chans.size) missing.push({ sample: s.name, channels: [...chans].map(ch => ws.channelLabel(ch)), gates: [...gates] });
    return row;
  });
  return { cols, rows, missing };
}

function renderStatsControls() {
  const ws = app.ws;
  const box = $('#statsControls');
  box.innerHTML = '';
  const cfg = ws.statsCfg;
  const allPops = [null, ...ws.engine.list().map(g => g.id)];
  const pops = cfg.pops ?? allPops;
  const chans = cfg.channels ?? ws.fluorChannels();
  // each option list is a box the viewer can resize (drag its corner); the size is remembered in this browser
  const list = (key, items) => {
    const el = h('div', { class: 'stat-list', 'data-list': key }, items);
    const size = pref.get('statsBox-' + key, null);
    if (size) { el.style.width = size[0] + 'px'; el.style.height = size[1] + 'px'; }
    let first = true; // the observer fires once on attach; only real resizes are remembered
    new ResizeObserver(() => { if (first) { first = false; return; } if (el.isConnected && el.offsetWidth && el.offsetHeight) pref.set('statsBox-' + key, [el.offsetWidth, el.offsetHeight]); }).observe(el); // 0 = tab hidden
    return el;
  };
  box.append(
    h('fieldset', {}, h('legend', {}, 'Populations'), list('pops', allPops.map(pid => h('label', {}, h('input', {
      type: 'checkbox', checked: pops.includes(pid),
      onchange: e => { const cur = new Set(cfg.pops ?? allPops); e.target.checked ? cur.add(pid) : cur.delete(pid); cfg.pops = allPops.filter(p => cur.has(p)); renderStatsTable(); },
    }), ws.engine.fullName(pid))))),
    h('fieldset', {}, h('legend', {}, 'Statistics'), list('stats', STAT_DEFS.map(d => h('label', {}, h('input', {
      type: 'checkbox', checked: cfg.stats.includes(d.key),
      onchange: e => { cfg.stats = STAT_DEFS.map(x => x.key).filter(k => k === d.key ? e.target.checked : cfg.stats.includes(k)); renderStatsTable(); },
    }), d.label)))),
    h('fieldset', {}, h('legend', {}, 'Channels (for MFI etc.)'), list('channels', ws.allChannels().map(ch => h('label', {}, h('input', {
      type: 'checkbox', checked: chans.includes(ch),
      onchange: e => { const cur = new Set(cfg.channels ?? ws.fluorChannels()); e.target.checked ? cur.add(ch) : cur.delete(ch); cfg.channels = ws.allChannels().filter(c => cur.has(c)); renderStatsTable(); },
    }), ws.channelLabel(ch))))),
    h('div', { style: 'display:flex;flex-direction:column;gap:6px' },
      h('button', { class: 'btn primary', onclick: exportStatsCSV }, 'Export CSV…'),
      h('button', { class: 'btn', onclick: copyStats }, 'Copy (for Excel/Prism)'),
      h('button', { class: 'btn', id: 'btnStatsToTP', onclick: openStatsInThistlePlot, title: 'Open this table in Thistle Plot (statistics and graphs) in a new browser tab: one row per sample, one column per statistic' }, '📊 Open in Thistle Plot'),
      h('label', {}, 'Layout ', h('select', { onchange: e => { cfg.layout = e.target.value; renderStatsTable(); } },
        [['long', 'Long: row per sample × population'], ['wide', 'Wide: row per sample'], ['transposed', 'Transposed: column per sample']]
          .map(([v, l]) => h('option', { value: v, selected: (cfg.layout || 'wide') === v }, l)))),
      h('div', { class: 'hint-box', style: 'max-width:240px' }, 'MFI values are computed on compensated data (when compensation is on). Geo. mean uses positive events only.')));
}

// The table in the chosen layout: label cells are strings, value cells { v, stat } (v: raw number, NaN = blank)
function statsTableCells(layout) {
  const ws = app.ws;
  const { cols, rows, missing } = statsMatrix();
  const layoutMode = layout || ws.statsCfg.layout || 'wide';
  const cell = (v, stat) => ({ v, stat });
  let table;
  if (layoutMode === 'long') {
    const pops = [...new Set(cols.map(c => c.pid))];
    const statCols = [];
    for (const c of cols) { const k = c.stat + '|' + (c.ch || ''); if (!statCols.some(x => x.k === k)) statCols.push({ k, stat: c.stat, ch: c.ch, label: c.label.split(' | ').slice(1).join(' | ') }); }
    const header = ['Sample', 'Population', ...statCols.map(c => c.label)];
    const body = [];
    rows.forEach(r => pops.forEach(pid => {
      body.push([r[0], ws.engine.fullName(pid), ...statCols.map(sc => {
        const ci = cols.findIndex(c => c.pid === pid && c.stat === sc.stat && (c.ch || '') === (sc.ch || ''));
        return cell(ci < 0 ? NaN : r[ci + 1], sc.stat);
      })]);
    }));
    table = [header, ...body];
  } else {
    const header = ['Sample', ...cols.map(c => c.label)];
    const body = rows.map(r => [r[0], ...r.slice(1).map((v, i) => cell(v, cols[i].stat))]);
    table = layoutMode === 'wide' ? [header, ...body] : header.map((_, i) => [header[i], ...body.map(r => r[i])]);
  }
  return { table, missing };
}

// Text for CSV, Copy and Open in Thistle Plot: full precision, blank where not measured
function statsTableData(layout) {
  return statsTableCells(layout).table.map(r => r.map(c => typeof c === 'object' ? exportStat(c.v) : c));
}

// On screen: rounded for reading; each value cell carries its raw number in data-v (blank: data-v="") so other
// apps reading #statsTable (Thistle Notebook) get the exact value
function renderStatsTable() {
  const t = $('#statsTable'), note = $('#statsNote');
  note.textContent = ''; note.hidden = true;
  if (!app.ws.samples.length) { t.innerHTML = '<tr><td>No samples loaded.</td></tr>'; return; }
  const { table: [head, ...body], missing } = statsTableCells();
  const td = c => typeof c === 'object' ? `<td data-v="${esc(exportStat(c.v))}">${esc(formatStat(c.v, c.stat))}</td>` : `<td>${esc(c)}</td>`;
  t.innerHTML = '<thead><tr>' + head.map(c => `<th>${esc(c)}</th>`).join('') + '</tr></thead><tbody>' +
    body.map(r => '<tr>' + r.map(td).join('') + '</tr>').join('') + '</tbody>';
  if (missing.length) {
    const list = a => a.length > 1 ? a.slice(0, -1).join(', ') + ' and ' + a.at(-1) : a[0];
    note.textContent = 'Blank, not 0: ' + missing.map(m => missingPhrase(m.channels, m.sample) +
      (m.gates.length ? `, so ${list(m.gates)} cannot be applied (nor any gate inside ${m.gates.length > 1 ? 'them' : 'it'})` : '')).join('; ') + '.';
    note.hidden = false;
  }
}

const toCSV = rows => rows.map(r => r.map(c => /[",\n]/.test(c) ? `"${String(c).replace(/"/g, '""')}"` : c).join(',')).join('\n');
function exportStatsCSV() {
  const csv = toCSV(statsTableData());
  saveFile(`${safeName(app.ws.name)}_statistics_${dateStamp()}.csv`, csv, 'csv');
}
function copyStats() {
  const tsv = statsTableData().map(r => r.join('\t')).join('\n');
  navigator.clipboard.writeText(tsv).then(() => toast('Table copied'), () => toast('Clipboard not available', true));
}

// ---------- the statistics table in Thistle Plot ----------
// Opens Thistle Plot in a new tab and hands it the table (wide layout: a row per sample, a column per
// statistic, which Thistle Plot reads like a CSV file). Thistle suite handshake (window.postMessage):
//   Thistle Plot → opener  { type: 'thistle-ready', app: 'Thistle Plot' }       when it can take data
//   Thistle Flow → tab     { type: 'thistle-table', version: 1, from, appVersion, title, csv, rows, columns }
//   Thistle Plot → opener  { type: 'thistle-table-received', rows, columns }  after importing it
// Messages go only to/from the tab that was opened (event.source), addressed to its origin.
// If Thistle Plot cannot take it (an older version), the user is pointed to Export CSV + Thistle Plot's Open CSV,
// which reads this table correctly (pasting does not: TP's paste fills values into its existing replicate grid).
const TP_URL = 'https://actinomycetes.github.io/thistle-plot/';
function openStatsInThistlePlot() {
  const ws = app.ws;
  if (!ws.samples.length) return toast('Load samples first');
  const rows = statsTableData('wide');
  if (rows[0].length < 2) return toast('Tick at least one population and statistic first', true);
  const msg = { type: 'thistle-table', version: 1, from: APP_NAME, appVersion: APP_VERSION, title: `${ws.name}: statistics`,
    csv: toCSV(rows), rows: rows.length - 1, columns: rows[0].length - 1 };
  const targetUrl = window.TF_TP_URL || TP_URL;
  let expectedOrigin = 'null';
  try { expectedOrigin = new URL(targetUrl, location.href).origin; } catch { /* keep 'null' */ }
  const tab = window.open(targetUrl + '#from=thistle-flow', '_blank');
  const viaCSV = 'save the table with Export CSV… here and open it in Thistle Plot with ⬆ Open CSV…';
  if (!tab) return toast(`The new tab was blocked by the browser. Allow pop-ups for Thistle Flow, or ${viaCSV}`, true, { ms: 15000 });
  toast('Opening Thistle Plot in a new tab…', false, { ms: 6000 });
  let sent = false;
  const stop = () => { window.removeEventListener('message', onMsg); clearTimeout(timer); };
  const onMsg = e => {
    if (e.source !== tab || !e.data || typeof e.data !== 'object') return;
    if (expectedOrigin !== 'null' && e.origin !== expectedOrigin) return;
    if (e.data.type === 'thistle-ready' && !sent) { sent = true; tab.postMessage(msg, expectedOrigin !== 'null' ? expectedOrigin : '*'); }
    else if (e.data.type === 'thistle-table-received') { stop(); toast(`Opened in Thistle Plot: ${msg.rows} samples × ${msg.columns} columns`); }
  };
  window.addEventListener('message', onMsg);
  const reason = location.protocol === 'file:' ? 'browsers block direct hand-off from a local file://' : 'it may need updating';
  const timer = setTimeout(() => { stop(); toast(`Thistle Plot did not take the table (${reason}). Instead, ${viaCSV}`, false, { ms: 20000 }); }, window.TF_TP_WAIT || 20000);
}

// ---------- compensation & axis scales ----------
// Matrix editor with a live preview: every edit (typed, or nudged with the arrow keys) redraws the
// preview plots with the edited matrix before anything is applied to the samples.
function renderComp(root) {
  const ws = app.ws;
  root.innerHTML = '';
  if (!ws.samples.length) {
    root.append(h('div', { class: 'empty-state' }, h('h2', {}, 'Compensation'),
      h('p', {}, 'Load FCS files to see and adjust their spillover matrix here, with preview plots that update as you edit.')));
    return;
  }
  // kept while switching tabs: the preview settings and any edits not yet applied (per sample)
  const st = ws.compState ||= { pop: ws.selectedGate || null, maxEvents: 5000, view: 'edited', sel: null, sampleId: null, edits: {} };
  let s = ws.sampleById(st.sampleId) || ws.activeSample();
  const body = h('div', { class: 'comp-layout' });
  root.append(body);
  let m = null, preview = null;
  const draw = () => {
    body.innerHTML = '';
    const top = h('div', { class: 'row' }, h('label', {}, 'Sample'),
      h('select', { onchange: e => { s = ws.sampleById(e.target.value); st.sampleId = s.id; st.sel = null; draw(); } }, ws.samples.map(x => h('option', { value: x.id, selected: x === s }, x.name))));
    body.append(top);
    if (!s.spill) {
      body.append(h('p', {}, 'This file has no embedded spillover matrix ($SPILLOVER / SPILL). Spectral instruments (e.g. Sony ID7000/SA3800) usually export already-unmixed data, which needs no compensation.'),
        h('button', { class: 'btn', onclick: () => {
          const ch = ws.fluorChannels().filter(c => s.hasChannel(c));
          s.setSpill({ names: ch, matrix: ch.map((_, i) => ch.map((_, j) => (i === j ? 1 : 0))) });
          s.setCompEnabled(true); afterDataChange();
        } }, 'Create editable identity matrix'));
      return;
    }
    const missing = s.spillMissing();
    if (s.compError) body.append(h('p', { style: 'color:var(--danger)' }, s.compError));
    if (s.spillNote) body.append(h('p', { class: 'hint' }, s.spillNote));
    // a matrix that cannot be inverted cannot be used to compensate: refuse it with the reason
    const invertible = () => { try { invertMatrix(m); return true; } catch { toast('This matrix cannot be used: it cannot be inverted (two rows are proportional, or a diagonal value is 0).', true); return false; } };
    const names = s.spill.names;
    if (missing.length) {
      body.append(h('p', { style: 'color:var(--danger)' },
        `The embedded matrix refers to channel(s) not found in this file: ${missing.join(', ')}. Compensation cannot be applied until the names match (edit via Import CSV).`));
    }
    const kept = st.edits[s.id];
    m = kept && kept.length === names.length ? kept : s.spill.matrix.map(r => [...r]);
    st.edits[s.id] = m;
    const status = h('span', { class: 'hint comp-status' });
    const changed = () => m.some((r, i) => r.some((v, j) => v !== s.spill.matrix[i][j]));
    const refreshStatus = () => { status.textContent = changed() ? '● Edited: not applied yet' : ''; };
    const nz = (i, j) => (i !== j && m[i][j] !== 0 ? 'nz' : '');
    // heat map: yellow to orange for larger spillover values, blue for negative ones
    const heat = (inp, i, j) => {
      const v = m[i][j];
      if (i === j || !v) { inp.style.background = ''; inp.style.color = ''; return; }
      const t = Math.min(1, Math.sqrt(Math.abs(v) / 0.6));
      inp.style.background = v < 0 ? `rgba(59,130,246,${0.2 + 0.6 * t})` : `hsla(${48 - 24 * t}, 95%, 55%, ${0.18 + 0.72 * t})`;
      inp.style.color = t > 0.45 ? '#111827' : '';
    };
    const setVal = (i, j, v, inp) => {
      m[i][j] = Math.round(v * 1e6) / 1e6;
      if (inp) { inp.value = +m[i][j].toFixed(5); }
      inputs[i][j].className = nz(i, j) + (st.sel && st.sel[0] === i && st.sel[1] === j ? ' sel' : '');
      heat(inputs[i][j], i, j);
      refreshStatus(); preview?.update();
    };
    const pick = (i, j, { focusInput = false } = {}) => {
      if (i === j) return;
      if (st.sel) inputs[st.sel[0]][st.sel[1]].classList.remove('sel');
      st.sel = [i, j]; inputs[i][j].classList.add('sel');
      preview?.select(i, j);
      if (focusInput) inputs[i][j].focus();
    };
    const inputs = m.map((row, i) => row.map((v, j) => {
      const inp = h('input', { type: 'text', value: +v.toFixed(5), class: nz(i, j), 'data-i': i, 'data-j': j,
        title: i === j ? 'Diagonal (1)' : `${ws.channelLabel(names[i])} spill into ${ws.channelLabel(names[j])}. ↑/↓ nudge by 0.001 (Shift ×10, Alt ÷10)` });
      inp.addEventListener('focus', () => pick(i, j));
      inp.addEventListener('input', () => { const val = parseFloat(inp.value); if (Number.isFinite(val)) setVal(i, j, val); });
      inp.addEventListener('change', () => { inp.value = +m[i][j].toFixed(5); });
      inp.addEventListener('keydown', e => {
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
        e.preventDefault();
        const step = (e.shiftKey ? 0.01 : e.altKey ? 0.0001 : 0.001) * (e.key === 'ArrowUp' ? 1 : -1);
        setVal(i, j, m[i][j] + step, inp);
      });
      heat(inp, i, j);
      return inp;
    }));
    const matrixTable = h('div', { style: 'overflow:auto;max-height:42vh' }, h('table', { class: 'matrix' },
      h('tr', {}, h('th', { title: 'Rows: fluorochrome (source). Columns: detector.' }, 'from ↓  into →'), names.map(n => h('th', {}, ws.channelLabel(n)))),
      names.map((n, i) => h('tr', {}, h('th', {}, ws.channelLabel(n)), inputs[i].map(inp => h('td', {}, inp))))));
    const overlayBox = h('input', { type: 'checkbox', id: 'compOverlay', checked: !!st.overlay, disabled: st.view === 'raw',
      onchange: e => { st.overlay = e.target.checked; preview.overlay = st.overlay; preview.update(); } });
    const opts = h('div', { class: 'row comp-opts' },
      h('label', {}, 'Preview'),
      h('select', { title: 'Population whose events are previewed', onchange: e => { st.pop = e.target.value || null; preview.pop = st.pop; preview.prepare(); preview.update(); } }, popOptions(st.pop)),
      h('select', { title: 'Events shown in each preview plot', onchange: e => { st.maxEvents = +e.target.value; preview.maxEvents = st.maxEvents; preview.prepare(); preview.update(); } },
        [2000, 5000, 10000, 20000].map(n => h('option', { value: n, selected: n === st.maxEvents }, `${n.toLocaleString()} events`))),
      h('span', { class: 'seg-group', id: 'compView' },
        ...[['edited', 'Edited matrix'], ['raw', 'Uncompensated']].map(([v, l]) => h('button', { class: 'btn small' + (st.view === v ? ' primary' : ''), 'data-view': v, onclick: e => {
          st.view = v; preview.view = v; preview.update();
          e.target.parentNode.querySelectorAll('button').forEach(b => b.classList.toggle('primary', b.dataset.view === v));
          overlayBox.disabled = v === 'raw';
        } }, l))),
      h('label', { title: 'Draw the uncompensated events (grey) under the compensated ones (cyan) to see what the matrix changes' },
        overlayBox, ' Overlay uncompensated'));
    const actions = h('div', { class: 'row' },
      h('button', { class: 'btn primary', disabled: missing.length > 0, onclick: () => { if (!invertible()) return; const hadErr = !!s.compError; s.setSpill({ names, matrix: m.map(r => [...r]) }); if (hadErr) s.setCompEnabled(true); delete st.edits[s.id]; afterDataChange(); toast('Matrix applied'); } }, 'Apply to this sample'),
      h('button', { class: 'btn', onclick: () => {
        if (!invertible()) return;
        let n = 0;
        const mat = m.map(r => [...r]);
        for (const o of ws.samples) if (names.every(c => o.hasChannel(c))) { o.setSpill({ names: [...names], matrix: mat.map(r => [...r]) }); o.setCompEnabled(true); delete st.edits[o.id]; n++; }
        afterDataChange(); toast(`Matrix applied to ${n} sample(s)`);
      } }, 'Apply to all samples'),
      h('button', { class: 'btn', title: 'Undo the edits not yet applied (back to the matrix in use)', onclick: () => {
        m.forEach((r, i) => r.forEach((_, j) => setVal(i, j, s.spill.matrix[i][j], inputs[i][j])));
      } }, '↺ Reset edits'),
      h('button', { class: 'btn', id: 'btnCompFile', disabled: !s.spillFile,
        title: s.spillFile ? 'Put back the matrix stored in this FCS file (the file itself is never changed); click Apply to use it' : 'This file has no stored matrix',
        onclick: () => {
          const f = s.spillFile;
          if (f.names.length === names.length && f.names.every((n, i) => n === names[i])) {
            m.forEach((r, i) => r.forEach((_, j) => setVal(i, j, f.matrix[i][j], inputs[i][j])));
            toast('Matrix from the FCS file loaded: click Apply to use it');
          } else { // the matrix in use has other channels (e.g. imported): restore the file's one directly
            s.setSpill(JSON.parse(JSON.stringify(f))); delete st.edits[s.id]; afterDataChange();
            toast('Matrix from the FCS file restored (↶ Undo to go back)');
          }
        } }, '⟲ Matrix from file'),
      h('button', { class: 'btn', onclick: () => {
        const csv = [['', ...names].join(','), ...names.map((n, i) => [n, ...m[i]].join(','))].join('\n');
        saveFile(`spillover_${safeName(s.name)}_${dateStamp()}.csv`, csv, 'csv');
      } }, 'Export CSV'),
      h('label', { class: 'btn' }, 'Import CSV', h('input', { type: 'file', accept: '.csv,.txt', hidden: true, onchange: async e => {
        try {
          const rows = (await e.target.files[0].text()).trim().split(/\r?\n/).map(l => l.split(/[,\t]/).map(x => x.trim().replace(/^"|"$/g, '')));
          const nm = rows[0].slice(1); const mat = rows.slice(1).map(r => r.slice(1).map(Number));
          if (!nm.every(c => s.hasChannel(c))) throw new Error('matrix channels not found in sample: ' + nm.filter(c => !s.hasChannel(c)).join(', '));
          if (mat.length !== nm.length || mat.some(r => r.length !== nm.length || r.some(v => !Number.isFinite(v)))) throw new Error('matrix must be square and numeric');
          s.setSpill({ names: nm, matrix: mat }); s.setCompEnabled(true); delete st.edits[s.id]; afterDataChange();
        } catch (err) { toast('Import failed: ' + err.message, true); }
      } })), status);
    const left = h('div', { class: 'comp-left' },
      h('div', { class: 'row' }, h('label', {}, 'Compensation'), h('label', {}, h('input', { type: 'checkbox', checked: s.compEnabled, disabled: missing.length > 0, onchange: e => { s.setCompEnabled(e.target.checked); afterDataChange(); } }), ' apply to this sample')),
      h('p', { class: 'hint' }, 'Spillover fractions: row = fluorochrome (source), column = detector; 0.15 = 15%. The diagonal should be 1. Larger values are shaded yellow to orange, negative ones blue. Click a value (or a preview plot) and use ↑/↓ to nudge it: the preview updates as you type, and nothing changes in the samples until you apply. ⟲ Matrix from file puts back the matrix stored in the FCS file (files are never changed).'),
      matrixTable, actions);
    body.append(h('div', { class: 'comp-cols' }, left, h('div', { class: 'comp-right' }, opts)));
    if (missing.length) { body.querySelector('.comp-right').append(h('p', { class: 'hint' }, 'Preview needs every matrix channel in the file.')); return; }
    preview = new CompPreview({ ws, sample: s, names, matrix: m, pop: st.pop, maxEvents: st.maxEvents, view: st.view, theme: THEMES[app.theme] || THEMES.dark,
      onPick: (i, j) => pick(i, j, { focusInput: true }) });
    body.querySelector('.comp-right').append(
      h('div', { class: 'hint-box' }, 'Each plot shows the row channel (X) against the column channel (Y), for the matrix value in the same place. Cells positive only for the row dye should lie flat: if they slope up, raise the value; if they bend down below the rest, lower it.'),
      preview.el);
    left.append(preview.focusEl);
    preview.fit(body.querySelector('.comp-right').clientWidth);
    preview.updateNow();
    const first = st.sel || (names.length > 1 ? [0, 1] : null);
    if (first) pick(...first);
    refreshStatus();
  };
  draw();
}

function afterDataChange() { app.ws.engine.invalidate(); app.scheduleCommit(); renderAll(); }

// clicking an axis opens the quick menu at the click point
app.axisMenu = (def, axis, x, y) => axisMenu(def, axis, { getBoundingClientRect: () => ({ left: x, right: x, top: y, bottom: y }) });

function openTransforms(initial, axis) {
  const ws = app.ws;
  if (!ws.samples.length) return toast('Load samples first');
  let ch = initial || ws.allChannels()[0];
  const body = h('div');
  const draw = () => {
    const cfg = { ...ws.getCfg(ch) };
    delete cfg.auto; // anything applied from this dialog is a user choice
    body.innerHTML = '';
    const apply = () => { ws.transforms[ch] = { ...cfg }; afterTransform(); };
    const num = (key, label, step = 'any') => h('div', { class: 'row' }, h('label', {}, label), h('input', { type: 'number', step, value: cfg[key], onchange: e => {
      const next = { ...cfg, [key]: parseFloat(e.target.value) }, why = scaleProblem(next);
      if (why) { toast(why, true); e.target.value = cfg[key]; return; }
      cfg[key] = next[key]; apply();
    } }));
    body.append(
      axis ? h('p', { class: 'hint', style: 'margin-top:0' }, `Scales are set per channel, so every plot (and gate) using ${ws.channelLabel(ch)} follows this setting.`) : null,
      h('div', { class: 'row' }, h('label', {}, 'Channel'), h('select', { onchange: e => { ch = e.target.value; draw(); } }, channelOptions(ch))),
      h('div', { class: 'row' }, h('label', {}, 'Scale'), h('select', { onchange: e => {
        const kind = e.target.value;
        const { range } = ws.channelRange(ch);
        ws.transforms[ch] = kind === 'logicle' ? (({ auto, ...c }) => c)(defaultTransformFor('FL', range)) : kind === 'arcsinh' ? { kind, cofactor: 150, min: -1000, max: range } : kind === 'log' ? { kind, min: 10, max: range } : { kind, min: 0, max: range };
        afterTransform(); draw();
      } }, [['linear', 'Linear'], ['log', 'Log'], ['logicle', 'Biexponential (Logicle)'], ['arcsinh', 'Arcsinh']].map(([v, l]) => h('option', { value: v, selected: cfg.kind === v }, l)))));
    if (cfg.kind === 'linear' || cfg.kind === 'log') body.append(num('min', 'Minimum'), num('max', 'Maximum'));
    if (cfg.kind === 'arcsinh') body.append(num('cofactor', 'Cofactor'), num('min', 'Minimum'), num('max', 'Maximum'));
    if (cfg.kind === 'logicle') body.append(num('T', 'Top (T)'), num('W', 'Width basis (W)', 0.05), num('M', 'Decades (M)', 0.1), num('A', 'Extra neg. decades (A)', 0.1),
      h('p', { class: 'hint' }, 'Increase W to compress the region around zero (more linear area for spread-out negatives).'));
    body.append(h('div', { class: 'row' },
      cfg.kind === 'logicle' ? h('button', { class: 'btn', title: 'Estimate W from the 5th percentile of negative values in the active sample (Parks et al. 2006)', onclick: () => {
        const W = autoW(ch, cfg);
        if (W !== null) { cfg.W = W; apply(); draw(); }
      } }, 'Auto W') : null,
      h('button', { class: 'btn', onclick: () => { for (const c of ws.fluorChannels()) ws.transforms[c] = { ...cfg }; afterTransform(); toast('Applied to all fluorescence channels'); } }, 'Apply to all fluorescence channels'),
      h('button', { class: 'btn primary', onclick: closeModal }, 'Done')));
  };
  draw();
  openModal(axis ? `${axis.toUpperCase()} axis scale` : 'Axis scales', body);
}

function afterTransform() { app.ws.engine.invalidate(); app.scheduleCommit(); renderAll(); }

// ---------- workspace files & templates ----------
const fmtMB = n => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e8 ? 0 : 1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

// Workspace + original FCS files in one zip: workspace.json, fcs/<file>
async function workspaceBundle(ws) {
  const data = ws.serialize();
  const used = new Set(), entries = [];
  data.files = [];
  for (const [f, sampleKeys] of ws.sourceEntries()) {
    let entry = `fcs/${f.name}`, k = 2;
    while (used.has(entry.toLowerCase())) entry = `fcs/${f.name.replace(/(\.[^.]*)?$/, m => ` (${k++})${m}`)}`;
    used.add(entry.toLowerCase());
    data.files.push({ entry, name: f.name, sampleKeys });
    entries.push({ name: entry, data: f.data });
  }
  return createZip([{ name: 'workspace.json', data: JSON.stringify(data, null, 1) }, ...entries]);
}

app.saveWorkspace = async (ws = app.ws) => {
  ws.commit();
  const files = ws.sourceFiles();
  const canBundle = ws.samples.length > 0 && ws.samples.every(s => s.source);
  const size = files.reduce((t, f) => t + f.data.length, 0);
  const include = h('input', { type: 'checkbox', checked: canBundle, disabled: !canBundle });
  const name = await saveDialog({
    title: 'Save workspace', baseName: `${ws.name}`, ext: FILE_EXT,
    note: 'A workspace (.tflow) stores gates, scales, plots, layouts, statistics settings, compensation and metadata edits. With the FCS files included it reopens with all its samples on any computer; without them it is a small file that needs the FCS files next to it.',
    extra: h('label', { class: 'row' }, include, canBundle
      ? ` Include the ${files.length} FCS file${files.length === 1 ? '' : 's'} (${fmtMB(size)} before compression)`
      : ' Include the FCS files (not available: no samples loaded)'),
    makeData: async () => (include.checked ? new Blob([await workspaceBundle(ws)], { type: 'application/zip' }) : JSON.stringify(ws.serialize(), null, 1)),
  });
  if (name) { ws.dirty = false; renderWsTabs(); }
  return name;
};

const workspaceIsEmpty = ws => !(ws.samples.length || ws.engine.list().length || ws.figures.length || ws.plots.length);

// A workspace without embedded FCS files can reuse the current tab if its full sample list matches.
function targetWorkspace(data) {
  const ws = app.ws;
  if (workspaceIsEmpty(ws)) return ws;
  const saved = Workspace.savedSamples(data);
  const current = new Map(ws.samples.map(s => [s.key, s]));
  const exactMatch = saved.length > 0 && saved.length === ws.samples.length
    && new Set(saved.map(s => s.key)).size === saved.length && saved.every(({ key, file, dataset }) => {
      const sample = current.get(key);
      return sample && sample.fileName === file && sample.dataset === dataset;
    });
  if (!exactMatch) return newWorkspace(data.name);
  ws.commit();
  if (ws.dirty && !confirm(`Replace the current analysis in “${ws.name}”? It has unsaved changes.`)) return null;
  return ws;
}

async function loadWorkspaceFile(file) {
  try {
    const u8 = new Uint8Array(await file.arrayBuffer());
    if (isZip(u8)) return await loadBundle(u8);
    const data = JSON.parse(new TextDecoder().decode(u8));
    checkThistleFlowFile(data); // e.g. a Thistle Plot project: say which app opens it
    if (data.kind === 'template') return applyTemplateData(data);
    const ws = targetWorkspace(data);
    if (!ws) return;
    const missing = ws.deserialize(data);
    ws.rebase(); ws.dirty = false;
    renderAll();
    if (missing.length) locateDialog(ws, data, missing);
    else toast('Workspace loaded');
  } catch (err) { console.error(err); toast('Could not open the file: ' + niceError(err), true); }
}
// JSON errors from a file that is not a Thistle Flow file read better as a plain sentence
const niceError = err => (err instanceof SyntaxError ? 'it is not a Thistle Flow file.' : err.message);

async function loadBundle(u8) {
  toast('Opening workspace bundle…');
  const entries = await readZip(u8);
  const wsEntry = entries.find(e => e.name === 'workspace.json');
  if (!wsEntry) throw new Error('this is not a Thistle Flow workspace (no workspace.json inside)');
  const data = JSON.parse(new TextDecoder().decode(wsEntry.data));
  checkThistleFlowFile(data);
  const ws = workspaceIsEmpty(app.ws) ? app.ws : newWorkspace(data.name);
  const manifest = new Map((data.files || []).map(f => [f.entry, f]));
  const items = entries.filter(e => e.name.startsWith('fcs/')).map(e => {
    const file = manifest.get(e.name) || { name: e.name.slice(4) };
    return { name: file.name, buffer: bufferOf(e.data), sampleKeys: Workspace.storedSampleKeys(data, file) };
  });
  const { errors } = addSamples(ws, items);
  const missing = ws.deserialize(data);
  ws.rebase(); ws.dirty = false;
  renderAll();
  if (missing.length) locateDialog(ws, data, missing);
  if (errors.length) toast('Could not read: ' + errors.join('; '), true);
  else if (!missing.length) toast(`Workspace “${ws.name}” opened with ${ws.samples.length} sample(s)`);
}

// Missing FCS files: browsers cannot open files next to the workspace on their own, so the user
// picks the folder (all matching file names are loaded) or each file (any name).
function locateDialog(ws, data, missingKeys) {
  const want = new Set(missingKeys);
  const saved = Workspace.savedSamples(data);
  const sampleOf = new Map(saved.map(sample => [sample.key, sample]));
  const baseOf = sample => sample.file.toLowerCase();
  const body = h('div');
  const finish = msg => {
    const still = ws.deserialize(data);
    ws.rebase(); ws.dirty = false;
    want.clear(); still.forEach(k => want.add(k));
    renderAll();
    draw();
    if (msg) toast(msg);
    if (!want.size) { closeModal(); toast('All samples found — workspace complete'); }
  };
  const loadMatching = async files => {
    const fcs = files.filter(f => /\.(fcs|lmd)$/i.test(f.name));
    const items = [];
    for (const file of fcs) {
      const name = file.name.toLowerCase();
      const matching = saved.filter(s => baseOf(s) === name);
      const sharedName = new Set(matching.map(s => s.source)).size > 1
        || new Set(matching.map(s => s.dataset)).size !== matching.length
        || fcs.filter(f => f.name.toLowerCase() === name).length > 1;
      if (sharedName) continue;
      const missing = matching.filter(s => want.has(s.key));
      if (!missing.length) continue;
      const buffer = await file.arrayBuffer();
      const sampleKeys = Object.fromEntries(missing.filter(s => want.has(s.key)).map(s => [s.dataset, s.key]));
      items.push({ name: file.name, buffer, sampleKeys });
    }
    if (!items.length) { toast('No unique filename matches. Use Choose… next to each sample with a shared filename.', true); return; }
    const { added, errors } = addSamples(ws, items);
    finish(`Loaded ${added.length} sample(s)`);
    if (errors.length) toast('Could not load: ' + errors.join('; '), true);
  };
  const draw = () => {
    body.replaceChildren(
      h('div', { class: 'hint-box', style: 'margin:0 0 10px;max-width:560px' },
        'This workspace was saved without its FCS files, and a browser cannot open files next to it by itself. ',
        h('b', {}, 'Choose the folder'), ' that holds the FCS files (every file with a matching name is loaded), or choose each file. A file with a different name can be assigned with ', h('b', {}, 'Choose…'), '.'),
      want.size ? h('table', { class: 'prop-table', style: 'max-width:560px' },
        h('tr', {}, h('th', {}, 'Missing sample'), h('th', {}, 'Expected file'), h('th', {})),
        [...want].map(k => h('tr', {}, h('td', {}, sampleOf.get(k).label), h('td', { class: 'hint' }, sampleOf.get(k).file),
          h('td', {}, h('button', { class: 'btn small', onclick: async () => {
            const f = await pickFile('.fcs,.FCS,.lmd,.LMD');
            if (!f) return;
            const sample = sampleOf.get(k);
            const buffer = await f.arrayBuffer();
            if (!want.has(k)) return;
            const { added, errors } = addSamples(ws, [{ name: f.name, buffer, sampleKeys: { [sample.dataset]: k } }]);
            if (added.length) finish(`Assigned ${f.name} to ${sample.label}`);
            if (errors.length) toast('Could not load: ' + errors.join('; '), true);
          } }, 'Choose…'))))) : h('p', {}, 'All samples found.'),
      h('div', { class: 'row', style: 'justify-content:flex-end;margin-top:10px' },
        IS_IOS ? null : h('button', { class: 'btn primary', onclick: async () => loadMatching(await pickFiles({ folder: true })) }, '📂 Choose folder…'), // no folder picking on iPad
        h('button', { class: 'btn', onclick: async () => loadMatching(await pickFiles({ accept: '.fcs,.FCS,.lmd,.LMD' })) }, 'Choose files…'),
        h('button', { class: 'btn', onclick: closeModal }, want.size ? 'Later' : 'Done')));
  };
  draw();
  openModal(`Find the FCS files for “${ws.name}”`, body, { wide: true });
}

// Swap a sample's data file, keeping its identity (gates, figures, edits) where the channels allow
async function replaceSampleFile(ws, old, file) {
  try {
    const buffer = await file.arrayBuffer();
    const sets = parseFCS(buffer, file.name);
    const ds = sets[Math.min(old.dataset, sets.length - 1)];
    const ns = new Sample(ds);
    ns.id = old.id;
    ns.source = { name: file.name, data: new Uint8Array(buffer) };
    ns.key = old.key;
    if (old.spill && old.spill.names.every(c => ns.hasChannel(c))) { ns.setSpill(old.spill); ns.setCompEnabled(old.compEnabled); }
    ns.applyEdits({ ...old.edits, name: null });
    const missingCh = old.channelNames.filter(c => !ns.hasChannel(c));
    ws.samples[ws.samples.indexOf(old)] = ns;
    ws.engine.invalidate(old.id);
    ws.refreshAutoTransforms();
    ws.rebase(); ws.dirty = true;
    toast(missingCh.length ? `Replaced with ${file.name}. Channels not in the new file: ${missingCh.join(', ')}` : `Replaced ${old.name} with ${file.name}`, missingCh.length > 0);
  } catch (err) { toast('Could not replace the file: ' + err.message, true); }
}

async function saveTemplate() {
  const ws = app.ws;
  const includeComp = h('input', { type: 'checkbox', checked: !!ws.activeSample()?.spill });
  await saveDialog({
    title: 'Save analysis template', baseName: `${ws.name}_template`, ext: FILE_EXT,
    note: 'A template holds the gates, axis scales, plots, layout figures, statistics settings and marker labels — no sample data and no file references — so it can be applied to new samples in any workspace.',
    extra: h('label', { class: 'row' }, includeComp, ' Include the compensation matrix of the active sample'),
    makeData: () => JSON.stringify(ws.template({ includeComp: includeComp.checked }), null, 1),
  });
}

async function applyTemplate() {
  const file = await pickFile(OPEN_ACCEPT);
  if (!file) return;
  try {
    const u8 = new Uint8Array(await file.arrayBuffer());
    if (isZip(u8)) throw new Error('this file is a workspace with FCS files, not a template (use Load workspace)');
    const t = JSON.parse(new TextDecoder().decode(u8));
    checkThistleFlowFile(t);
    await applyTemplateData(t);
  } catch (err) { toast('Could not apply template: ' + niceError(err), true); }
}
async function applyTemplateData(t) {
  const ws = app.ws;
  if (t.kind !== 'template') throw new Error('this file is a workspace, not a template (use Load workspace)');
  if (ws.engine.list().length || ws.figures.length) {
    const ok = await choose('Apply template', `Replace the gates, plots and figures in “${ws.name}” with the template “${t.name || 'template'}”? You can undo this.`,
      [{ label: 'Cancel', value: false }, { label: 'Replace', value: true, primary: true }]);
    if (!ok) return;
  }
  const { compApplied } = ws.applyTemplate(t, SERIES_COLORS);
  app.scheduleCommit();
  renderAll();
  toast(`Template applied${t.compensation ? ` (compensation set on ${compApplied} sample(s))` : ''}`);
}

// ---------- tabs, tools, render ----------
function switchTab(tab) {
  app.ws.tab = tab;
  closePopover();
  renderAll();
}

function renderTab() {
  const tab = app.ws.tab;
  $$('.tabs button[data-tab]').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  $$('.tab').forEach(t => t.classList.toggle('active', t.id === 'tab-' + tab));
  if (tab === 'gating') renderGating();
  else if (tab === 'comp') renderComp($('#compRoot'));
  else if (tab === 'layout') renderFigures();
  else if (tab === 'stats') { renderStatsControls(); renderStatsTable(); }
  else renderProperties(app, $('#propsRoot'));
}

function renderAll({ keepGating = false } = {}) {
  renderWsTabs();
  renderSamples();
  renderGateTree();
  if (keepGating && app.ws.tab === 'gating') app.redrawAll(); else renderTab();
  updateGateButtons();
  updateUndoButtons();
  keepSoon();
}
app.renderAll = renderAll;
app.metaChanged = () => { app.ws.engine.invalidate(); app.scheduleCommit(); renderAll(); };

function setTool(t) {
  app.tool = t;
  $$('[data-tool]').forEach(b => b.classList.toggle('active', b.dataset.tool === t));
  for (const v of app.views.values()) v.cancel();
}
app.setTool = setTool;

async function loadDemo() {
  await loadBuffers(demoFiles().map(f => ({ name: f.name, buffer: f.buffer })));
}

// ---------- resizable panes ----------
function setupSplitters() {
  const side = $('#sidebar'), samples = $('#secSamples');
  const w = pref.get('sidebarW', null), sh = pref.get('samplesH', null);
  if (w) side.style.width = w + 'px';
  if (sh) samples.style.height = sh + 'px';
  let resizing = false;
  const drag = (el, onMove, onEnd) => el.addEventListener('pointerdown', e => {
    if (e.button !== 0 || resizing) return;
    e.preventDefault();
    resizing = true;
    document.body.classList.add('resizing');
    trackDrag(onMove, () => {
      resizing = false;
      document.body.classList.remove('resizing');
      onEnd();
    }, e);
  });
  drag($('#mainSplit'), e => { side.style.width = Math.max(180, Math.min(window.innerWidth * 0.6, e.clientX - side.getBoundingClientRect().left)) + 'px'; },
    () => pref.set('sidebarW', side.offsetWidth));
  drag($('#sideSplit'), e => { samples.style.height = Math.max(80, Math.min(side.clientHeight - 120, e.clientY - samples.getBoundingClientRect().top)) + 'px'; },
    () => pref.set('samplesH', samples.offsetHeight));
  const resetMain = () => { side.style.width = ''; pref.set('sidebarW', null); };
  const resetSide = () => { samples.style.height = ''; pref.set('samplesH', null); };
  $('#mainSplit').addEventListener('dblclick', resetMain); onDoubleTap($('#mainSplit'), resetMain);
  $('#sideSplit').addEventListener('dblclick', resetSide); onDoubleTap($('#sideSplit'), resetSide);
}

// ---------- wire up ----------
// iOS cannot filter by custom extensions (.fcs, .tflow would be greyed out)
if (IS_IOS) { $('#fileInput').removeAttribute('accept'); $('#wsInput').removeAttribute('accept'); document.documentElement.classList.add('ios'); }
$('#fileInput').addEventListener('change', e => { loadFiles(e.target.files); e.target.value = ''; });
$('#wsInput').addEventListener('change', e => { if (e.target.files[0]) loadWorkspaceFile(e.target.files[0]); e.target.value = ''; });
$('#btnDemo').addEventListener('click', loadDemo);
$('#btnTransforms').addEventListener('click', () => openTransforms(app.ws.plots.find(p => p.id === app.ws.focusedPlot)?.x));
$('#btnSaveWs').addEventListener('click', () => app.saveWorkspace());
$('#btnSaveTpl').addEventListener('click', saveTemplate);
$('#btnApplyTpl').addEventListener('click', applyTemplate);
$('#btnClear').addEventListener('click', clearSamples);
$('#btnTheme').addEventListener('click', () => { applyTheme(app.theme === 'dark' ? 'light' : 'dark', { remember: true }); renderTab(); });
$('#btnUndo').addEventListener('click', undo);
$('#btnRedo').addEventListener('click', redo);
$('#displayMax').addEventListener('change', e => { app.ws.displayMax = +e.target.value; renderGating(); });
$('#btnAddPlot').addEventListener('click', () => {
  const ws = app.ws;
  if (!ws.samples.length) return toast('Load samples first');
  const base = ws.plots.find(p => p.id === ws.focusedPlot) || ws.plots.at(-1);
  ws.plots.push({ id: uid('p'), pop: ws.selectedGate || base?.pop || null, x: base?.x || ws.allChannels()[0], y: base ? base.y : ws.allChannels()[1], kind: base?.kind || 'pseudo', size: base?.size });
  renderGating();
});
$('#btnDeleteGate').addEventListener('click', () => app.ws.selectedGate && deleteGate(app.ws.selectedGate));
$('#btnGlobalGate').addEventListener('click', revertSelectedGate);
$$('#quadStyle [data-qmode]').forEach(b => b.addEventListener('click', () => app.setQuadMode(b.dataset.qmode)));
$$('#gateEditMode button').forEach(b => b.addEventListener('click', () => switchGateEditMode(b.dataset.mode)));
$('#btnExportLayout').addEventListener('click', e => {
  if (!app.ws.figures.length) return toast('No figures in the layout');
  exportMenu(e.currentTarget, `${app.ws.name}_layout`, layoutComposite);
});
$$('.tabs button[data-tab]').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)));
$$('[data-tool]').forEach(b => b.addEventListener('click', () => setTool(b.dataset.tool)));

// ---------- help (shown over the app so nothing is lost) ----------
function openHelp() {
  const ov = $('#helpOv'), fr = $('#helpFrame');
  if (!fr.dataset.loaded) {
    fr.addEventListener('load', () => { try { fr.contentDocument.documentElement.dataset.theme = app.theme; } catch { /* other origin */ } });
    if (window.__HELP_HTML__) fr.srcdoc = window.__HELP_HTML__; // single-file build: manual built in
    else fr.src = 'help.html';
    fr.dataset.loaded = '1';
  } else { try { fr.contentDocument.documentElement.dataset.theme = app.theme; } catch { /* ignore */ } }
  ov.hidden = false;
  $('#helpClose').focus();
}
function closeHelp() {
  $('#helpOv').hidden = true;
  $('#helpLink').focus(); // give the keyboard back to the app (shortcuts, F1)
}
app.openHelp = openHelp;
$('#helpLink').addEventListener('click', e => {
  if (e.ctrlKey || e.metaKey || e.shiftKey || e.button === 1) return; // still opens a new tab on request
  e.preventDefault(); openHelp();
});
$('#helpClose').addEventListener('click', closeHelp);
$('#helpOv').addEventListener('pointerdown', e => { if (e.target.id === 'helpOv') closeHelp(); });
window.addEventListener('message', e => { if (e.data && e.data.thistleFlow === 'closeHelp') closeHelp(); });
$$('[data-addfig]').forEach(b => b.addEventListener('click', () => addFigure(b.dataset.addfig)));
$('#modalClose').addEventListener('click', closeModal);
$('#modal').addEventListener('pointerdown', e => { if (e.target.id === 'modal') closeModal(); });

// Any user interaction may have changed the analysis; commit() records it for undo if so.
for (const ev of ['change', 'click', 'mouseup', 'keyup', 'drop']) document.addEventListener(ev, () => app.scheduleCommit(0));
document.addEventListener('input', () => app.scheduleCommit(600));

document.addEventListener('keydown', e => {
  const typing = /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName);
  const mod = e.ctrlKey || e.metaKey;
  if (e.key === 'F1') { e.preventDefault(); openHelp(); return; }
  if (e.key === 'Escape' && !$('#helpOv').hidden) { closeHelp(); return; }
  if (mod && !typing && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (mod && !typing && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
  if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); app.saveWorkspace(); return; }
  if (typing) return;
  if (e.key === 'Escape') {
    if (modalOpen()) { closeModal(); return; }
    closePopover();
    for (const v of app.views.values()) v.cancel();
    if (app.figDrawing) { app.figDrawing = null; renderFigures(); }
    if (app.ws.selPlots.size) { app.ws.selPlots.clear(); updateSelectionUI(); }
    return;
  }
  if (modalOpen()) return;
  if (mod && e.key.toLowerCase() === 'a' && app.ws.tab === 'gating') { e.preventDefault(); app.ws.selPlots = new Set(app.ws.plots.map(p => p.id)); updateSelectionUI(); return; }
  if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault();
    if (app.ws.selectedGate) deleteGate(app.ws.selectedGate);
    else if (app.ws.tab === 'gating' && app.ws.selPlots.size) {
      const n = app.ws.selPlots.size;
      if (n > 1 && !confirm(`Close ${n} selected plots?`)) return;
      app.ws.plots = app.ws.plots.filter(p => !app.ws.selPlots.has(p.id)); app.ws.selPlots.clear(); renderGating();
    }
    return;
  }
  if (mod || e.altKey) return;
  if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && app.ws.samples.length > 1) { e.preventDefault(); stepSample(e.key === 'ArrowUp' ? -1 : 1); return; }
  const map = { v: 'select', r: 'rect', p: 'polygon', e: 'ellipse', q: 'quad', i: 'interval', s: 'split', z: 'zoom', a: 'auto' };
  if (map[e.key.toLowerCase()] && app.ws.tab === 'gating') setTool(map[e.key.toLowerCase()]);
});

window.addEventListener('beforeunload', e => {
  app.ws.commit();
  // no warning when the work is already kept in this browser (it reopens next time)
  if (app.workspaces.some(w => w.dirty) && !sessionKept()) { e.preventDefault(); e.returnValue = ''; }
});
// leaving or hiding the page: keep the latest state right away
window.addEventListener('pagehide', () => { clearTimeout(keepT); keepNow(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) { clearTimeout(keepT); keepNow(); } });

// drag & drop (into the current workspace tab)
let dragDepth = 0;
window.addEventListener('dragenter', e => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => {
  e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging');
  const files = [...e.dataTransfer.files];
  // Thistle files (and older .json/.zip workspaces); other Thistle apps' files get a plain message
  const isWs = f => /\.(tflow|json|zip|tplot|thistle|pprism)$/i.test(f.name);
  const wsFile = files.find(isWs);
  loadFiles(files.filter(f => !isWs(f))).then(() => wsFile && loadWorkspaceFile(wsFile));
});

applyTheme(pref.get('themeChoice', 'dark') === 'light' ? 'light' : 'dark');
$('#app-version').textContent = `v${APP_VERSION}`;
// Keep: Orion 1.1 (WebKit) shows the favicon only on pages whose title is set again from script (TP v0.17.1, TN v0.5.1).
document.title = `${APP_NAME} v${APP_VERSION} (Beta)`;
// Shown inside another page (Thistle Notebook), drop Flow's tab icon so the host keeps its own (v0.23.1: Orion showed an
// embedded app's icon on Thistle Notebook's tab)
if (EMBEDDED) document.querySelectorAll('link[rel="icon"],link[rel="apple-touch-icon"]').forEach(l => l.remove());
setupSplitters();
setupRubberBand();
newWorkspace('Workspace 1');
restoreSession();
