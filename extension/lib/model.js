// 数据模型与合并规则（纯函数，可在 Node 里测试）。
//
// Page（本地存储）:
//   { key, url, title, createdAt, updatedAt, highlights: { [id]: Highlight }, _sync?: {...仅本地} }
// Highlight:
//   { id, color, note, text, anchor: {exact, prefix, suffix, start, end}, createdAt, updatedAt }
// 删除后变为墓碑（tombstone），保证删除能同步到其他设备而不被旧数据“复活”:
//   { id, deleted: true, createdAt, updatedAt }
//
// 合并：逐条高亮按 updatedAt 取较新者（Last-Writer-Wins）；时间相同则删除优先，
// 再按内容字典序决定，保证两端合并结果一致。

import { SCHEMA, COLOR_IDS, DEFAULT_COLOR } from './constants.js';

export function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  return (
    '{' +
    Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + stableStringify(v[k]))
      .join(',') +
    '}'
  );
}

/** 本地修改时使用的新时间戳：严格大于上一个版本，降低设备时钟偏差的影响。 */
export function bumpTime(prev) {
  return Math.max(Date.now(), (prev || 0) + 1);
}

/** a 是否应覆盖 b */
export function wins(a, b) {
  if (!b) return !!a;
  if (!a) return false;
  const ta = a.updatedAt || 0;
  const tb = b.updatedAt || 0;
  if (ta !== tb) return ta > tb;
  if (!!a.deleted !== !!b.deleted) return !!a.deleted;
  return stableStringify(a) >= stableStringify(b);
}

export function emptyPage(key, url, title) {
  const t = Date.now();
  return { key, url: url || key, title: title || '', createdAt: t, updatedAt: t, highlights: {} };
}

export function makeTombstone(h, at) {
  return { id: h.id, deleted: true, createdAt: h.createdAt || at, updatedAt: at };
}

function anchorStart(h) {
  const s = h.anchor && h.anchor.start;
  return typeof s === 'number' ? s : Number.MAX_SAFE_INTEGER;
}

/** 未删除的高亮，按页面中出现的顺序排序 */
export function liveHighlights(page) {
  if (!page || !page.highlights) return [];
  return Object.values(page.highlights)
    .filter((h) => h && !h.deleted)
    .sort((a, b) => anchorStart(a) - anchorStart(b) || (a.createdAt || 0) - (b.createdAt || 0));
}

function pickMeta(local, remote) {
  const tl = local.updatedAt || 0;
  const tr = remote.updatedAt || 0;
  if (tl !== tr) return tr > tl ? remote : local;
  return stableStringify([remote.title, remote.url]) > stableStringify([local.title, local.url]) ? remote : local;
}

/**
 * 合并本地与远端的同一页面。
 * 返回 { page, localChanged, remoteChanged }：
 *   localChanged  —— 合并结果与本地不同（需要写回本地 / 刷新页面）
 *   remoteChanged —— 合并结果与远端不同（需要上传）
 */
export function mergePages(local, remote) {
  if (!local && !remote) return { page: null, localChanged: false, remoteChanged: false };
  if (!remote) return { page: local, localChanged: false, remoteChanged: true };
  if (!local) {
    const { _sync, ...rest } = remote;
    return { page: { ...rest, highlights: { ...remote.highlights } }, localChanged: true, remoteChanged: false };
  }
  const lh = local.highlights || {};
  const rh = remote.highlights || {};
  const highlights = {};
  let localChanged = false;
  let remoteChanged = false;
  for (const id of new Set([...Object.keys(lh), ...Object.keys(rh)])) {
    const l = lh[id];
    const r = rh[id];
    const w = wins(l, r) ? l : r;
    highlights[id] = w;
    if (!l || (w !== l && stableStringify(w) !== stableStringify(l))) localChanged = true;
    if (!r || (w !== r && stableStringify(w) !== stableStringify(r))) remoteChanged = true;
  }
  const meta = pickMeta(local, remote);
  const title = meta.title || local.title || remote.title || '';
  const url = meta.url || local.url || remote.url || local.key;
  if (title !== (local.title || '') || url !== local.url) localChanged = true;
  if (title !== (remote.title || '') || url !== remote.url) remoteChanged = true;
  const page = {
    ...local,
    url,
    title,
    createdAt: Math.min(local.createdAt || Infinity, remote.createdAt || Infinity, Date.now()),
    updatedAt: Math.max(local.updatedAt || 0, remote.updatedAt || 0),
    highlights,
  };
  return { page, localChanged, remoteChanged };
}

function cleanAnchor(a) {
  if (!a || typeof a !== 'object' || typeof a.exact !== 'string') return undefined;
  return {
    exact: a.exact,
    prefix: typeof a.prefix === 'string' ? a.prefix : '',
    suffix: typeof a.suffix === 'string' ? a.suffix : '',
    start: Number.isFinite(a.start) ? a.start : undefined,
    end: Number.isFinite(a.end) ? a.end : undefined,
  };
}

/** 只保留已知字段，防止脏数据扩散 */
export function cleanHighlight(h) {
  if (!h || typeof h.id !== 'string' || !h.id) return null;
  const createdAt = Number(h.createdAt) || Number(h.updatedAt) || 0;
  const updatedAt = Number(h.updatedAt) || createdAt;
  if (h.deleted) return { id: h.id, deleted: true, createdAt, updatedAt };
  return {
    id: h.id,
    color: COLOR_IDS.includes(h.color) ? h.color : DEFAULT_COLOR,
    note: typeof h.note === 'string' ? h.note : '',
    text: typeof h.text === 'string' ? h.text : (h.anchor && h.anchor.exact) || '',
    anchor: cleanAnchor(h.anchor),
    createdAt,
    updatedAt,
  };
}

/** 转为 WebDAV 上的文件内容（不含本地同步元数据） */
export function serializePage(page) {
  const highlights = Object.values(page.highlights || {})
    .map(cleanHighlight)
    .filter(Boolean)
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || (a.id < b.id ? -1 : 1));
  return {
    schema: SCHEMA,
    key: page.key,
    url: page.url,
    title: page.title || '',
    createdAt: page.createdAt,
    updatedAt: page.updatedAt,
    highlights,
  };
}

export function parsePage(input) {
  const o = typeof input === 'string' ? JSON.parse(input) : input;
  if (!o || typeof o !== 'object' || typeof o.key !== 'string' || !Array.isArray(o.highlights)) {
    throw new Error('无效的页面数据');
  }
  if (o.schema && !String(o.schema).startsWith('mark-sync/page@')) throw new Error('未知的数据格式: ' + o.schema);
  const highlights = {};
  for (const raw of o.highlights) {
    const h = cleanHighlight(raw);
    if (h && wins(h, highlights[h.id])) highlights[h.id] = h;
  }
  return {
    key: o.key,
    url: typeof o.url === 'string' ? o.url : o.key,
    title: typeof o.title === 'string' ? o.title : '',
    createdAt: Number(o.createdAt) || Date.now(),
    updatedAt: Number(o.updatedAt) || 0,
    highlights,
  };
}
