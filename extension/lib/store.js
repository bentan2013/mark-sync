// 本地存储（chrome.storage.local 或测试用的内存实现）。所有写操作先落本地，再由同步引擎上传。

import { DEFAULT_SETTINGS, COLOR_IDS, DEFAULT_COLOR } from './constants.js';
import { bumpTime, emptyPage, makeTombstone, mergePages, cleanHighlight } from './model.js';

export const PAGE_PREFIX = 'p:';

export function isDirty(page) {
  const s = (page && page._sync) || {};
  return (s.localRev || 0) !== (s.syncedRev || 0);
}

export class Store {
  /** @param area  具有 get/set/remove 的存储区，接口同 chrome.storage.local */
  constructor(area) {
    this.area = area;
    this.locks = new Map();
  }

  /** 同名操作串行执行（读-改-写不丢更新） */
  withLock(name, fn) {
    const prev = this.locks.get(name) || Promise.resolve();
    const run = prev.then(fn);
    const tail = run.catch(() => {});
    this.locks.set(name, tail);
    tail.then(() => {
      if (this.locks.get(name) === tail) this.locks.delete(name);
    });
    return run;
  }

  async get(name, fallback) {
    const o = await this.area.get(name);
    return o[name] === undefined ? fallback : o[name];
  }

  async set(name, value) {
    await this.area.set({ [name]: value });
  }

  async getSettings() {
    const s = (await this.get('settings')) || {};
    return { ...DEFAULT_SETTINGS, ...s, webdav: { ...DEFAULT_SETTINGS.webdav, ...(s.webdav || {}) } };
  }

  async getPage(key) {
    return (await this.get(PAGE_PREFIX + key)) || null;
  }

  async putPage(page) {
    await this.set(PAGE_PREFIX + page.key, page);
  }

  async listPages() {
    const all = await this.area.get(null);
    return Object.keys(all)
      .filter((k) => k.startsWith(PAGE_PREFIX))
      .map((k) => all[k]);
  }

  /** fn(当前页面或 null) 返回新页面（写入）或 undefined（不写）。 */
  updatePage(key, fn) {
    return this.withLock(PAGE_PREFIX + key, async () => {
      const cur = await this.getPage(key);
      const next = await fn(cur ? structuredClone(cur) : null);
      if (next) await this.putPage(next);
      return next || cur;
    });
  }

  /** 本地修改：mutate(page, now) 返回 false 表示无变化。会递增 localRev 以触发上传。 */
  mutatePage(key, { url, title } = {}, mutate) {
    return this.updatePage(key, (cur) => {
      const page = cur || emptyPage(key, url, title);
      const now = bumpTime(page.updatedAt);
      if (mutate(page, now) === false) return undefined;
      if (url) page.url = url;
      if (title) page.title = title;
      page.updatedAt = now;
      const s = page._sync || {};
      page._sync = { ...s, localRev: (s.localRev || 0) + 1 };
      return page;
    });
  }

  createHighlight(key, meta, h) {
    return this.mutatePage(key, meta, (page, now) => {
      const clean = cleanHighlight({ ...h, createdAt: h.createdAt || now, updatedAt: now });
      if (!clean || clean.deleted) return false;
      page.highlights[clean.id] = clean;
    });
  }

  updateHighlight(key, id, patch, meta) {
    return this.mutatePage(key, meta, (page) => {
      const cur = page.highlights[id];
      if (!cur || cur.deleted) return false;
      const next = { ...cur };
      if (patch.color !== undefined) next.color = COLOR_IDS.includes(patch.color) ? patch.color : DEFAULT_COLOR;
      if (patch.note !== undefined) next.note = String(patch.note);
      if (patch.anchor !== undefined) next.anchor = patch.anchor;
      if (next.color === cur.color && next.note === cur.note && next.anchor === cur.anchor) return false;
      next.updatedAt = bumpTime(cur.updatedAt);
      page.highlights[id] = next;
    });
  }

  deleteHighlights(key, ids) {
    return this.mutatePage(key, {}, (page) => {
      let changed = false;
      for (const id of ids) {
        const cur = page.highlights[id];
        if (!cur || cur.deleted) continue;
        page.highlights[id] = makeTombstone(cur, bumpTime(cur.updatedAt));
        changed = true;
      }
      if (!changed) return false;
    });
  }

  /** 导入（例如从 JSON 备份）：与本地合并，有变化则标记待上传。 */
  importPage(remote) {
    return this.updatePage(remote.key, (cur) => {
      const { page, localChanged } = mergePages(cur, remote);
      if (cur && !localChanged) return undefined;
      const s = (cur && cur._sync) || {};
      page._sync = { ...s, localRev: (s.localRev || 0) + 1 };
      return page;
    });
  }
}
