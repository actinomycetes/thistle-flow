// Sample data model: raw columns, compensation, transformed-value caches.
import { makeTransform } from './transforms.js';

let SAMPLE_ID = 0;

export function invertMatrix(m) {
  const n = m.length;
  const a = m.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  const scale = Math.max(1e-300, ...m.flat().map(Math.abs)); // singularity is judged relative to the matrix size
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(a[r][col]) > Math.abs(a[piv][col])) piv = r;
    if (!(Math.abs(a[piv][col]) > 1e-12 * scale)) throw new Error('Spillover matrix is singular');
    [a[col], a[piv]] = [a[piv], a[col]];
    const p = a[col][col];
    for (let j = 0; j < 2 * n; j++) a[col][j] /= p;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = a[r][col];
      if (f === 0) continue;
      for (let j = 0; j < 2 * n; j++) a[r][j] -= f * a[col][j];
    }
  }
  return a.map(row => row.slice(n));
}

export class Sample {
  constructor(ds) {
    this.id = 's' + (++SAMPLE_ID);
    this.name = this.originalDisplayName = ds.name;
    this.dataset = ds.dataset ?? 0;
    this.fileName = ds.fileName;
    this.instrument = ds.instrument;
    this.version = ds.version;
    this.text = ds.text;
    this.params = ds.params;
    this.raw = ds.columns;
    this.events = ds.events;
    this.channelNames = ds.params.map(p => p.name);
    // Compensation: matrix as embedded in the file (may be edited by user)
    this.spill = ds.spill ? { names: ds.spill.names.map(n => this.resolveChannel(n)), matrix: ds.spill.matrix.map(r => [...r]) } : null;
    // the matrix as stored in the file: never changed, so it can always be restored
    this.spillFile = this.spill ? JSON.parse(JSON.stringify(this.spill)) : null;
    this.spillNote = ds.spillNote || null; // e.g. an FCS 3.0 $COMP matrix that could not be used
    this.warnings = ds.warnings || [];
    this.compError = null;              // set when the matrix cannot be used (e.g. singular)
    // Sony writes APPLY_COMPENSATION=FALSE when the matrix should not be applied by default
    const applyFlag = String(ds.text.APPLY_COMPENSATION ?? 'TRUE').toUpperCase() !== 'FALSE';
    const dupes = this.spillDuplicates();
    if (dupes.length) {
      this.compEnabled = false;
      this.compError = `The spillover matrix lists the same channel more than once (${dupes.join(', ')}); compensation was switched off.`;
    } else {
      this.compEnabled = !!this.spill && applyFlag && this.spillMissing().length === 0;
    }
    this._comp = null;     // Map name -> Float32Array (compensated)
    this._unit = new Map(); // key -> Float32Array
    // Editable metadata. Originals are kept so edits can be reset/undone; files on disk are never modified.
    this.key = ds.name;     // stable identity used by saved workspaces
    this.textOrig = { ...ds.text };
    this.labelsOrig = ds.params.map(p => p.label);
    this.edits = { name: null, kw: {}, labels: {} };
    // Original file bytes { name, data: Uint8Array } (shared by datasets of one file), so a
    // workspace can be saved together with its FCS files
    this.source = null;
  }

  // Keywords that define the file layout; editing them would corrupt exported files.
  static isStructural(k) {
    return /^\$(BEGIN|END)(DATA|STEXT|ANALYSIS)$|^\$(BYTEORD|DATATYPE|MODE|NEXTDATA|PAR|TOT)$|^\$P\d+[BENRG]$/.test(k);
  }

  rename(name) { this.edits.name = name && name !== this.originalDisplayName ? name : null; this.name = name || this.originalDisplayName; }

  setKeyword(k, v) {
    k = k.trim().toUpperCase();
    if (Sample.isStructural(k)) throw new Error(`${k} describes the file layout and cannot be edited`);
    const m = /^\$P(\d+)S$/.exec(k);
    if (m) return this.setLabel(this.channelNames[+m[1] - 1], v);
    if (v === this.textOrig[k]) delete this.edits.kw[k]; else this.edits.kw[k] = v;
    if (v === null || v === undefined) delete this.text[k]; else this.text[k] = v;
  }

  setLabel(ch, label) {
    const i = this.channelIndex(ch);
    if (i < 0) return;
    label = (label || '').trim();
    this.params[i].label = label;
    if (label) this.text[`$P${i + 1}S`] = label; else delete this.text[`$P${i + 1}S`];
    if (label === (this.labelsOrig[i] || '')) delete this.edits.labels[ch]; else this.edits.labels[ch] = label;
  }

  // Replace all metadata edits (used by undo and workspace loading)
  applyEdits(e = {}) {
    this.text = { ...this.textOrig };
    this.params.forEach((p, i) => { p.label = this.labelsOrig[i]; });
    this.edits = { name: null, kw: {}, labels: {} };
    this.rename(e.name || null);
    for (const [k, v] of Object.entries(e.kw || {})) { try { this.setKeyword(k, v); } catch { /* structural: ignore */ } }
    for (const [ch, l] of Object.entries(e.labels || {})) this.setLabel(ch, l);
  }

  channelIndex(name) { return this.channelNames.indexOf(name); }

  // Spillover keywords sometimes reference $PnS labels or differ in case; map them onto $PnN names.
  resolveChannel(n) {
    if (this.channelNames.includes(n)) return n;
    const t = n.trim().toLowerCase();
    const byName = this.params.find(p => p.name.trim().toLowerCase() === t);
    if (byName) return byName.name;
    const byLabel = this.params.filter(p => p.label && p.label.trim().toLowerCase() === t);
    if (byLabel.length === 1) return byLabel[0].name;
    return n;
  }
  spillMissing() { return this.spill ? this.spill.names.filter(n => !this.hasChannel(n)) : []; }
  spillDuplicates() {
    if (!this.spill) return [];
    const seen = new Set(), dupes = [];
    for (const nm of this.spill.names) { if (seen.has(nm) && !dupes.includes(nm)) dupes.push(nm); seen.add(nm); }
    return dupes;
  }
  hasChannel(name) { return this.channelNames.includes(name); }
  label(name) {
    const p = this.params[this.channelIndex(name)];
    return p && p.label && p.label !== p.name ? `${p.label} :: ${p.name}` : name;
  }

  invalidate() { this._comp = null; this._unit.clear(); }

  setSpill(spill) { this.spill = spill ? { names: spill.names.map(n => this.resolveChannel(n)), matrix: spill.matrix } : null; this.compError = null; this.invalidate(); }
  setCompEnabled(on) { this.compEnabled = on; this.invalidate(); }

  _computeComp() {
    const comp = new Map();
    if (!this.compEnabled || !this.spill) { this._comp = comp; return; }
    const { names, matrix } = this.spill;
    const idx = names.map(n => this.channelIndex(n));
    const missing = names.filter((_, i) => idx[i] < 0);
    if (missing.length) {
      this.compEnabled = false;
      this.compError = `The spillover matrix refers to channel(s) not found in this file (${missing.join(', ')}); compensation was switched off.`;
      this._comp = comp;
      return;
    }
    const dupes = this.spillDuplicates();
    if (dupes.length) {
      this.compEnabled = false;
      this.compError = `The spillover matrix lists the same channel more than once (${dupes.join(', ')}); compensation was switched off.`;
      this._comp = comp;
      return;
    }
    let inv;
    try { inv = invertMatrix(matrix); } catch (err) {
      // never pretend to compensate: switch it off and say why
      this.compEnabled = false; this.compError = `The spillover matrix cannot be inverted (${err.message}); compensation was switched off.`;
      this._comp = comp;
      return;
    }
    this.compError = null;
    this._comp = comp;
    const n = names.length, N = this.events;
    const src = idx.map(i => this.raw[i]);
    const out = names.map(() => new Float32Array(N));
    const row = new Float64Array(n);
    for (let e = 0; e < N; e++) {
      for (let k = 0; k < n; k++) row[k] = src[k][e];
      for (let j = 0; j < n; j++) {
        let s = 0;
        for (let k = 0; k < n; k++) {
          const coefficient = inv[k][j];
          if (coefficient !== 0) s += row[k] * coefficient;
        }
        out[j][e] = s;
      }
    }
    names.forEach((nm, j) => this._comp.set(nm, out[j]));
  }

  // Compensated (if enabled) data for a channel.
  column(name) {
    if (!this._comp) this._computeComp();
    if (this._comp.has(name)) return this._comp.get(name);
    const i = this.channelIndex(name);
    if (i < 0) return null;
    return this.raw[i];
  }

  isCompensated(name) {
    if (!this._comp) this._computeComp();
    return this._comp.has(name);
  }

  // Values transformed to display units [0,1] with the given transform config.
  unit(name, cfg) {
    const key = name + '|' + JSON.stringify(cfg);
    let u = this._unit.get(key);
    if (u) return u;
    const col = this.column(name);
    if (!col) return null;
    const t = makeTransform(cfg);
    u = new Float32Array(col.length);
    for (let i = 0; i < col.length; i++) u[i] = t.fwd(col[i]);
    // transforms are global per channel, so drop stale versions for this channel
    for (const k of this._unit.keys()) if (k.startsWith(name + '|')) this._unit.delete(k);
    this._unit.set(key, u);
    return u;
  }
}
