import { DEFAULT_SETTINGS } from '../lib/constants.js';
import { liveHighlights } from '../lib/model.js';
import { send, formatDate, timeAgo, syncStatusText, loadSettingsAndStatus } from '../ui/common.js';

const $ = (s) => document.querySelector(s);
const form = $('#form');
const F = form.elements;

function readForm() {
  const f = new FormData(form);
  return {
    webdav: {
      url: String(f.get('url') || '').trim(),
      username: String(f.get('username') || '').trim(),
      password: String(f.get('password') || ''),
      dir: String(f.get('dir') || '').trim().replace(/^\/+|\/+$/g, '') || 'mark-sync',
    },
    autoSync: F.autoSync.checked,
    intervalMin: Number(f.get('intervalMin')) || 10,
  };
}

async function fillForm() {
  const { settings } = await chrome.storage.local.get('settings');
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}), webdav: { ...DEFAULT_SETTINGS.webdav, ...((settings && settings.webdav) || {}) } };
  F.url.value = s.webdav.url;
  F.username.value = s.webdav.username;
  F.password.value = s.webdav.password;
  F.dir.value = s.webdav.dir;
  F.autoSync.checked = !!s.autoSync;
  F.intervalMin.value = String(s.intervalMin);
}

function msg(text, level = '') {
  const el = $('#msg');
  el.textContent = text;
  el.className = 'msg ' + level;
}

$('#pw-toggle').addEventListener('click', () => {
  F.password.type = F.password.type === 'password' ? 'text' : 'password';
});

$('#test').addEventListener('click', async () => {
  const s = readForm();
  if (!s.webdav.url) return msg('请先填写服务器地址', 'error');
  msg('正在测试…', 'busy');
  $('#test').disabled = true;
  const r = await send({ type: 'webdav:test', webdav: s.webdav });
  $('#test').disabled = false;
  if (r.ok) msg(`连接成功，可读写。远程已有 ${r.pages} 个网页的数据。`, 'ok');
  else msg(`连接失败：${r.error}`, 'error');
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const s = readForm();
  await chrome.storage.local.set({ settings: s });
  msg('已保存', 'ok');
  if (s.webdav.url) {
    msg('已保存，正在同步…', 'busy');
    const r = await send({ type: 'sync:now' });
    if (r.ok) msg('已保存，同步完成', 'ok');
    else msg(`已保存，但同步失败：${r.error}`, 'error');
  }
});

$('#sync-now').addEventListener('click', () => send({ type: 'sync:now' }));
$('#sync-reset').addEventListener('click', () => send({ type: 'sync:reset' }));

async function renderStatus() {
  const { settings, status } = await loadSettingsAndStatus();
  const s = syncStatusText(status, settings);
  $('#st-text').textContent = s.text;
  $('#st-text').className = 'status ' + s.level;
  $('#st-full').textContent = status && status.lastFullAt ? `${formatDate(status.lastFullAt, true)}（${timeAgo(status.lastFullAt)}）` : '—';
  const all = await chrome.storage.local.get(null);
  const pages = Object.keys(all).filter((k) => k.startsWith('p:')).map((k) => all[k]);
  const live = pages.filter((p) => liveHighlights(p).length);
  const n = live.reduce((acc, p) => acc + liveHighlights(p).length, 0);
  const pending = pages.filter((p) => (p._sync?.localRev || 0) !== (p._sync?.syncedRev || 0)).length;
  $('#st-local').textContent = `${live.length} 个网页，${n} 条标记${pending ? `，${pending} 个待上传` : ''}`;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local') renderStatus();
});

fillForm();
renderStatus();
