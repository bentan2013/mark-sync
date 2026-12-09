// 同步引擎：本地优先，按页面分文件存放到 WebDAV：<目录>/pages/<文件名>.json
//
// 单页同步（syncPage）：
//   1. 条件 GET 远端文件（If-None-Match: 上次的 ETag）
//   2. 与本地逐条合并（LWW + 墓碑），写回本地
//   3. 合并结果与远端不同则 PUT（If-Match: 远端 ETag，冲突 412 时重新拉取合并）
// 全量同步（fullSync）：PROPFIND 列目录，只拉取 ETag 变化的文件，并上传本地未同步的页面。

import { WebDAVClient, WebDAVError, normalizeEtag } from './webdav.js';
import { mergePages, serializePage, parsePage } from './model.js';
import { pageFileName } from './url.js';
import { isDirty } from './store.js';

const MAX_ATTEMPTS = 4;

export class NotConfiguredError extends Error {
  constructor() {
    super('尚未配置 WebDAV');
    this.name = 'NotConfiguredError';
  }
}

function listVersion(entry) {
  return entry.etag ? 'e:' + normalizeEtag(entry.etag) : `m:${entry.lastModified || ''}:${entry.size ?? ''}`;
}

export class SyncEngine {
  constructor({ store, fetchImpl, now = () => Date.now() }) {
    this.store = store;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.readySig = null;
    this.fullRunning = null;
  }

  async context() {
    const settings = await this.store.getSettings();
    const w = settings.webdav;
    if (!w.url) throw new NotConfiguredError();
    const client = new WebDAVClient(w, this.fetchImpl);
    const dir = `${(w.dir || 'mark-sync').replace(/^\/+|\/+$/g, '')}/pages`;
    const sig = JSON.stringify([w.url, w.username, w.password, dir]);
    if (this.readySig !== sig) {
      await client.ensureDir(dir);
      this.readySig = sig;
    }
    return { client, dir, settings };
  }

  resetCache() {
    this.readySig = null;
  }

  async isConfigured() {
    const s = await this.store.getSettings();
    return !!s.webdav.url;
  }

  /** 同步单个页面（本地不存在时会尝试从远端拉取）。 */
  syncPage(key, ctx, opts = {}) {
    return this.store.withLock('sync:' + key, async () => this._syncPage(key, ctx || (await this.context()), opts));
  }

  async _syncPage(key, { client, dir }, { version } = {}) {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const local = await this.store.getPage(key);
      const meta = (local && local._sync) || {};
      const file = meta.file || pageFileName(key);
      const path = `${dir}/${file}`;
      const dirty = isDirty(local);

      const got = await client.getFile(path, { etag: local ? meta.etag : undefined });
      if (!local && got.status !== 200) return { status: 'missing' };

      let remote; // undefined = 远端自上次同步后未变化
      let remoteEtag = meta.etag || null;
      if (got.status === 304) {
        if (!dirty) {
          if (version && meta.listVersion !== version) {
            await this.store.updatePage(key, (cur) => cur && ((cur._sync = { ...cur._sync, listVersion: version }), cur));
          }
          return { status: 'unchanged' };
        }
      } else if (got.status === 404) {
        remote = null;
        remoteEtag = null;
      } else {
        remote = parsePage(got.text);
        remoteEtag = got.etag || null;
        if (remote.key !== key) throw new Error(`远端文件 ${file} 的 key 不匹配`);
      }

      let toPush = null;
      let pushRev = 0;
      let localChanged = false;
      await this.store.updatePage(key, (cur) => {
        if (!cur && !remote) return undefined;
        let page = cur;
        let remoteChanged = true;
        if (remote !== undefined) {
          const m = mergePages(cur, remote);
          page = m.page;
          remoteChanged = m.remoteChanged;
          localChanged = m.localChanged;
        }
        const s = (cur && cur._sync) || {};
        page._sync = { ...s, file, etag: remoteEtag, listVersion: remoteChanged ? null : version || s.listVersion || null };
        if (remoteChanged) {
          toPush = page;
          pushRev = s.localRev || 0;
        } else {
          page._sync.syncedRev = s.localRev || 0;
          page._sync.localRev = s.localRev || 0;
        }
        return page;
      });

      if (!toPush) return { status: localChanged ? 'pulled' : 'unchanged', localChanged };

      const body = JSON.stringify(serializePage(toPush), null, 2) + '\n';
      // 最后一次尝试不带 If-Match，兼容不支持条件请求的服务器
      const useIfMatch = remoteEtag && attempt < MAX_ATTEMPTS - 1;
      const put = await client.putFile(path, body, { ifMatch: useIfMatch ? remoteEtag : undefined });
      if (put.status === 412) continue;

      let stillDirty = false;
      await this.store.updatePage(key, (cur) => {
        if (!cur) return undefined;
        const s = cur._sync || {};
        cur._sync = { ...s, file, etag: put.etag || null, listVersion: null, syncedRev: pushRev };
        stillDirty = isDirty(cur);
        return cur;
      });
      return { status: 'pushed', localChanged, dirty: stillDirty };
    }
    throw new WebDAVError('多次写入冲突，稍后重试', 412);
  }

  /** 全量同步。并发调用会复用同一次执行。 */
  fullSync() {
    if (!this.fullRunning) {
      this.fullRunning = this._fullSync().finally(() => {
        this.fullRunning = null;
      });
    }
    return this.fullRunning;
  }

  async _fullSync() {
    const ctx = await this.context();
    const { client, dir } = ctx;
    const listing = (await client.propfind(dir, 1)) || [];
    const remoteFiles = listing.filter((e) => !e.isDir && e.name.endsWith('.json'));
    const locals = await this.store.listPages();
    const byFile = new Map(locals.map((p) => [(p._sync && p._sync.file) || pageFileName(p.key), p]));
    const stats = { pulled: 0, pushed: 0, unchanged: 0, skipped: 0, errors: [] };
    const seen = new Set();

    const record = (r) => {
      if (r.status === 'pushed') stats.pushed++;
      else if (r.status === 'pulled') stats.pulled++;
      else stats.unchanged++;
    };
    const guard = async (label, fn) => {
      try {
        await fn();
      } catch (e) {
        if (e instanceof WebDAVError && [0, 401, 403, 429, 503, 507].includes(e.status)) throw e;
        stats.errors.push(`${label}: ${e.message || e}`);
      }
    };

    for (const entry of remoteFiles) {
      seen.add(entry.name);
      const version = listVersion(entry);
      const local = byFile.get(entry.name);
      if (local) {
        const m = local._sync || {};
        const known =
          m.listVersion === version || (entry.etag && m.etag && normalizeEtag(entry.etag) === normalizeEtag(m.etag));
        if (known && !isDirty(local)) {
          stats.skipped++;
          continue;
        }
        await guard(entry.name, async () => record(await this.syncPage(local.key, ctx, { version })));
      } else {
        await guard(entry.name, async () => {
          const got = await client.getFile(`${dir}/${entry.name}`);
          if (got.status !== 200) return;
          const remote = parsePage(got.text);
          const existing = await this.store.getPage(remote.key);
          if (existing) {
            record(await this.syncPage(remote.key, ctx, { version }));
            return;
          }
          await this.store.updatePage(remote.key, (cur) => {
            const m = mergePages(cur, remote);
            const s = (cur && cur._sync) || {};
            m.page._sync = { ...s, file: entry.name, etag: got.etag || null, listVersion: version };
            return m.page;
          });
          stats.pulled++;
        });
      }
    }

    for (const p of locals) {
      const file = (p._sync && p._sync.file) || pageFileName(p.key);
      if (seen.has(file)) continue;
      if (!Object.keys(p.highlights || {}).length) continue;
      await guard(file, async () => record(await this.syncPage(p.key, ctx)));
    }
    return stats;
  }

  /** 测试连接：读根目录、建目录、写入并删除一个测试文件 */
  async testConnection(webdav) {
    const client = new WebDAVClient(webdav, this.fetchImpl);
    const root = await client.propfind('', 0);
    if (!root) throw new WebDAVError('WebDAV 地址不存在（404），请检查服务器地址', 404);
    const dir = `${(webdav.dir || 'mark-sync').replace(/^\/+|\/+$/g, '')}/pages`;
    await client.ensureDir(dir);
    const probe = `${dir}/.mark-sync-probe-${Math.random().toString(36).slice(2)}.txt`;
    await client.putFile(probe, 'ok');
    const back = await client.getFile(probe);
    await client.deleteFile(probe);
    if (back.status !== 200 || back.text !== 'ok') throw new WebDAVError('写入后读回的内容不一致');
    const files = (await client.propfind(dir, 1)) || [];
    return { pages: files.filter((e) => !e.isDir && e.name.endsWith('.json')).length };
  }
}
