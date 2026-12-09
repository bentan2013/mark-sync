import { Store, isDirty } from './lib/store.js';
import { SyncEngine, NotConfiguredError } from './lib/sync.js';
import { normalizeUrl } from './lib/url.js';
import { parsePage, liveHighlights } from './lib/model.js';

const store = new Store(chrome.storage.local);
const engine = new SyncEngine({ store });

const PUSH_DELAY = 1500;
const PAGE_PULL_THROTTLE = 20_000;
const STALE_FULL_SYNC = 3 * 60_000;

// ---------- 同步状态 ----------

async function setStatus(patch) {
  const cur = (await store.get('syncStatus')) || {};
  await store.set('syncStatus', { ...cur, ...patch });
}

async function runSync(label, fn) {
  if (!(await engine.isConfigured())) return { ok: false, error: '尚未配置 WebDAV', notConfigured: true };
  await setStatus({ running: true });
  try {
    const result = await fn();
    await setStatus({ running: false, lastOkAt: Date.now(), lastError: null, ...(label === 'full' ? { lastFullAt: Date.now(), lastStats: result } : {}) });
    if (result && result.errors && result.errors.length) {
      await setStatus({ lastError: result.errors.slice(0, 3).join('；'), lastErrorAt: Date.now() });
    }
    return { ok: true, result };
  } catch (e) {
    if (e instanceof NotConfiguredError) {
      await setStatus({ running: false });
      return { ok: false, error: e.message, notConfigured: true };
    }
    console.warn('[mark-sync] sync failed', label, e);
    engine.resetCache();
    await setStatus({ running: false, lastError: e.message || String(e), lastErrorAt: Date.now() });
    return { ok: false, error: e.message || String(e) };
  }
}

async function autoSyncEnabled() {
  const s = await store.getSettings();
  return s.autoSync && !!s.webdav.url;
}

// ---------- 推送调度（防抖） ----------

const pushTimers = new Map();

function schedulePush(key, delay = PUSH_DELAY) {
  clearTimeout(pushTimers.get(key));
  pushTimers.set(
    key,
    setTimeout(async () => {
      pushTimers.delete(key);
      if (!(await autoSyncEnabled())) return;
      const r = await runSync('page', () => engine.syncPage(key));
      if (r.ok && r.result && r.result.dirty) schedulePush(key);
    }, delay)
  );
}

const lastPagePull = new Map();
let fullTimer = null;

async function onPageOpened(key, page) {
  if (!(await autoSyncEnabled())) return;
  if (page) {
    const last = lastPagePull.get(key) || 0;
    if (Date.now() - last < PAGE_PULL_THROTTLE) return;
    lastPagePull.set(key, Date.now());
    runSync('page', () => engine.syncPage(key));
    return;
  }
  // 本地没有：若很久没全量同步，触发一次（可能其他设备标记过这个网页）
  const st = (await store.get('syncStatus')) || {};
  if (Date.now() - (st.lastFullAt || 0) > STALE_FULL_SYNC && !fullTimer) {
    fullTimer = setTimeout(() => {
      fullTimer = null;
      runSync('full', () => engine.fullSync());
    }, 2000);
  }
}

// ---------- 定时同步 ----------

async function setupAlarm() {
  const s = await store.getSettings();
  await chrome.alarms.clear('full-sync');
  if (s.autoSync && s.webdav.url) {
    const period = Math.max(1, Number(s.intervalMin) || 10);
    await chrome.alarms.create('full-sync', { periodInMinutes: period, delayInMinutes: 0.1 });
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'full-sync') runSync('full', () => engine.fullSync());
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  engine.resetCache();
  setupAlarm();
});

// ---------- 安装 / 启动 ----------

chrome.runtime.onInstalled.addListener(async (details) => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  await setupAlarm();
  // 让已经打开的标签页无需刷新即可使用
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*', 'file:///*'] });
  for (const tab of tabs) {
    chrome.scripting
      .executeScript({ target: { tabId: tab.id }, files: ['content/anchor.js', 'content/main.js'] })
      .catch(() => {});
  }
  if (details.reason === 'install') chrome.runtime.openOptionsPage();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  setupAlarm();
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'highlight-selection') return;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab) chrome.tabs.sendMessage(tab.id, { type: 'hl:fromSelection' }).catch(() => {});
});

// ---------- 消息 ----------

const handlers = {
  async 'page:get'({ url, passive }, sender) {
    const key = normalizeUrl(url);
    if (!key) return { key: null, page: null };
    const page = await store.getPage(key);
    let scrollTo = null;
    const tabId = sender.tab && sender.tab.id;
    if (tabId != null) {
      const k = 'scroll:' + tabId;
      const o = await chrome.storage.session.get(k);
      if (o[k] && o[k].key === key) {
        scrollTo = o[k].id;
        await chrome.storage.session.remove(k);
      }
    }
    if (!passive) onPageOpened(key, page);
    return { key, page, scrollTo };
  },

  async 'hl:create'({ url, title, highlight }) {
    const key = normalizeUrl(url);
    if (!key) throw new Error('该页面不支持标记');
    await store.createHighlight(key, { url, title }, highlight);
    schedulePush(key);
    return { key };
  },

  async 'hl:update'({ key, id, patch, url, title }) {
    await store.updateHighlight(key, id, patch, { url, title });
    schedulePush(key);
    return {};
  },

  async 'hl:delete'({ key, ids }) {
    await store.deleteHighlights(key, ids);
    schedulePush(key);
    return {};
  },

  async 'page:deleteAll'({ key }) {
    const page = await store.getPage(key);
    if (page) await store.deleteHighlights(key, liveHighlights(page).map((h) => h.id));
    schedulePush(key);
    return {};
  },

  async 'sync:now'() {
    return runSync('full', () => engine.fullSync());
  },

  async 'webdav:test'({ webdav }) {
    try {
      const r = await engine.testConnection(webdav);
      return { ok: true, pages: r.pages };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  },

  async 'sync:reset'() {
    // 清除本地记录的远端版本信息，下次同步时完整比对一遍
    const pages = await store.listPages();
    for (const p of pages) {
      await store.updatePage(p.key, (cur) => {
        if (!cur) return undefined;
        const s = cur._sync || {};
        cur._sync = { localRev: (s.localRev || 0) + 1, syncedRev: s.syncedRev || 0, file: s.file };
        return cur;
      });
    }
    engine.resetCache();
    return runSync('full', () => engine.fullSync());
  },

  async 'library:open'({ url, key, id }) {
    const tab = await chrome.tabs.create({ url });
    if (id) await chrome.storage.session.set({ ['scroll:' + tab.id]: { key, id } });
    return {};
  },

  async import({ pages }) {
    let n = 0;
    for (const raw of pages) {
      const page = parsePage(raw);
      await store.importPage(page);
      n++;
    }
    const all = await store.listPages();
    for (const p of all) if (isDirty(p)) schedulePush(p.key, 500);
    return { count: n };
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const h = msg && handlers[msg.type];
  if (!h) return false;
  Promise.resolve()
    .then(() => h(msg, sender))
    .then(
      (r) => sendResponse(r),
      (e) => sendResponse({ error: e.message || String(e) })
    );
  return true;
});
