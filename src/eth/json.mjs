// JSON shapes of a decoded packet. Port of loom-eth-decode/src/json.rs (main-owned).
//
// - decodedJson(d): { summary, layers: [{ name, title, off?, len?, fields: [{ name, value, show?, off?, len?, children? }] }],
//   warnings, meta } (`off`/`len` only for positions inside the frame, for hex highlighting).
// - compactLayers(layers): { eth: { src: … }, doip: [{ … }, { … }] } — short field names; repeated
//   layers or fields become arrays.
//
// Value encoding: hex-base integers -> "0x0E80" (uppercase, width by type); U64 -> decimal string
// (JS safety); other integers -> JSON number; bytes -> lowercase hex; addresses -> text.
// Meta: seq and ts_ns are decimal strings for the same reason (Rust emitted numbers).

import { fieldDef } from './fields.mjs';
import { Base, FieldType, valueToString } from './value.mjs';

const WIDTH = { [FieldType.U8]: 2, [FieldType.U16]: 4, [FieldType.U32]: 8 };

/** JSON value of one field value, with its registry type applied. */
export function valueJson(name, value) {
  if (value.kind === 'uint') {
    const def = fieldDef(name);
    const type = def?.type ?? FieldType.U64;
    if ((def?.base ?? Base.Dec) === Base.Hex) {
      return '0x' + value.value.toString(16).toUpperCase().padStart(WIDTH[type] ?? 16, '0');
    }
    return type === FieldType.U64 ? value.value.toString() : Number(value.value);
  }
  if (value.kind === 'bool') return value.value;
  return valueToString(value);
}

function children(fields, idx) {
  const parent = fields[idx];
  const out = [];
  let childDepth = null;
  for (let j = idx + 1; j < fields.length; j++) {
    const f = fields[j];
    if (f.depth <= parent.depth) break;
    childDepth ??= f.depth;
    if (f.depth <= childDepth) { childDepth = f.depth; out.push(j); }
  }
  return out;
}

function topLevel(fields) {
  const out = [];
  let level = null;
  fields.forEach((f, j) => {
    level ??= f.depth;
    if (f.depth <= level) { level = f.depth; out.push(j); }
  });
  return out;
}

const framePos = p => (p && p.buf === 0 ? { off: p.off, len: p.len } : {});

function node(fields, idx) {
  const f = fields[idx];
  const kids = children(fields, idx);
  return {
    name: f.name, value: valueJson(f.name, f.value),
    ...(f.show !== null ? { show: f.show } : {}),
    ...framePos(f.pos),
    ...(kids.length ? { children: kids.map(k => node(fields, k)) } : {}),
  };
}

export function layerJson(layer) {
  return { name: layer.name, title: layer.title, ...framePos(layer.pos), fields: topLevel(layer.fields).map(i => node(layer.fields, i)) };
}

export function metaJson(meta) {
  return {
    seq: meta.seq.toString(), ts_ns: meta.tsNs.toString(), dir: meta.dir, attributed_origin: meta.origin,
    request_id: meta.requestId, orig_len: meta.origLen,
  };
}

export function decodedJson(d) {
  return { summary: { ...d.summary }, layers: d.layers.map(layerJson), warnings: d.warnings.map(w => ({ ...w })), meta: metaJson(d.meta) };
}

const short = (layer, field) => field.startsWith(layer + '.') ? field.slice(layer.length + 1) : field;

function groupBy(items, key) {
  const groups = new Map();
  for (const item of items) {
    const k = key(item);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(item);
  }
  return groups;
}

function compactLayer(layer) {
  const out = {};
  for (const [k, fs] of groupBy(layer.fields, f => short(layer.name, f.name))) {
    const values = fs.map(f => valueJson(f.name, f.value));
    out[k] = values.length === 1 ? values[0] : values;
  }
  return out;
}

/** Compact `layers` map (plan §4 `--json`). */
export function compactLayers(layers) {
  const out = {};
  for (const [name, ls] of groupBy(layers, l => l.name)) {
    out[name] = ls.length === 1 ? compactLayer(ls[0]) : ls.map(compactLayer);
  }
  return out;
}
