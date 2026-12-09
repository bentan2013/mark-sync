import { normalizeUrl } from '../lib/url.js';
import {
  COLORS, colorOf, liveHighlights, send, esc, timeAgo, faviconUrl, pageToMarkdown,
  syncStatusText, loadSettingsAndStatus, ICON,
} from '../ui/common.js';

const $ = (s) => document.querySelector(s);
const state = { tabId: null, url: null, key: null, page: null, anchored: null, editing: null, confirming: null };

$('#copy-md').innerHTML = ICON.copy;
$('#sync').innerHTML = ICON.sync;
$('#library').innerHTML = ICON.library;
$('#settings').innerHTML = ICON.settings;

async function refreshTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  state.tabId = tab ? tab.id : null;
  state.url = tab ? tab.url || tab.pendingUrl || '' : '';
  state.title = tab ? tab.title : '';
  state.key = normalizeUrl(state.url);
  state.editing = null;
  state.confirming = null;
  if (state.key) {
    const res = await send({ type: 'page:get', url: state.url });
    state.page = res.page || null;
  } else {
    state.page = null;
  }
  state.anchored = null;
  render();
  queryAnchored();
}

async function queryAnchored() {
  if (state.tabId == null || !state.key) return;
  try {
    const res = await chrome.tabs.sendMessage(state.tabId, { type: 'hl:status' });
    if (res && res.key === state.key) {
      state.anchored = new Set(res.anchored);
      render();
    }
  } catch {
    state.anchored = null; // 内容脚本未注入（如刚安装插件、页面未刷新）
  }
}

function renderHeader() {
  const title = (state.page && state.page.title) || state.title || '';
  $('.title').textContent = title || (state.key ? '（无标题）' : '此页面不支持标记');
  $('.url').textContent = state.key ? state.url : '';
  const fav = $('.favicon');
  if (state.url && state.key) {
    fav.src = faviconUrl(state.url);
    fav.hidden = false;
  } else fav.hidden = true;
  const n = liveHighlights(state.page).length;
  $('.count').textContent = state.key ? `${n} 条标记` : '';
  $('#copy-md').disabled = !n;
}

function renderItem(h) {
  const c = colorOf(h.color);
  const editing = state.editing === h.id;
  const confirming = state.confirming === h.id;
  const lost = state.anchored && !state.anchored.has(h.id);
  return `
    <div class="hl" data-id="${esc(h.id)}" style="--c:${c.solid}">
      <div class="text" title="点击定位到页面位置">${esc(h.text || (h.anchor && h.anchor.exact) || '')}</div>
      ${!editing && h.note ? `<div class="note">${esc(h.note)}</div>` : ''}
      ${editing ? `<div class="editor"><textarea class="input" rows="4" placeholder="写下批注…">${esc(h.note || '')}</textarea>
        <div class="row"><button class="btn" data-act="cancel">取消</button><button class="btn primary" data-act="save">保存</button></div></div>` : ''}
      <div class="meta">
        <span class="colors">${COLORS.map((x) => `<button data-act="color" data-color="${x.id}" class="${x.id === h.color ? 'active' : ''}" style="background:${x.solid}" title="${x.name}"></button>`).join('')}</span>
        <span>${timeAgo(h.updatedAt)}</span>
        ${lost ? '<span class="warn" title="页面内容可能已变化，或内容尚未加载">· 未定位</span>' : ''}
        <span class="grow"></span>
        <button class="icon-btn" data-act="locate" title="定位">${ICON.locate}</button>
        <button class="icon-btn" data-act="edit" title="编辑批注">${ICON.edit}</button>
        ${confirming ? '<button class="confirm" data-act="confirm-del">确认删除</button>' : `<button class="icon-btn danger" data-act="del" title="删除">${ICON.trash}</button>`}
      </div>
    </div>`;
}

function render() {
  renderHeader();
  const list = $('#list');
  if (!state.key) {
    list.innerHTML = '<div class="empty">在普通网页上划词即可高亮。<br/>chrome:// 等浏览器内置页面不支持。</div>';
    return;
  }
  const items = liveHighlights(state.page);
  if (!items.length) {
    list.innerHTML = '<div class="empty">本页还没有标记。<br/>在网页上选中文字，点击颜色即可高亮。</div>';
    return;
  }
  list.innerHTML = items.map(renderItem).join('');
  const ta = list.querySelector('textarea');
  if (ta) {
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }
}

async function renderStatus() {
  const { settings, status } = await loadSettingsAndStatus();
  const s = syncStatusText(status, settings);
  const el = $('#status');
  el.textContent = s.text;
  el.className = 'status ' + s.level;
  $('#sync').classList.toggle('spin', s.level === 'busy');
}

$('#list').addEventListener('click', async (e) => {
  const item = e.target.closest('.hl');
  if (!item) return;
  const id = item.dataset.id;
  const btn = e.target.closest('[data-act]');
  const act = btn ? btn.dataset.act : e.target.closest('.text') ? 'locate' : null;
  if (act !== 'confirm-del' && state.confirming) {
    state.confirming = null;
    if (act !== 'del') render();
  }
  switch (act) {
    case 'locate': {
      item.classList.add('expanded');
      try {
        const r = await chrome.tabs.sendMessage(state.tabId, { type: 'hl:scrollTo', id });
        if (!r || !r.ok) flash(item, '页面中暂未找到这段文字');
      } catch {
        flash(item, '请刷新页面后再试');
      }
      break;
    }
    case 'color':
      await send({ type: 'hl:update', key: state.key, id, patch: { color: btn.dataset.color } });
      break;
    case 'edit':
      state.editing = id;
      render();
      break;
    case 'cancel':
      state.editing = null;
      render();
      break;
    case 'save': {
      const note = item.querySelector('textarea').value.trim();
      state.editing = null;
      await send({ type: 'hl:update', key: state.key, id, patch: { note } });
      render();
      break;
    }
    case 'del':
      state.confirming = id;
      render();
      break;
    case 'confirm-del':
      state.confirming = null;
      await send({ type: 'hl:delete', key: state.key, ids: [id] });
      break;
  }
});

$('#list').addEventListener('keydown', (e) => {
  if (e.target.tagName !== 'TEXTAREA') return;
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) e.target.closest('.hl').querySelector('[data-act=save]').click();
  if (e.key === 'Escape') e.target.closest('.hl').querySelector('[data-act=cancel]').click();
});

function flash(item, text) {
  let tip = item.querySelector('.tipline');
  if (!tip) {
    tip = document.createElement('div');
    tip.className = 'tipline status error';
    item.appendChild(tip);
  }
  tip.textContent = text;
  setTimeout(() => tip.remove(), 2500);
}

$('#sync').addEventListener('click', async () => {
  const r = await send({ type: 'sync:now' });
  if (r.notConfigured) chrome.runtime.openOptionsPage();
});
$('#library').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('library/index.html') }));
$('#settings').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('#copy-md').addEventListener('click', async () => {
  if (!state.page) return;
  await navigator.clipboard.writeText(pageToMarkdown(state.page));
  const el = $('#status');
  el.textContent = '已复制为 Markdown';
  el.className = 'status ok';
  setTimeout(renderStatus, 1500);
});

chrome.tabs.onActivated.addListener(refreshTab);
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (tabId !== state.tabId) return;
  if (info.url || info.status === 'complete') refreshTab();
  else if (info.title && !state.page) {
    state.title = info.title;
    renderHeader();
  }
});
chrome.windows.onFocusChanged.addListener((wid) => {
  if (wid !== chrome.windows.WINDOW_ID_NONE) refreshTab();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (state.key && changes['p:' + state.key]) {
    state.page = changes['p:' + state.key].newValue || null;
    if (!state.editing) {
      render();
      setTimeout(queryAnchored, 300);
    }
  }
  if (changes.syncStatus || changes.settings) renderStatus();
});

setInterval(renderStatus, 30_000);
refreshTab();
renderStatus();
