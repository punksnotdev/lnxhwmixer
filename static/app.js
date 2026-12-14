'use strict';
/* Mixer PoC. No build step, no dependencies.
   Views: Mixer (alsamixer-style strips + settings), Matrix (mixer gain grid +
   fader bank for one mix), Routing (destination x source grid). */

// ---------------------------------------------------------------- helpers
const $ = (s, el = document) => el.querySelector(s);
function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(9)) if (k != null && k !== false) e.append(k.nodeType ? k : String(k));
  return e;
}
const pad2 = n => String(n).padStart(2, '0');
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const isW = c => (c.access || '').includes('w');
const numSort = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true });

// ---------------------------------------------------------------- state
const S = {
  cards: [], card: null, ctls: new Map(), byName: new Map(), subs: new Map(),
  view: null, model: null, selMix: null, linked: new Map(),
};

function on(numid, fn) {
  if (!S.subs.has(numid)) S.subs.set(numid, new Set());
  S.subs.get(numid).add(fn);
  const c = S.ctls.get(numid);
  if (c) fn(c);
}
function notify(numid) {
  const c = S.ctls.get(numid);
  for (const fn of S.subs.get(numid) || []) fn(c);
}

// ---------------------------------------------------------------- dB
function toDb(c, raw) {
  const d = c.db; if (!d) return null;
  const lo = c.min, hi = c.max;
  const off = raw === lo && (d.mute || d.min <= -100); // e.g. Scarlett 1st gen: -128 dB, no mute flag
  if (d.kind === 'scale') return off ? -Infinity : d.min + (raw - lo) * d.step;
  if (d.kind === 'minmax') {
    if (off) return -Infinity;
    return hi === lo ? d.min : d.min + (raw - lo) * (d.max - d.min) / (hi - lo);
  }
  if (d.kind === 'linear') {
    const a = d.min <= -9999 ? 0 : 10 ** (d.min / 20), b = 10 ** (d.max / 20);
    const g = a + (raw - lo) / (hi - lo) * (b - a);
    return g <= 0 ? -Infinity : 20 * Math.log10(g);
  }
  if (d.kind === 'range') {
    for (const r of d.ranges) if (r.scale && raw >= r.rmin && raw <= r.rmax) {
      if (r.scale.mute && raw === lo) return -Infinity;
      return r.scale.min + (raw - r.rmin) * r.scale.step;
    }
  }
  return null;
}
function rawForDb(c, db) {
  if (!c.db || c.max - c.min > 4096) return null;
  let best = null, bd = Infinity;
  for (let r = c.min; r <= c.max; r++) {
    const v = toDb(c, r); if (v == null || v === -Infinity) continue;
    const dd = Math.abs(v - db); if (dd < bd) { bd = dd; best = r; }
  }
  return bd <= 1 ? best : null;
}
function fmtDb(v) {
  if (v == null) return '';
  if (v === -Infinity) return '−∞';
  const s = Math.abs(v) < 0.05 ? '0' : (Math.round(v * 10) / 10).toString();
  return (v > 0.05 ? '+' : '') + s.replace('-', '−');
}
function fmtVal(c, raw) {
  const db = toDb(c, raw);
  if (db != null) return fmtDb(db) + (db === -Infinity ? '' : ' dB');
  if (c.max - c.min > 1) return Math.round((raw - c.min) / (c.max - c.min) * 100) + '%';
  return String(raw);
}
/* Fader law: travel is spent where ears care (-40..+6 dB), like a console,
   instead of linear raw units. Used for faders and matrix cells alike. */
const TAPER = [[-130, 0], [-80, .03], [-60, .1], [-40, .24], [-30, .36], [-20, .5], [-10, .68], [-5, .78], [0, .87], [6, 1], [12, 1.1], [24, 1.3]];
function taperF(db) {
  if (db === -Infinity || db <= TAPER[0][0]) return 0;
  for (let i = 1; i < TAPER.length; i++) {
    const [d0, p0] = TAPER[i - 1], [d1, p1] = TAPER[i];
    if (db <= d1) return p0 + (db - d0) / (d1 - d0) * (p1 - p0);
  }
  return TAPER[TAPER.length - 1][1];
}
function posTable(c) {
  if ('_pt' in c) return c._pt;
  const n = c.max - c.min, lo = c.db && toDb(c, c.min), hi = c.db && toDb(c, c.max);
  if (!c.db || n > 4096 || hi == null || hi > 12.01 || !(lo === -Infinity || lo < -20)) return (c._pt = null);
  const f = [];
  for (let r = c.min; r <= c.max; r++) f.push(taperF(toDb(c, r) ?? -Infinity));
  const f0 = f[0], f1 = f[f.length - 1];
  return (c._pt = f.map(v => (v - f0) / ((f1 - f0) || 1)));
}
function pos(c, raw) {
  const t = posTable(c);
  return t ? t[raw - c.min] : (raw - c.min) / ((c.max - c.min) || 1);
}
function rawAt(c, p) {
  const t = posTable(c);
  if (!t) return Math.round(c.min + p * (c.max - c.min));
  let lo = 0, hi = t.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (t[mid] < p) lo = mid + 1; else hi = mid; }
  if (lo > 0 && Math.abs(t[lo - 1] - p) <= Math.abs(t[lo] - p)) lo--;
  return c.min + lo;
}

// ---------------------------------------------------------------- transport
const outbox = new Map();
let flushTimer = null, inflight = false;

function setCtl(numid, values) {
  const c = S.ctls.get(numid); if (!c || !isW(c)) return;
  c.values = values;
  c._hold = performance.now() + 600; // ignore stale echoes while dragging
  notify(numid);
  outbox.set(numid, values);
  if (!flushTimer) flushTimer = setTimeout(flush, 20);
}
async function flush() {
  flushTimer = null;
  if (inflight) { flushTimer = setTimeout(flush, 20); return; }
  if (!outbox.size) return;
  const sets = [...outbox].map(([numid, values]) => ({ numid, values }));
  outbox.clear(); inflight = true;
  try {
    await fetch(`/api/cards/${S.card}/set`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sets }),
    });
  } catch (e) { console.warn(e); }
  inflight = false;
  if (outbox.size && !flushTimer) flushTimer = setTimeout(flush, 20);
}

function connect() {
  const es = new EventSource('/api/events');
  let hadError = false;
  es.onopen = () => {
    $('#conn').className = 'conn ok';
    if (hadError && S.card) loadCard(S.card, true); // resync after a drop
  };
  es.onerror = () => { $('#conn').className = 'conn bad'; hadError = true; };
  es.onmessage = ev => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'cards') { loadCards(false); return; } // hot-plug
    if (msg.card !== S.card) return;
    const now = performance.now();
    for (const u of msg.updates) {
      const c = S.ctls.get(u.numid);
      if (!c || (c._hold && now < c._hold)) continue;
      c.values = u.values;
      notify(u.numid);
    }
  };
}

// ---------------------------------------------------------------- model
const MATRIX_RES = [
  { re: /^Mix ([A-Z]) Input (\d+) Playback Volume$/, mix: 1, inp: 2 },   // scarlett2 (gen 2/3/4, clarett)
  { re: /^Matrix (\d+) Mix ([A-Z]) Playback Volume$/, mix: 2, inp: 1 },  // scarlett gen 1
];
const HIDE = /( Jack$|Channel Map|^ELD$|^IEC958)/;
const SUFFIX = /\s*(Playback|Capture)?\s*(Volume|Switch|Enum|Enu|Route)$/; // 'Enu': names cut at 43 chars

function splitName(c) {
  const name = c.name;
  let m = name.match(/^Line (?:Out )?(\d+)\b\s*(?:\(([^)]*)\))?(.*)$/);
  if (m) return { key: `Line ${+m[1]}`, title: m[2], rest: m[3] };
  m = name.match(/^(Line In \d+(?:-\d+)?|Input \d+|Master \d+[LR]?|Mix [A-Z])\b\s*(?:\(([^)]*)\))?(.*)$/);
  if (m) return { key: m[1], title: m[2], rest: m[3] };
  const base = name.replace(SUFFIX, '').trim();
  const key = (base || (name.match(/^(Playback|Capture)/) || [name])[0]) + (c.index ? ` #${c.index}` : '');
  return { key, rest: name.slice(base.length) };
}
function ctlKind(c) {
  if (c.type === 'BOOLEAN') return 'switch';
  if (c.type === 'ENUMERATED') return 'enum';
  if (c.max - c.min >= 2 || c.db) return 'volume';
  return 'value';
}

function buildModel(list) {
  const usable = list.filter(c => c.values && ['MIXER', 'CARD'].includes(c.iface) && !HIDE.test(c.name));
  const model = { matrix: null, routing: [], strips: [], general: [], families: [], cards: [], lineDesc: new Map() };
  const cells = new Map(), mixes = new Set(), inputs = new Set(), rest = [];

  for (const c of list) {
    const m = c.name.match(/^Line (\d+) \(([^)]*)\)/);
    if (m) model.lineDesc.set(+m[1], m[2]);
  }
  for (const c of usable) {
    let hit = false;
    for (const p of MATRIX_RES) {
      const m = c.name.match(p.re);
      if (m) { const mix = m[p.mix], inp = +m[p.inp]; cells.set(`${mix}|${inp}`, c); mixes.add(mix); inputs.add(inp); hit = true; break; }
    }
    if (hit) continue;
    if (c.name === 'Level Meter') continue; // TODO: meters
    if (c.type === 'ENUMERATED' && (c.items || []).length >= 8 && isW(c)) { model.routing.push(c); continue; }
    rest.push(c);
  }
  if (cells.size) model.matrix = { cells, mixes: [...mixes].sort(), inputs: [...inputs].sort((a, b) => a - b) };
  model.routing.sort((a, b) => destRank(a) - destRank(b) || numSort(a.name, b.name));

  // group the rest into strips / settings
  const groups = new Map();
  for (const c of rest) {
    const sp = splitName(c);
    if (!groups.has(sp.key)) groups.set(sp.key, { key: sp.key, title: null, ctls: [] });
    const g = groups.get(sp.key);
    if (sp.title) g.title = sp.title;
    c._label = sp.rest.replace(SUFFIX, '').trim() || '';
    c._dir = /Capture/.test(c.name) ? 'Capture' : /Playback/.test(c.name) ? 'Playback' : '';
    g.ctls.push(c);
  }
  const settings = [];
  for (const g of groups.values()) {
    (g.ctls.some(c => ctlKind(c) === 'volume') ? model.strips : settings).push(g);
  }
  model.strips.sort((a, b) => (b.key === 'Master') - (a.key === 'Master') || numSort(a.key, b.key));
  for (const g of model.strips) {
    const m = g.key.match(/^Master (\d+)$/);
    if (m) g.sources = model.routing.filter(c => new RegExp(`^Master ${m[1]}[LR] `).test(c.name));
  }

  // families: "Line In 1", "Line In 2", ... -> one table
  const fam = new Map();
  for (const g of settings) {
    const m = g.key.match(/^(.*\S)\s+(\d+(?:-\d+)?|[A-Z])$/);
    const fk = m ? m[1] : null;
    if (fk) { if (!fam.has(fk)) fam.set(fk, []); fam.get(fk).push({ token: m[2], g }); }
  }
  const used = new Set();
  for (const [fk, members] of fam) {
    if (members.length < 3) continue;
    members.sort((a, b) => a.token.includes('-') - b.token.includes('-') || numSort(a.token, b.token));
    const cols = [];
    for (const { g } of members) for (const c of g.ctls) if (!cols.includes(c._label)) cols.push(c._label);
    model.families.push({ key: fk, members, cols });
    members.forEach(({ g }) => used.add(g));
  }
  for (const g of settings) {
    if (used.has(g)) continue;
    (g.ctls.length === 1 ? model.general : model.cards).push(g);
  }
  return model;
}

const DEST_ORDER = [/^Analog/i, /^S\/?PDIF/i, /^ADAT/i, /^Master/i, /^Mix(er)? ?In/i, /^Matrix/i, /^PCM/i, /^Input/i];
function destRank(c) { const i = DEST_ORDER.findIndex(re => re.test(c.name)); return i < 0 ? 99 : i; }

function parseItem(name) {
  const m = name.match(/^(.*?)\s*(\d+|[A-Z])$/);
  return m && m[1] ? { group: m[1], token: m[2].replace(/^0+(?=\d)/, '') } : { group: name, token: name };
}
function parseDest(c) {
  let m;  // Scarlett 1st gen names
  if ((m = c.name.match(/^Master (\d+)([LR]) \(([^)]*)\) Source/))) {
    const label = `${m[3]} ${m[2]}`;
    return { group: 'Outputs', token: m[1] + m[2], desc: label, label };
  }
  if ((m = c.name.match(/^Input Source (\d+) Capture Route/))) return { group: 'Capture', token: String(+m[1]), desc: null, label: `PC in ${+m[1]}` };
  if ((m = c.name.match(/^Matrix (\d+) Input Playback Route/))) return { group: 'Mixer In', token: String(+m[1]), desc: null, label: `Mixer in ${+m[1]}` };
  const base = c.name.replace(/\s*(Playback|Capture)?\s*(Enum|Route)$/, '').replace(/\bOutput\b/, 'Out').replace(/\bInput\b/, 'In');
  const p = parseItem(base);
  const desc = /^Analog/i.test(p.group) ? S.model.lineDesc.get(+p.token) : null;
  return { ...p, desc, label: desc || `${p.group} ${p.token}` };
}
const SRC_LABEL = { PCM: 'From computer', Analogue: 'Analogue in', Analog: 'Analog in', Mix: 'Mixes' };
const DEST_LABEL = { PCM: 'To computer', Capture: 'To computer', 'Mixer In': 'Mixer inputs', 'Analogue Out': 'Analogue outs', Outputs: 'Outputs' };
const SHORT = { 'Phantom Power': '48V' };
const DEST_SHORT = { 'S/PDIF Out': 'S/PDIF', 'ADAT Out': 'ADAT' };
const itemName = c => (c.items || [])[c.values[0]] ?? '?';

// ---------------------------------------------------------------- widgets
function tip(text, ev) {
  const t = $('#tip');
  if (!text) { t.hidden = true; return; }
  t.textContent = text; t.hidden = false;
  t.style.left = Math.min(ev.clientX + 14, innerWidth - t.offsetWidth - 8) + 'px';
  t.style.top = ev.clientY + 18 + 'px';
}

/* vertical drag on any element -> value changes (relative, never jumps).
   travel = pixels for the whole range; shift = fine. */
function dragValue(el, c, getVals, setVals, travel) {
  el.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !isW(c)) return;
    el.setPointerCapture(e.pointerId);
    const y0 = e.clientY, p0 = pos(c, getVals()[0]);
    let moved = false;
    const move = ev => {
      const dy = y0 - ev.clientY;
      if (Math.abs(dy) > 2) moved = true;
      const px = typeof travel === 'function' ? travel() : travel;
      const v = rawAt(c, clamp(p0 + dy / px / (ev.shiftKey ? 6 : 1), 0, 1));
      if (v !== getVals()[0]) setVals(v);
    };
    const up = () => {
      el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      el.dispatchEvent(new CustomEvent('tap', { detail: { moved } }));
    };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  });
  el.addEventListener('wheel', e => {
    if (!isW(c)) return;
    e.preventDefault();
    const step = e.shiftKey ? 1 : Math.max(1, Math.round((c.max - c.min) / 86));
    setVals(clamp(getVals()[0] + (e.deltaY < 0 ? step : -step), c.min, c.max));
  }, { passive: false });
  el.addEventListener('dblclick', () => {
    if (!isW(c)) return;
    const zero = rawForDb(c, 0);
    const cur = getVals()[0];
    setVals(zero == null ? (cur === c.max ? c.min : c.max) : (cur === zero ? c.min : zero));
  });
}

function Fader(c, opts = {}) {
  const ch = opts.channel; // undefined = all channels ganged
  const fill = h('div', { class: 'fill' }), thumb = h('div', { class: 'thumb' });
  const scale = h('div', { class: 'scale' });
  const track = h('div', { class: 'track' }, scale, h('div', { class: 'groove' }, fill), thumb);
  const read = h('div', { class: 'readout' });
  const el = h('div', { class: 'fader' + (isW(c) ? '' : ' ro'), tabindex: 0 }, track, read);
  let lastP = -1;
  for (const db of [-60, -40, -30, -20, -10, -5, 0, 6, 12]) {
    const r = rawForDb(c, db);
    if (r == null || r <= c.min) continue;
    const p = pos(c, r);
    if (p - lastP < 0.07) continue; // keep labels from colliding
    lastP = p;
    scale.append(h('i', { style: `bottom:${p * 100}%`, class: db === 0 ? 'z' : '' }, db > 0 ? '+' + db : String(db).replace('-', '−')));
  }
  const get = () => ch == null ? c.values : [c.values[ch]];
  const set = v => {
    const vals = ch == null ? c.values.map(() => v) : c.values.map((x, i) => i === ch ? v : x);
    setCtl(c.numid, vals);
  };
  dragValue(track, c, get, set, () => track.clientHeight);
  el.addEventListener('keydown', e => {
    const d = { ArrowUp: 1, ArrowDown: -1, PageUp: 5, PageDown: -5 }[e.key];
    if (d && isW(c)) { e.preventDefault(); set(clamp(get()[0] + d, c.min, c.max)); }
  });
  on(c.numid, () => {
    const v = get()[0], p = pos(c, v) * 100;
    fill.style.height = p + '%'; thumb.style.bottom = p + '%';
    read.textContent = fmtVal(c, v);
    el.classList.toggle('hot', (toDb(c, v) ?? -1) > 0.05);
  });
  return el;
}

/* invert: an ALSA "Playback Switch" is on = sound passes; show it as a Mute
   button that lights when the switch is off, like a console. */
function Toggle(c, label, invert = false) {
  const muteish = invert || /mute/i.test(c.name);
  const b = h('button', { class: 'tog' + (muteish ? ' mute' : ''), disabled: !isW(c) }, label || (muteish ? 'Mute' : 'On'));
  b.onclick = () => setCtl(c.numid, c.values.map(() => !c.values[0]));
  on(c.numid, () => b.classList.toggle('on', !!c.values[0] !== invert));
  return b;
}

function EnumCtl(c) {
  if (!isW(c)) {
    const s = h('span', { class: 'badge' });
    on(c.numid, () => { s.textContent = itemName(c); s.dataset.v = itemName(c).toLowerCase(); });
    return s;
  }
  if (c.items.length <= 4 && c.items.join('').length <= 24) {
    const btns = c.items.map((it, i) => h('button', { onclick: () => setCtl(c.numid, c.values.map(() => i)) }, it));
    on(c.numid, () => btns.forEach((b, i) => b.classList.toggle('on', c.values[0] === i)));
    return h('div', { class: 'seg' }, btns);
  }
  const sel = h('select', { class: 'sel', onchange: () => setCtl(c.numid, c.values.map(() => +sel.value)) },
    c.items.map((it, i) => h('option', { value: i }, it)));
  on(c.numid, () => { sel.value = c.values[0]; });
  return sel;
}

function Control(c, label) {
  const k = ctlKind(c);
  if (k === 'switch' && !isW(c)) {
    const s = h('span', { class: 'badge' });
    on(c.numid, () => { s.textContent = c.values[0] ? 'on' : 'off'; s.dataset.v = s.textContent; });
    return s;
  }
  if (k === 'switch') return Toggle(c, label);
  if (k === 'enum') return EnumCtl(c);
  const s = h('span', { class: 'badge' });
  on(c.numid, () => { s.textContent = c.values.map(v => fmtVal(c, v)).join(' / '); });
  return s;
}

// ---------------------------------------------------------------- views
function viewMixer(m) {
  const root = h('div', { class: 'mixer' });
  if (m.strips.length) {
    root.append(h('h2', null, 'Levels'), h('div', { class: 'strips' }, m.strips.map(Strip)));
  }
  const settings = h('div', { class: 'settings' });
  if (m.general.length) {
    settings.append(h('section', { class: 'card' }, h('h3', null, 'General'),
      h('div', { class: 'rows' }, m.general.map(g => {
        const c = g.ctls[0];
        return h('div', { class: 'row' }, h('span', { class: 'lbl' }, g.title || g.key), Control(c));
      }))));
  }
  for (const f of m.families) settings.append(Family(f));
  for (const g of m.cards) {
    settings.append(h('section', { class: 'card' }, h('h3', null, g.title || g.key),
      h('div', { class: 'rows' }, g.ctls.map(c => h('div', { class: 'row' }, h('span', { class: 'lbl' }, c._label || c._dir || c.name), Control(c))))));
  }
  if (settings.children.length) root.append(h('h2', null, 'Settings'), settings);
  if (!m.strips.length && !settings.children.length && !m.matrix && !m.routing.length) {
    root.append(h('p', { class: 'empty' }, 'This card exposes no mixer controls.'));
  }
  return root;
}

function Strip(g) {
  const vols = g.ctls.filter(c => ctlKind(c) === 'volume');
  const others = g.ctls.filter(c => ctlKind(c) !== 'volume');
  const faders = h('div', { class: 'faders' });
  for (const c of vols) {
    const box = h('div', { class: 'fgroup' });
    const lbl = vols.length > 1 ? h('div', { class: 'flbl' }, c._label || c._dir) : null;
    const render = () => {
      box.replaceChildren(...[lbl].filter(Boolean));
      const linked = S.linked.get(c.numid) ?? true;
      const row = h('div', { class: 'frow' });
      if (c.count > 1 && !linked) c.values.forEach((_, i) => row.append(Fader(c, { channel: i })));
      else row.append(Fader(c));
      box.append(row);
      if (c.count > 1 && isW(c)) {
        box.append(h('button', {
          class: 'link' + (linked ? ' on' : ''), title: 'link channels',
          onclick: () => { S.linked.set(c.numid, !linked); render(); },
        }, linked ? 'linked' : c.values.map((_, i) => i === 0 ? 'L' : i === 1 ? 'R' : i + 1).join(' ')));
      }
    };
    if (!S.linked.has(c.numid)) S.linked.set(c.numid, c.values.every(v => v === c.values[0]));
    render();
    faders.append(box);
  }
  const ctrls = others.map(c => {
    const lbl = c._label || (c.type === 'BOOLEAN' ? '' : c._dir);
    let w;
    if (c.type === 'BOOLEAN' && !c._label && c._dir === 'Playback') w = Toggle(c, 'Mute', true);
    else if (c.type === 'BOOLEAN' && !c._label && c._dir === 'Capture') w = Toggle(c, 'Capture');
    else w = Control(c, c.type === 'BOOLEAN' ? (/mute/i.test(c.name) ? 'Mute' : (lbl || 'On')) : null);
    return c.type === 'BOOLEAN' || !lbl ? w : h('label', { class: 'mini' }, h('span', null, lbl), w);
  });
  if (g.sources && g.sources.length) {
    ctrls.push(h('div', { class: 'srcs' }, g.sources.map(c => h('label', { class: 'mini' },
      h('span', null, 'source ' + (c.name.match(/^Master \d+([LR])/) || [])[1]), EnumCtl(c)))));
  }
  return h('section', { class: 'strip' },
    h('div', { class: 'stitle', title: g.ctls.map(c => c.name).join('\n') }, g.title || g.key),
    g.title ? h('div', { class: 'ssub' }, g.key) : h('div', { class: 'ssub' }, ' '),
    faders, h('div', { class: 'sctl' }, ctrls));
}

function Family(f) {
  if (f.cols.length === 1) {
    return h('section', { class: 'card' }, h('h3', null, `${f.key} · ${f.cols[0] || ''}`),
      h('div', { class: 'chips' }, f.members.map(({ token, g }) => Control(g.ctls[0], token))));
  }
  const head = h('tr', null, h('th'), f.cols.map(col => h('th', null, col)));
  const rows = f.members.map(({ token, g }) => h('tr', null, h('th', null, token),
    f.cols.map(col => { const c = g.ctls.find(x => x._label === col); return h('td', null, c ? Control(c, c.type === 'BOOLEAN' ? (SHORT[col] || col) : null) : null); })));
  return h('section', { class: 'card' }, h('h3', null, f.key), h('table', { class: 'ftable' }, h('thead', null, head), h('tbody', null, rows)));
}

// ---- matrix
function viewMatrix(m) {
  const { cells, mixes, inputs } = m.matrix;
  if (!S.selMix || !mixes.includes(S.selMix)) S.selMix = mixes[0];
  const srcCtl = n => S.byName.get(`Mixer Input ${pad2(n)} Capture Enum`) || S.byName.get(`Matrix ${pad2(n)} Input Playback Route`);
  const srcName = n => { const c = srcCtl(n); return c ? itemName(c) : `Input ${n}`; };

  // column headers: which outputs does each mix feed?
  const colHeads = new Map();
  const updateHeads = () => {
    for (const mix of mixes) {
      const outs = m.routing.filter(c => itemName(c) === `Mix ${mix}` && !/^(Mixer Input|Matrix)/.test(c.name)).map(c => parseDest(c).label);
      const el = colHeads.get(mix);
      el.querySelector('.outs').replaceChildren(...(outs.length ? outs : ['—']).map(o => h('span', null, o)));
      el.title = `Mix ${mix} → ${outs.join(', ') || 'not routed'}`;
    }
  };
  const table = h('table', { class: 'matrix' });
  const thr = h('tr', null, h('th', { class: 'corner' }, h('span', null, 'inputs ↓  mixes →')));
  for (const mix of mixes) {
    const th = h('th', { class: 'mixh', onclick: () => selectMix(mix) }, h('b', null, mix), h('div', { class: 'outs' }));
    colHeads.set(mix, th); thr.append(th);
  }
  table.append(h('thead', null, thr));
  const tb = h('tbody');
  const rowHeads = [];
  for (const n of inputs) {
    const sc = srcCtl(n);
    const head = h('th', { class: 'inh' }, h('span', { class: 'n' }, n), sc ? EnumCtl(sc) : h('span', null, `Input ${n}`));
    rowHeads.push(head);
    const tr = h('tr', null, head);
    for (const mix of mixes) {
      const c = cells.get(`${mix}|${n}`);
      if (!c) { tr.append(h('td', { class: 'nil' })); continue; }
      const dot = h('i'), txt = h('span');
      const td = h('td', { class: 'cell', 'data-mix': mix }, dot, txt);
      dragValue(td, c, () => c.values, v => setCtl(c.numid, c.values.map(() => v)), 260);
      td.addEventListener('tap', e => { if (!e.detail.moved) selectMix(mix); });
      td.addEventListener('pointerenter', ev => { head.classList.add('hl'); colHeads.get(mix).classList.add('hl'); tip(`${srcName(n)} → Mix ${mix}   ${fmtVal(c, c.values[0])}`, ev); });
      td.addEventListener('pointermove', ev => tip(`${srcName(n)} → Mix ${mix}   ${fmtVal(c, c.values[0])}`, ev));
      td.addEventListener('pointerleave', () => { head.classList.remove('hl'); colHeads.get(mix).classList.remove('hl'); tip(null); });
      on(c.numid, () => {
        const v = c.values[0], db = toDb(c, v);
        const p = pos(c, v);
        td.style.setProperty('--p', p.toFixed(3));
        td.classList.toggle('off', p === 0);
        td.classList.toggle('lo', p < 0.55);
        td.classList.toggle('unity', db != null && Math.abs(db) < 0.05);
        td.classList.toggle('hot', db != null && db > 0.05);
        txt.textContent = p === 0 ? '' : fmtDb(db ?? v);
      });
      tr.append(td);
    }
    tb.append(tr);
  }
  table.append(tb);
  for (const c of m.routing) on(c.numid, updateHeads);

  const bank = h('div', { class: 'bank' });
  function selectMix(mix) {
    S.selMix = mix;
    for (const [k, el] of colHeads) el.classList.toggle('sel', k === mix);
    table.querySelectorAll('td.cell').forEach(td => td.classList.toggle('sel', td.dataset.mix === mix));
    const outs = m.routing.filter(c => itemName(c) === `Mix ${mix}` && !/^(Mixer Input|Matrix)/.test(c.name)).map(c => parseDest(c).label);
    bank.replaceChildren(
      h('div', { class: 'bankhead' }, h('h2', null, `Mix ${mix}`), h('span', { class: 'outs' }, outs.length ? '→ ' + outs.join(', ') : 'not routed to an output'),
        h('span', { class: 'hint' }, 'drag · wheel · double-click toggles 0 dB / off · shift = fine')),
      h('div', { class: 'strips bankstrips' }, inputs.map(n => {
        const c = cells.get(`${mix}|${n}`); if (!c) return null;
        const lbl = h('div', { class: 'stitle' });
        const sc = srcCtl(n); if (sc) on(sc.numid, () => { lbl.textContent = itemName(sc); }); else lbl.textContent = `Input ${n}`;
        return h('section', { class: 'strip slim' }, lbl, h('div', { class: 'ssub' }, `in ${n}`), h('div', { class: 'faders' }, Fader(c)));
      })));
  }
  const wrap = h('div', { class: 'matrixview' },
    h('div', { class: 'panel' }, h('div', { class: 'scroll' }, table)), bank);
  queueMicrotask(() => { updateHeads(); selectMix(S.selMix); });
  return wrap;
}

// ---- routing
function viewRouting(m) {
  const root = h('div', { class: 'routing' });
  // one grid per distinct source list (scarlett2: all muxes share one)
  const bySrc = new Map();
  for (const c of m.routing) {
    const k = c.items.join('\u0000');
    if (!bySrc.has(k)) bySrc.set(k, []);
    bySrc.get(k).push(c);
  }
  for (const dests of bySrc.values()) {
    const groups = [...new Set(dests.map(c => { const g = parseDest(c).group; return DEST_LABEL[g] || DEST_SHORT[g] || g; }))];
    root.append(h('h2', null, groups.join(' · ')), h('div', { class: 'panel' }, h('div', { class: 'scroll' }, RoutingGrid(dests))));
  }
  root.prepend(h('p', { class: 'hint' }, 'Each row is a destination; click a column to feed it from that source. Rows always have exactly one source.'));
  return root;
}

function RoutingGrid(dests) {
  const items = dests[0].items.map(parseItem);
  const srcGroups = [];
  items.forEach((it, i) => {
    const last = srcGroups[srcGroups.length - 1];
    if (last && last.group === it.group) last.n++; else srcGroups.push({ group: it.group, n: 1, start: i });
  });
  const startSet = new Set(srcGroups.map(g => g.start));
  // a hue per source family so the eye can follow columns (Off stays grey)
  const HUES = [36, 268, 188, 140, 212, 330, 60, 0];
  let hi = 0;
  for (const g of srcGroups) g.hue = g.group === 'Off' ? null : HUES[hi++ % HUES.length];
  const hueOf = i => srcGroups.find(g => i >= g.start && i < g.start + g.n).hue;
  const hs = i => { const hu = hueOf(i); return hu == null ? '--s:0%' : `--h:${hu}`; };
  const colHeads = [];
  const r1 = h('tr', null, h('th', { class: 'corner', colspan: 2, rowspan: 2 }, h('span', null, 'destination ↓   source →')),
    srcGroups.map(g => h('th', { class: 'sg', colspan: g.n, title: g.group, style: hs(g.start) }, h('span', null, g.group === 'Off' ? '' : SRC_LABEL[g.group] || g.group))));
  const r2 = h('tr', null, items.map((it, i) => { const th = h('th', { class: 'st' + (startSet.has(i) ? ' gs' : ''), style: hs(i) }, it.token === 'Off' ? '∅' : it.token); colHeads.push(th); return th; }));
  const tb = h('tbody');
  const parsed = dests.map(c => ({ c, d: parseDest(c) }));
  let gi = 0;
  while (gi < parsed.length) {
    let gj = gi; while (gj < parsed.length && parsed[gj].d.group === parsed[gi].d.group) gj++;
    for (let k = gi; k < gj; k++) {
      const { c, d } = parsed[k];
      const tr = h('tr', { class: k === gi ? 'gs' : '' });
      if (k === gi) tr.append(h('th', { class: 'dg', rowspan: gj - gi, title: d.group }, h('span', null, DEST_LABEL[d.group] || DEST_SHORT[d.group] || d.group)));
      const rh = h('th', { class: 'dt' }, h('span', { class: 'n' }, d.token), d.desc ? h('span', { class: 'desc' }, d.desc) : null);
      tr.append(rh);
      const tds = items.map((it, i) => {
        const td = h('td', { class: 'rc' + (startSet.has(i) ? ' gs' : ''), style: hs(i) }, h('i'));
        td.onclick = () => setCtl(c.numid, c.values.map(() => i));
        td.onpointerenter = ev => { rh.classList.add('hl'); colHeads[i].classList.add('hl'); tip(`${c.items[i]} → ${d.label}`, ev); };
        td.onpointerleave = () => { rh.classList.remove('hl'); colHeads[i].classList.remove('hl'); tip(null); };
        return td;
      });
      tr.append(...tds);
      let lit = -1;
      on(c.numid, () => {
        if (lit >= 0) tds[lit].classList.remove('on');
        lit = c.values[0]; if (tds[lit]) tds[lit].classList.add('on');
        rh.classList.toggle('off', lit === 0);
      });
      tb.append(tr);
    }
    gi = gj;
  }
  return h('table', { class: 'rgrid' }, h('thead', null, r1, r2), tb);
}

// ---------------------------------------------------------------- shell
async function loadCards(initial = true) {
  const before = S.cards.find(c => c.key === S.card);
  S.cards = await (await fetch('/api/cards')).json();
  const nav = $('#cards');
  nav.replaceChildren(...S.cards.map(c => h('button', {
    class: 'pill', 'data-key': c.key, title: c.longname,
    onclick: () => { history.replaceState(null, '', '#' + c.key); loadCard(c.key); },
  }, c.name, c.simulated ? h('em', null, 'sim') : null)));
  if (!initial) {
    const now = S.cards.find(c => c.key === S.card);
    if (now && before && now.index === before.index) { nav.querySelector(`[data-key="${CSS.escape(S.card)}"]`)?.classList.add('on'); return; }
    if (now) return loadCard(S.card, true); // same card, re-plugged
    history.replaceState(null, '', '#');
  }
  const want = (location.hash.slice(1).split('/')[0]) || localStorage.getItem('mixer.card');
  const pick = S.cards.find(c => c.key === want) || S.cards.find(c => c.simulated) || S.cards[0];
  if (pick) loadCard(pick.key);
}

async function loadCard(key, keepView) {
  const data = await (await fetch(`/api/cards/${key}`)).json();
  S.card = key; localStorage.setItem('mixer.card', key);
  S.ctls = new Map(data.controls.map(c => [c.numid, c]));
  S.byName = new Map(data.controls.map(c => [c.name, c]));
  S.model = buildModel(data.controls);
  document.querySelectorAll('#cards .pill').forEach(b => b.classList.toggle('on', b.dataset.key === key));
  const views = [['mixer', 'Mixer'], S.model.matrix && ['matrix', 'Matrix'], S.model.routing.length && ['routing', 'Routing']].filter(Boolean);
  const hashView = location.hash.split('/')[1];
  let v = keepView ? S.view : (views.find(x => x[0] === hashView) ? hashView : null) || (S.model.matrix ? 'matrix' : 'mixer');
  if (!views.find(x => x[0] === v)) v = 'mixer';
  $('#views').replaceChildren(...views.map(([k, label]) => h('button', { class: 'tab', 'data-v': k, onclick: () => showView(k) }, label)));
  showView(v);
}

function showView(v) {
  S.view = v; S.subs = new Map(); tip(null);
  history.replaceState(null, '', `#${S.card}/${v}`);
  document.querySelectorAll('#views .tab').forEach(b => b.classList.toggle('on', b.dataset.v === v));
  const m = S.model;
  $('#main').replaceChildren(v === 'matrix' ? viewMatrix(m) : v === 'routing' ? viewRouting(m) : viewMixer(m));
}

connect();
loadCards();
