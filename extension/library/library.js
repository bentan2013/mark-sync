import { serializePage } from '../lib/model.js';
import {
  COLORS, colorOf, liveHighlights, send, esc, timeAgo, formatDate, faviconUrl, hostOf, markTerms,
  pageToMarkdown, syncStatusText, loadSettingsAndStatus, download, ICON,
} from '../ui/common.js';

const $ = (s) => document.querySelector(s);
const PAGE_SIZE = 50;
const COLLAPSE_AT = 5;

const state = {
  pages: [],
  q: '',
  color: null,
  notesOnly: false,
  limit: PAGE_SIZE,
  expanded: new Set(),
  confirming: null,
};

async function loadPages() {
  const all = await chrome.storage.local.get(null);
  state.pages = Object.keys(all)
    .filter((k) => k.startsWith('p:'))
    .map((k) => all[k])
    .filter((p) => liveHighlights(p).length)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function terms() {
  return state.q.toLowerCase().split(/\s+/).filter(Boolean);
}

/** 返回 { page, hls }；不匹配返回 null */
function filterPage(page, ts) {
  let hls = liveHighlights(page);
  if (state.color) hls = hls.filter((h) => h.color === state.color);
  if (state.notesOnly) hls = hls.filter((h) => h.note);
  if (!hls.length) return null;
  if (!ts.length) return { page, hls };
  const head = `${page.title || ''} ${page.url || ''}`.toLowerCase();
  const hit = (h) => `${h.text || ''} ${h.note || ''}`.toLowerCase();
  // 每个关键词需在标题/网址或某条标记中出现
  const ok = ts.every((t) => head.includes(t) || hls.some((h) => hit(h).includes(t)));
  if (!ok) return null;
  // 有标记命中时只列出命中的标记；仅标题/网址命中时列出全部
  const matched = hls.filter((h) => ts.some((t) => hit(h).includes(t)));
  return { page, hls: matched.length ? matched : hls };
}

function renderFilters() {
  $('#filters').innerHTML =
    COLORS.map((c) => `<button data-color="${c.id}" class="${state.color === c.id ? 'active' : ''}" style="background:${c.solid}" title="只看${c.name}色"></button>`).join('') +
    `<button class="note ${state.notesOnly ? 'active' : ''}" data-notes="1" title="只看有批注的">有批注</button>`;
}

function renderHl(h, page, ts) {
  const c = colorOf(h.color);
  return `
    <div class="hl" style="--c:${c.solid}" data-id="${esc(h.id)}">
      <div class="text" title="打开网页并定位">${markTerms(h.text || (h.anchor && h.anchor.exact) || '', ts)}</div>
      ${h.note ? `<div class="note">${markTerms(h.note, ts)}</div>` : ''}
      <div class="meta"><span>${formatDate(h.createdAt, true)}</span></div>
    </div>`;
}

function render() {
  const ts = terms();
  const results = state.pages.map((p) => filterPage(p, ts)).filter(Boolean);
  const totalHls = state.pages.reduce((n, p) => n + liveHighlights(p).length, 0);
  $('#summary').textContent =
    ts.length || state.color || state.notesOnly
      ? `找到 ${results.length} 个网页`
      : `共 ${state.pages.length} 个网页 · ${totalHls} 条标记`;
  const shown = results.slice(0, state.limit);
  $('#more').hidden = results.length <= state.limit;
  if (!results.length) {
    $('#list').innerHTML = state.pages.length
      ? '<div class="empty">没有匹配的结果</div>'
      : '<div class="empty">还没有任何标记。<br/>在网页上选中文字，点击颜色即可高亮。</div>';
    return;
  }
  $('#list').innerHTML = shown
    .map(({ page, hls }) => {
      const expanded = state.expanded.has(page.key) || ts.length > 0;
      const visible = expanded ? hls : hls.slice(0, COLLAPSE_AT);
      const confirming = state.confirming === page.key;
      return `
      <article class="page" data-key="${esc(page.key)}">
        <div class="page-head">
          <img src="${esc(faviconUrl(page.url))}" alt="" />
          <div class="info">
            <a class="page-title" data-act="open" href="${esc(page.url)}">${markTerms(page.title || page.url, ts)}</a>
            <div class="page-url">${markTerms(page.url, ts)}</div>
          </div>
          <div class="page-meta">
            <span title="${esc(formatDate(page.updatedAt, true))}">${liveHighlights(page).length} 条 · ${timeAgo(page.updatedAt)}</span>
            <button class="icon-btn" data-act="copy" title="复制为 Markdown">${ICON.copy}</button>
            ${confirming ? '<button class="confirm" data-act="confirm-del">确认删除全部标记</button>' : `<button class="icon-btn danger" data-act="del" title="删除本页全部标记">${ICON.trash}</button>`}
          </div>
        </div>
        <div class="hls">${visible.map((h) => renderHl(h, page, ts)).join('')}</div>
        ${hls.length > visible.length ? `<button class="toggle" data-act="expand">展开其余 ${hls.length - visible.length} 条</button>` : ''}
      </article>`;
    })
    .join('');
}

async function renderStatus() {
  const { settings, status } = await loadSettingsAndStatus();
  const s = syncStatusText(status, settings);
  $('#status').textContent = s.text;
  $('#status').className = 'status ' + s.level;
  $('#sync').classList.toggle('spin', s.level === 'busy');
}

// ---------- 事件 ----------

let qTimer;
$('#q').addEventListener('input', (e) => {
  clearTimeout(qTimer);
  qTimer = setTimeout(() => {
    state.q = e.target.value.trim();
    state.limit = PAGE_SIZE;
    render();
  }, 120);
});

$('#filters').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.notes) state.notesOnly = !state.notesOnly;
  else state.color = state.color === b.dataset.color ? null : b.dataset.color;
  renderFilters();
  render();
});

$('#list').addEventListener('click', async (e) => {
  const article = e.target.closest('.page');
  if (!article) return;
  const page = state.pages.find((p) => p.key === article.dataset.key);
  if (!page) return;
  const actEl = e.target.closest('[data-act]');
  const hlEl = e.target.closest('.hl');
  const act = actEl ? actEl.dataset.act : hlEl && e.target.closest('.text') ? 'open-hl' : null;
  if (!act) return;
  e.preventDefault();
  if (act !== 'confirm-del' && state.confirming) {
    state.confirming = null;
    if (act !== 'del') render();
  }
  if (act === 'open') send({ type: 'library:open', url: page.url, key: page.key });
  else if (act === 'open-hl') send({ type: 'library:open', url: page.url, key: page.key, id: hlEl.dataset.id });
  else if (act === 'expand') {
    state.expanded.add(page.key);
    render();
  } else if (act === 'copy') {
    await navigator.clipboard.writeText(pageToMarkdown(page));
    flashStatus('已复制为 Markdown');
  } else if (act === 'del') {
    state.confirming = page.key;
    render();
  } else if (act === 'confirm-del') {
    state.confirming = null;
    await send({ type: 'page:deleteAll', key: page.key });
  }
});

$('#more').addEventListener('click', () => {
  state.limit += PAGE_SIZE;
  render();
});

$('#sync').innerHTML = ICON.sync + '<span>立即同步</span>';
$('#sync').addEventListener('click', async () => {
  const r = await send({ type: 'sync:now' });
  if (r.notConfigured) chrome.runtime.openOptionsPage();
  else if (r.ok) flashStatus(summarize(r.result));
});

function summarize(stats) {
  if (!stats) return '同步完成';
  const parts = [];
  if (stats.pulled) parts.push(`拉取 ${stats.pulled}`);
  if (stats.pushed) parts.push(`上传 ${stats.pushed}`);
  return parts.length ? `同步完成：${parts.join('，')}` : '同步完成，没有变化';
}

function flashStatus(text) {
  $('#status').textContent = text;
  $('#status').className = 'status ok';
  clearTimeout(flashStatus.t);
  flashStatus.t = setTimeout(renderStatus, 2500);
}

$('#menu-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  $('#menu').hidden = !$('#menu').hidden;
});
document.addEventListener('click', () => ($('#menu').hidden = true));

$('#menu').addEventListener('click', async (e) => {
  const act = e.target.dataset.act;
  const stamp = formatDate(Date.now());
  if (act === 'export-json') {
    const all = await chrome.storage.local.get(null);
    const pages = Object.keys(all).filter((k) => k.startsWith('p:')).map((k) => serializePage(all[k]));
    download(`mark-sync-backup-${stamp}.json`, JSON.stringify({ app: 'mark-sync', exportedAt: Date.now(), pages }, null, 2));
  } else if (act === 'export-md') {
    const md = `# Mark Sync 导出（${stamp}）\n\n` + state.pages.map(pageToMarkdown).join('\n');
    download(`mark-sync-${stamp}.md`, md, 'text/markdown');
  } else if (act === 'import') {
    $('#file').click();
  } else if (act === 'settings') {
    chrome.runtime.openOptionsPage();
  }
});

$('#file').addEventListener('change', async (e) => {
  const pages = [];
  try {
    for (const f of e.target.files) {
      const data = JSON.parse(await f.text());
      if (Array.isArray(data.pages)) pages.push(...data.pages);
      else if (data.key && data.highlights) pages.push(data);
      else throw new Error(`${f.name} 不是 Mark Sync 的数据文件`);
    }
    const r = await send({ type: 'import', pages });
    if (r.error) throw new Error(r.error);
    flashStatus(`已导入 ${r.count} 个网页`);
  } catch (err) {
    $('#status').textContent = '导入失败：' + err.message;
    $('#status').className = 'status error';
  }
  e.target.value = '';
});

let reloadTimer;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (Object.keys(changes).some((k) => k.startsWith('p:'))) {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(async () => {
      await loadPages();
      render();
    }, 200);
  }
  if (changes.syncStatus || changes.settings) renderStatus();
});

renderFilters();
await loadPages();
render();
renderStatus();
const initialQ = new URLSearchParams(location.search).get('q');
if (initialQ) {
  $('#q').value = initialQ;
  state.q = initialQ;
  render();
}
