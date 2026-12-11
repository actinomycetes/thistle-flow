// A workspace = one tab: a group of samples plus the analysis built on them
// (gates, axis scales, plots, layout figures, statistics settings, metadata edits),
// with per-mode undo/redo and (de)serialisation to workspace files and data-free templates.
import { GateEngine, validPalette } from './gates.js';
import { defaultTransformFor, scaleProblem } from './transforms.js';
import { APP_VERSION } from './version.js';

export const MODES = ['gating', 'comp', 'layout', 'stats', 'properties'];
const UNDO_LIMIT = 100;
let WS_N = 0;

const isScatterOrTime = ch => /^(FSC|SSC|BSC|FS|SS)|TIME|EVENT|WIDTH|^SAMPLEID/i.test(ch);

// ---- saved files (Thistle suite convention) ----
// Every file Thistle Flow saves has the extension .tflow (workspaces with or without the FCS files, and
// templates) and starts with { app: 'Thistle Flow', format: <integer>, appVersion, kind }. A workspace with
// its FCS files is a zip container (workspace.json + fcs/…) under the same extension.
// Format history: 1 = FlowLite, 2 = 'ThistleFlow' (.json/.zip), 3 = .tflow,
// 4 = each stored FCS file records its dataset index to sample key mapping.
export const APP_TITLE = 'Thistle Flow', FILE_EXT = 'tflow', FILE_FORMAT = 4;
const OWN_APP_NAMES = ['Thistle Flow', 'ThistleFlow', 'FlowLite'];
const SUITE = { 'Thistle Plot': { what: 'a Thistle Plot project', url: 'https://actinomycetes.github.io/thistle-plot/' } };
export const fileHeader = kind => ({ app: APP_TITLE, format: FILE_FORMAT, appVersion: APP_VERSION, kind });
// format of a saved file (files before format 3 stored it as `version`; templates then used version 1)
export const fileFormat = d => d.format ?? (d.kind === 'template' ? 2 : d.version ?? 1);
// Throws a plain message for files from other Thistle apps (or anything else)
export function checkThistleFlowFile(d) {
  if (d && OWN_APP_NAMES.includes(d.app)) return;
  const app = typeof d?.app === 'string' ? d.app.trim() : '';
  const other = SUITE[app] || (/^thistle\s*plot$/i.test(app.replace(/\s+/g, ' ')) ? SUITE['Thistle Plot'] : null);
  if (other) throw new Error(`This is ${other.what}; open it in Thistle Plot (${other.url}).`);
  if (/^thistle/i.test(app)) throw new Error(`This file was saved by ${app}; open it in that app.`);
  throw new Error('This is not a Thistle Flow file.');
}

export class Workspace {
  constructor(name) {
    this.id = 'ws' + (++WS_N);
    this.name = name || `Workspace ${WS_N}`;
    this.samples = [];
    this.activeId = null;
    this.transforms = {};
    this.plots = [];
    this.figures = [];
    // new workspaces: no channels ticked (per-channel statistics appear once a channel is chosen), wide layout
    this.statsCfg = { pops: null, stats: ['count', 'pctParent', 'median'], channels: [], layout: 'wide' };
    this.displayMax = 10000;   // events shown per 2-D plot (0 = all)
    this.selectedGate = null;
    this.focusedPlot = null;
    this.selPlots = new Set();
    this.selSamples = [];   // quick overlay in Gating (Ctrl/Shift-click in the sample list)
    this.tab = 'gating';
    this.engine = new GateEngine(ch => this.getCfg(ch));
    this.undo = Object.fromEntries(MODES.map(m => [m, []]));
    this.redo = Object.fromEntries(MODES.map(m => [m, []]));
    this.last = {};
    this.dirty = false;
    this.rebase();
  }

  // ---- channels ----
  activeSample() { return this.samples.find(s => s.id === this.activeId) || null; }
  sampleById(id) { return this.samples.find(s => s.id === id); }
  allChannels() {
    const seen = new Set(), out = [];
    for (const s of this.samples) for (const c of s.channelNames) if (!seen.has(c)) { seen.add(c); out.push(c); }
    return out;
  }
  channelLabel(ch) { const s = this.samples.find(x => x.hasChannel(ch)); return s ? s.label(ch) : ch; }
  fluorChannels() { return this.allChannels().filter(c => !isScatterOrTime(c) && !/-(H|W)$/i.test(c)); }

  // Display range for a channel = largest $PnR among loaded samples (log-amplified channels: f2*10^decades;
  // linear integer channels with gain: $PnR / gain)
  channelRange(ch) {
    let r = 0, logAmp = false, logMin = Infinity;
    for (const s of this.samples) {
      const p = s.params[s.channelIndex(ch)];
      if (!p) continue;
      if (p.ampE[0] > 0 && p.int) {
        logAmp = true;
        const f2 = p.ampE[1] > 0 ? p.ampE[1] : 1;
        logMin = Math.min(logMin, f2);
        r = Math.max(r, Math.pow(10, p.ampE[0]) * f2);
      } else if (p.int && p.gain && p.gain !== 1) {
        r = Math.max(r, (p.range || 0) / p.gain);
      } else {
        r = Math.max(r, p.range || 0);
      }
    }
    return { range: r || 262144, logAmp, logMin: Number.isFinite(logMin) ? logMin : 1 };
  }
  getCfg(ch) {
    if (!this.transforms[ch]) {
      const { range, logAmp, logMin } = this.channelRange(ch);
      this.transforms[ch] = logAmp ? { kind: 'log', min: logMin, max: range, auto: true } : defaultTransformFor(ch, range);
      // Time units differ a lot between instruments: scale to the acquisition actually recorded
      if (/time/i.test(ch) && !logAmp) {
        let max = 0;
        for (const s of this.samples) { const c = s.hasChannel(ch) ? s.raw[s.channelIndex(ch)] : null; if (c) for (let i = 0; i < c.length; i++) if (Number.isFinite(c[i]) && c[i] > max) max = c[i]; }
        if (max > 0) this.transforms[ch] = { kind: 'linear', min: 0, max: +(max * 1.02).toPrecision(3), auto: true };
      }
    }
    return this.transforms[ch];
  }
  // Re-derive automatic (never user-edited) scales after the sample set changes
  refreshAutoTransforms() { for (const [ch, cfg] of Object.entries(this.transforms)) if (cfg.auto) delete this.transforms[ch]; }

  // ---- undo / redo (one history per mode) ----
  snapshot(mode) {
    switch (mode) {
      case 'gating': return JSON.stringify({
        palette: this.palette, gates: this.engine.toJSON(), transforms: this.transforms, plots: this.plots, displayMax: this.displayMax,
      });
      case 'comp': return JSON.stringify(this.samples.map(s => [s.id, s.compEnabled, s.spill]));
      case 'layout': return JSON.stringify(this.figures);
      case 'stats': return JSON.stringify(this.statsCfg);
      case 'properties': return JSON.stringify(this.samples.map(s => [s.id, s.edits]));
    }
  }
  restore(mode, snap) {
    const v = JSON.parse(snap);
    if (mode === 'gating') {
      this.palette = v.palette; this.engine.load(v.gates); this.transforms = v.transforms; this.plots = v.plots; this.displayMax = v.displayMax;
      for (const s of this.samples) s.invalidate();
      this.engine.invalidate();
      if (this.selectedGate && !this.engine.get(this.selectedGate)) this.selectedGate = null;
      this.selPlots = new Set([...this.selPlots].filter(id => this.plots.some(p => p.id === id)));
    } else if (mode === 'comp') {
      for (const [id, enabled, spill] of v) {
        const s = this.sampleById(id); if (!s) continue;
        if (JSON.stringify(s.spill) !== JSON.stringify(spill)) s.setSpill(spill);
        if (s.compEnabled !== enabled) s.setCompEnabled(enabled);
      }
      this.engine.invalidate();
    } else if (mode === 'layout') this.figures = v;
    else if (mode === 'stats') this.statsCfg = v;
    else if (mode === 'properties') for (const [id, edits] of v) this.sampleById(id)?.applyEdits(edits);
  }
  // Record any changes since the last commit. Returns true if something changed.
  commit() {
    let changed = false;
    for (const m of MODES) {
      const cur = this.snapshot(m);
      if (cur === this.last[m]) continue;
      this.undo[m].push(this.last[m]);
      if (this.undo[m].length > UNDO_LIMIT) this.undo[m].shift();
      this.redo[m] = [];
      this.last[m] = cur;
      changed = true;
    }
    if (changed) this.dirty = true;
    return changed;
  }
  // Accept the current state as the baseline without creating undo steps (e.g. after loading data)
  rebase() { for (const m of MODES) this.last[m] = this.snapshot(m); }
  canUndo(m) { return this.undo[m].length > 0; }
  canRedo(m) { return this.redo[m].length > 0; }
  undoStep(m) {
    this.commit(); // never lose uncommitted edits
    if (!this.undo[m].length) return false;
    this.redo[m].push(this.last[m]);
    this.last[m] = this.undo[m].pop();
    this.restore(m, this.last[m]);
    this.dirty = true;
    return true;
  }
  redoStep(m) {
    if (!this.redo[m].length) return false;
    this.undo[m].push(this.last[m]);
    this.last[m] = this.redo[m].pop();
    this.restore(m, this.last[m]);
    this.dirty = true;
    return true;
  }

  // ---- workspace files (analysis + references to the FCS files, no event data) ----
  serialize() {
    const keyOf = id => this.sampleById(id)?.key;
    const sourceIds = new Map(this.sourceFiles().map((file, i) => [file, i]));
    return {
      ...fileHeader('workspace'), name: this.name, saved: new Date().toISOString(),
      palette: this.palette, transforms: this.transforms, gates: this.engine.toJSON(), plots: this.plots, displayMax: this.displayMax,
      figures: this.figures.map(f => ({ ...f, series: f.series?.map(se => ({ ...se, sampleKey: keyOf(se.sampleId), sampleId: undefined })) })),
      statsCfg: this.statsCfg,
      samples: this.samples.map(s => ({
        key: s.key, file: s.source?.name || s.fileName, source: sourceIds.get(s.source), dataset: s.dataset,
        compEnabled: s.compEnabled, spill: s.spill, edits: s.edits,
      })),
    };
  }

  // Group the saved samples by their original FCS bytes and dataset indices.
  sourceEntries() {
    const sources = new Map();
    for (const s of this.samples) {
      if (!s.source) continue;
      if (!sources.has(s.source)) sources.set(s.source, {});
      sources.get(s.source)[s.dataset] = s.key;
    }
    return sources;
  }
  sourceFiles() { return [...this.sourceEntries().keys()]; }

  static savedSamples(data) {
    const samples = fileFormat(data) >= 2 ? data.samples || [] : (data.samples || []).map(key => ({ key }));
    return samples.map(({ key, file, dataset, source, edits }) => {
      const suffix = / \[(\d+)\]$/.exec(key);
      return {
        key, file: file || key.replace(/ \[\d+\]$/, ''), source,
        dataset: dataset ?? (suffix ? Number(suffix[1]) - 1 : 0), label: edits?.name || key,
      };
    });
  }
  // Legacy bundles and kept sessions did not store dataset indices beside the source files.
  static storedSampleKeys(data, file) {
    if (file.sampleKeys) return file.sampleKeys;
    return Object.fromEntries(Workspace.savedSamples(data).filter(s => s.file === file.name).map(s => [s.dataset, s.key]));
  }
  // Returns the list of sample keys referenced by the file but not loaded in this workspace
  deserialize(ws) {
    checkThistleFlowFile(ws);
    if (ws.kind === 'template') throw new Error('this is a template; use “Apply template”');
    const byKey = k => this.samples.find(s => s.key === k)
      || (fileFormat(ws) < 4 ? this.samples.find(s => s.name === k) : undefined);
    if (ws.name) this.name = ws.name;
    this.palette = validPalette(ws.palette) ? ws.palette : undefined;
    this.transforms = {};
    for (const [ch, cfg] of Object.entries(ws.transforms || {})) {
      if (!scaleProblem(cfg)) this.transforms[ch] = cfg;
    }
    this.engine.load(ws.gates || []);
    this.plots = ws.plots || [];
    this.statsCfg = { layout: 'long', ...(ws.statsCfg || this.statsCfg) };
    if (ws.displayMax !== undefined) this.displayMax = ws.displayMax;
    this.figures = (ws.figures || []).map(f => ({ ...f, series: f.series?.map(se => ({ ...se, sampleId: byKey(se.sampleKey ?? se.sampleName)?.id })).filter(se => se.sampleId) }));
    let missing = [];
    if (fileFormat(ws) >= 2) {
      for (const e of ws.samples || []) {
        const s = byKey(e.key); if (!s) { missing.push(e.key); continue; }
        if (e.spill) s.setSpill(e.spill);
        s.setCompEnabled(!!e.compEnabled && !!s.spill);
        s.applyEdits(e.edits);
      }
    } else { // version 1 (FlowLite)
      for (const [name, c] of Object.entries(ws.compensation || {})) {
        const s = byKey(name); if (!s) continue;
        if (c.spill) s.setSpill(c.spill);
        s.setCompEnabled(!!c.enabled && !!s.spill);
      }
      missing = (ws.samples || []).filter(n => !byKey(n));
    }
    // restore the saved order of the samples (samples not in the file keep their place at the end)
    const order = Workspace.savedSamples(ws);
    const ranks = new Map(order.map(({ key }, i) => [byKey(key), i]));
    const rank = s => ranks.get(s) ?? order.length;
    this.samples = this.samples.map((s, i) => [s, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([s]) => s);
    this.selectedGate = null; this.selPlots.clear();
    this.engine.invalidate();
    return missing;
  }

  // ---- templates: the analysis without any data, applicable to other samples ----
  template({ includeComp = true } = {}) {
    const s = this.activeSample();
    const labels = {};
    for (const smp of this.samples) for (const [ch, l] of Object.entries(smp.edits.labels)) labels[ch] = l;
    return {
      ...fileHeader('template'), palette: this.palette, name: this.name, saved: new Date().toISOString(),
      transforms: Object.fromEntries(Object.entries(this.transforms).filter(([, c]) => !c.auto)),
      // per-sample gate adjustments belong to specific files, so templates keep only the global gates
      gates: this.engine.toJSON().map(({ overrides, ...g }) => g), plots: this.plots, displayMax: this.displayMax, statsCfg: this.statsCfg,
      // overlay series are stored by position; a series set that covered every sample re-expands to all samples
      figures: this.figures.map(f => {
        if (f.kind === 'batch' && f.sampleKeys) {
          const { sampleKeys, ...settings } = f;
          return { ...settings, sampleIndices: this.samples.flatMap((s, i) => sampleKeys.includes(s.key) ? [i] : []) };
        }
        if (!f.series) return f;
        const idx = f.series.map(se => this.samples.findIndex(x => x.id === se.sampleId));
        const all = this.samples.length > 1 && new Set(idx).size === this.samples.length && f.series.length === this.samples.length;
        return { ...f, allSamples: all, series: f.series.map((se, i) => ({ pop: se.pop, color: se.color, customColor: se.customColor, label: se.label, sampleIndex: idx[i] })) };
      }),
      compensation: includeComp && s?.spill ? { names: s.spill.names, matrix: s.spill.matrix } : null,
      labels,
    };
  }
  applyTemplate(t, colors) {
    checkThistleFlowFile(t);
    if (t.kind !== 'template') throw new Error('not a Thistle Flow template');
    this.palette = validPalette(t.palette) ? t.palette : undefined;
    this.engine.load(JSON.parse(JSON.stringify(t.gates || [])));
    for (const [ch, cfg] of Object.entries(t.transforms || {})) {
      if (!scaleProblem(cfg)) this.transforms[ch] = cfg;
    }
    this.plots = (t.plots || []).map(p => ({ ...p }));
    if (t.displayMax !== undefined) this.displayMax = t.displayMax;
    if (t.statsCfg) this.statsCfg = { ...t.statsCfg };
    this.figures = (t.figures || []).map(f => {
      if (f.kind === 'batch' && f.sampleIndices) {
        const { sampleIndices, ...settings } = f;
        return { ...settings, sampleKeys: sampleIndices.flatMap(i => this.samples[i] ? [this.samples[i].key] : []) };
      }
      if (!f.series) return { ...f };
      let series;
      if (f.allSamples) {
        const pop = f.series[0]?.pop ?? null;
        series = this.samples.map((s, i) => ({ sampleId: s.id, pop, color: colors[i % colors.length] }));
      } else {
        series = f.series.map(se => ({ ...se, sampleId: this.samples[se.sampleIndex]?.id })).filter(se => se.sampleId);
        series.forEach(se => delete se.sampleIndex);
      }
      const { allSamples, ...rest } = f;
      return { ...rest, series };
    });
    let compApplied = 0;
    if (t.compensation) for (const s of this.samples) {
      if (!t.compensation.names.every(c => s.hasChannel(c) || s.resolveChannel(c) !== c)) continue;
      s.setSpill({ names: [...t.compensation.names], matrix: t.compensation.matrix.map(r => [...r]) });
      s.setCompEnabled(s.spillMissing().length === 0);
      compApplied++;
    }
    for (const [ch, l] of Object.entries(t.labels || {})) for (const s of this.samples) if (s.hasChannel(ch)) s.setLabel(ch, l);
    this.selectedGate = null; this.selPlots.clear();
    this.engine.invalidate();
    return { compApplied };
  }
}
