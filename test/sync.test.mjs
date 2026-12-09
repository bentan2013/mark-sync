import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Store, isDirty } from '../extension/lib/store.js';
import { SyncEngine } from '../extension/lib/sync.js';
import { liveHighlights } from '../extension/lib/model.js';
import { pageFileName } from '../extension/lib/url.js';
import { MemoryArea, memoryDav } from './helpers/memory.mjs';
import { apacheAvailable, startApacheDav } from './helpers/apache-dav.mjs';

const KEY = 'https://example.com/article';
const META = { url: KEY + '?utm_source=x', title: '示例文章' };

function hl(id, text = 'text ' + id) {
  return { id, color: 'yellow', note: '', text, anchor: { exact: text, prefix: '', suffix: '', start: 0, end: text.length } };
}

async function device(webdav, fetchImpl) {
  const store = new Store(new MemoryArea());
  await store.set('settings', { webdav, autoSync: true, intervalMin: 10 });
  const engine = new SyncEngine({ store, fetchImpl });
  return { store, engine, live: async (key = KEY) => liveHighlights(await store.getPage(key)) };
}

const backends = [
  {
    name: 'memory',
    async setup() {
      const dav = memoryDav();
      return { webdav: dav.webdav, fetchImpl: dav.fetchImpl, dav, stop() {} };
    },
  },
  {
    name: 'apache mod_dav',
    skip: !apacheAvailable() && 'apache not available',
    async setup() {
      const srv = await startApacheDav();
      return { webdav: srv.webdav(), fetchImpl: undefined, srv, stop: () => srv.stop() };
    },
  },
];

for (const backend of backends) {
  describe(`sync via ${backend.name}`, { skip: backend.skip }, () => {
    let env;
    before(async () => {
      env = await backend.setup();
    });
    after(async () => env && env.stop());

    let dirN = 0;
    async function pair() {
      const webdav = { ...env.webdav, dir: `t${++dirN}/mark-sync` };
      return [await device(webdav, env.fetchImpl), await device(webdav, env.fetchImpl), webdav];
    }

    test('A creates → pushed as a readable per-page file → B pulls via fullSync', async () => {
      const [A, B, webdav] = await pair();
      await A.store.createHighlight(KEY, META, hl('h1', '第一段'));
      assert.ok(isDirty(await A.store.getPage(KEY)));
      const r = await A.engine.syncPage(KEY);
      assert.equal(r.status, 'pushed');
      assert.ok(!isDirty(await A.store.getPage(KEY)));

      if (env.srv) {
        const dir = join(env.srv.root, webdav.dir, 'pages');
        const files = readdirSync(dir);
        assert.deepEqual(files, [pageFileName(KEY)]);
        const json = JSON.parse(readFileSync(join(dir, files[0]), 'utf8'));
        assert.equal(json.schema, 'mark-sync/page@1');
        assert.equal(json.title, '示例文章');
        assert.equal(json.highlights[0].text, '第一段');
        assert.ok(!('_sync' in json));
      }

      const stats = await B.engine.fullSync();
      assert.equal(stats.pulled, 1);
      assert.deepEqual((await B.live()).map((h) => h.text), ['第一段']);
      assert.ok(!isDirty(await B.store.getPage(KEY)));
    });

    test('opening a page pulls remote data even with nothing local', async () => {
      const [A, B] = await pair();
      await A.store.createHighlight(KEY, META, hl('h1'));
      await A.engine.syncPage(KEY);
      assert.equal((await B.engine.syncPage('https://example.com/other')).status, 'missing');
      assert.equal((await B.engine.syncPage(KEY)).status, 'pulled');
      assert.equal((await B.live()).length, 1);
    });

    test('deletion propagates and is not resurrected by stale devices', async () => {
      const [A, B] = await pair();
      await A.store.createHighlight(KEY, META, hl('h1'));
      await A.store.createHighlight(KEY, META, hl('h2'));
      await A.engine.syncPage(KEY);
      await B.engine.fullSync();
      assert.equal((await B.live()).length, 2);

      await A.store.deleteHighlights(KEY, ['h1']);
      await A.engine.syncPage(KEY);

      // B 仍持有 h1 的旧数据，并对 h2 做了修改后同步
      await B.store.updateHighlight(KEY, 'h2', { note: 'B 的批注' });
      await B.engine.syncPage(KEY);
      assert.deepEqual((await B.live()).map((h) => h.id), ['h2']);

      await A.engine.fullSync();
      const a = await A.live();
      assert.deepEqual(a.map((h) => h.id), ['h2']);
      assert.equal(a[0].note, 'B 的批注');
      assert.equal((await A.store.getPage(KEY)).highlights.h1.deleted, true);
    });

    test('concurrent edits on two devices converge (LWW per highlight)', async () => {
      const [A, B] = await pair();
      await A.store.createHighlight(KEY, META, hl('h1'));
      await A.engine.syncPage(KEY);
      await B.engine.fullSync();

      await A.store.updateHighlight(KEY, 'h1', { color: 'green' });
      await new Promise((r) => setTimeout(r, 5));
      await B.store.updateHighlight(KEY, 'h1', { note: 'later' });
      await B.store.createHighlight(KEY, META, hl('h2'));

      await A.engine.syncPage(KEY);
      await B.engine.syncPage(KEY);
      await A.engine.syncPage(KEY);

      const a = await A.live();
      const b = await B.live();
      assert.deepEqual(a, b);
      assert.equal(a.find((h) => h.id === 'h1').note, 'later'); // B 的修改更晚
      assert.equal(a.length, 2);
    });

    test('write race between GET and PUT is detected (If-Match) and merged', async () => {
      const [A, B, webdav] = await pair();
      await A.store.createHighlight(KEY, META, hl('h1'));
      await A.engine.syncPage(KEY);
      await B.engine.fullSync();

      // B 在 PUT 之前，A 抢先写入
      let raced = false;
      const realFetch = env.fetchImpl || globalThis.fetch;
      const racyFetch = async (url, init) => {
        if (init && init.method === 'PUT' && !raced && String(url).endsWith('.json')) {
          raced = true;
          await A.store.createHighlight(KEY, META, hl('fromA'));
          await A.engine.syncPage(KEY);
        }
        return realFetch(url, init);
      };
      const B2 = { store: B.store, engine: new SyncEngine({ store: B.store, fetchImpl: racyFetch }) };
      await B2.store.createHighlight(KEY, META, hl('fromB'));
      const r = await B2.engine.syncPage(KEY);
      assert.ok(raced);
      assert.equal(r.status, 'pushed');
      await A.engine.syncPage(KEY);
      const ids = (await A.live()).map((h) => h.id).sort();
      assert.deepEqual(ids, ['fromA', 'fromB', 'h1']);
      assert.deepEqual((await B.live()).map((h) => h.id).sort(), ids);
    });

    test('unchanged pages are skipped by fullSync', async () => {
      const [A] = await pair();
      await A.store.createHighlight(KEY, META, hl('h1'));
      await A.engine.fullSync();
      const s2 = await A.engine.fullSync();
      assert.equal(s2.pulled + s2.pushed, 0);
      assert.equal(s2.skipped + s2.unchanged, 1);
      if (env.dav) {
        const before = env.dav.log.length;
        await A.engine.fullSync();
        const reqs = env.dav.log.slice(before);
        assert.ok(reqs.every((l) => l.startsWith('PROPFIND')), reqs.join(', '));
      }
    });

    test('an edit made on a device with a slow clock still wins over what it edited', async () => {
      const [A, B] = await pair();
      await A.store.createHighlight(KEY, META, hl('h1'));
      await A.engine.syncPage(KEY);
      await B.engine.fullSync();
      const realNow = Date.now;
      Date.now = () => realNow() - 3600_000; // B 的时钟慢一小时
      try {
        await B.store.updateHighlight(KEY, 'h1', { note: 'from slow clock' });
      } finally {
        Date.now = realNow;
      }
      await B.engine.syncPage(KEY);
      await A.engine.syncPage(KEY);
      assert.equal((await A.live())[0].note, 'from slow clock');
    });

    test('testConnection verifies read/write and reports page count', async () => {
      const [A, , webdav] = await pair();
      await A.store.createHighlight(KEY, META, hl('h1'));
      await A.engine.syncPage(KEY);
      const r = await A.engine.testConnection(webdav);
      assert.equal(r.pages, 1);
      await assert.rejects(A.engine.testConnection({ ...webdav, password: 'wrong' }), /认证失败/);
    });
  });
}
