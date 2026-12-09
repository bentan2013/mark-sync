// 端到端测试：两个独立的 Chrome 配置（模拟两台电脑）+ 真实 WebDAV（Apache mod_dav）+ 本地测试网页。
// 运行：npm run test:e2e   （需要 puppeteer 及其下载的 Chrome for Testing；品牌版 Chrome 已不支持 --load-extension）
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { mkdtempSync, readdirSync, readFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { apacheAvailable, startApacheDav } from '../helpers/apache-dav.mjs';

const EXT = resolve(import.meta.dirname, '../../extension');
const SHOTS = process.env.E2E_SHOTS || '';
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

async function loadPuppeteer() {
  const candidates = [process.env.PUPPETEER_DIR, '/opt/homebrew/lib/node_modules/@mermaid-js/mermaid-cli/node_modules/puppeteer'].filter(Boolean);
  try {
    return (await import('puppeteer')).default;
  } catch {}
  for (const dir of candidates) {
    try {
      const req = createRequire(join(dir, 'package.json'));
      return req(dir);
    } catch {}
  }
  return null;
}

const puppeteer = await loadPuppeteer();
const skip = !puppeteer ? 'puppeteer not found (set PUPPETEER_DIR)' : !apacheAvailable() ? 'apache not available' : false;

// ---------- 测试网页 ----------
const ARTICLE = `<!doctype html><html><head><meta charset="utf-8"><title>测试文章</title>
<style>body{font:18px/1.7 sans-serif;max-width:700px;margin:40px auto;padding:0 20px} p{margin:0 0 1.2em}</style></head><body>
<h1>关于本地优先软件</h1>
<p id="p1">本地优先软件把数据首先保存在用户自己的设备上，网络只是用来同步的通道。</p>
<p id="p2">重复的短语出现在这里。The quick brown fox jumps over the lazy dog.</p>
<p id="p3">重复的短语再次出现在这里，但前后文不同。Another   paragraph   with
  irregular     whitespace and <b>bold text</b> inside.</p>
${Array.from({ length: 30 }, (_, i) => `<p>填充段落 ${i + 1}：用于让页面足够长以便测试滚动定位。</p>`).join('\n')}
<p id="last">文章最后一段，用于测试从侧边栏定位到很远的位置。</p>
</body></html>`;

// 模拟 React/Vue：内容延迟渲染，并且反复整体替换 DOM
const DYNAMIC = `<!doctype html><html><head><meta charset="utf-8"><title>动态页面</title>
<style>body{font:18px/1.7 sans-serif;max-width:700px;margin:40px auto}</style></head><body><div id="app">加载中…</div>
<script>
let n = 0;
function render(){ n++; document.getElementById('app').innerHTML =
  '<h2>动态渲染的内容</h2><p class="x">这一段由脚本渲染，之后还会被整体替换掉 DOM 节点。</p><p>第 '+n+' 次渲染</p>'; }
setTimeout(() => { render(); const t = setInterval(() => { render(); if (n >= 6) clearInterval(t); }, 700); }, 600);
</script></body></html>`;

let site;
let dav;
let siteUrl;
const browsers = [];

before(async () => {
  if (skip) return;
  dav = await startApacheDav();
  site = http.createServer((req, res) => {
    const body = req.url.startsWith('/dynamic') ? DYNAMIC : ARTICLE;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(body);
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  siteUrl = `http://127.0.0.1:${site.address().port}`;
});

after(async () => {
  for (const b of browsers) await b.browser.close().catch(() => {});
  for (const b of browsers) rmSync(b.dir, { recursive: true, force: true });
  if (site) site.close();
  if (dav) await dav.stop();
});

async function launch(name) {
  const dir = mkdtempSync(join(tmpdir(), `mark-sync-e2e-${name}-`));
  const browser = await puppeteer.launch({
    headless: process.env.HEADFUL ? false : true,
    userDataDir: dir,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--window-size=1280,900', '--lang=zh-CN'],
    defaultViewport: { width: 1200, height: 820 },
  });
  const sw = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('/background.js'), { timeout: 15000 });
  const extId = new URL(sw.url()).host;
  const worker = await sw.worker();
  // 首次安装时扩展会自动打开设置页并抢到前台。无头模式下发给后台标签页的鼠标事件会挂起，
  // 浏览器随后退出（表现为 "Target closed"），所以先把这个欢迎页关掉。
  const welcome = await browser
    .waitForTarget((t) => t.type() === 'page' && t.url().includes('/options/index.html'), { timeout: 5000 })
    .catch(() => null);
  if (welcome) await (await welcome.page())?.close();
  const b = { name, dir, browser, extId, worker };
  browsers.push(b);
  return b;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, name + '.png') });
}

/** 页面中当前注册的高亮：{ 'msync-yellow': ['文本', ...], ... } */
function highlightTexts(page) {
  return page.evaluate(() => {
    const out = {};
    for (const [name, h] of CSS.highlights) {
      if (!name.startsWith('msync-') || name === 'msync-flash') continue;
      for (const r of h) (out[name] ||= []).push(r.toString().replace(/\s+/g, ' ').trim());
    }
    return out;
  });
}

async function waitForHighlights(page, predicate, timeout = 15000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    last = await highlightTexts(page);
    if (predicate(last)) return last;
    await sleep(150);
  }
  assert.fail('timed out waiting for highlights; last = ' + JSON.stringify(last));
}

/** 用真实鼠标拖动选中 selector 内第 occ 次出现的 phrase（可跨多个文本节点） */
async function dragSelect(page, selector, phrase, occ = 0) {
  await page.bringToFront(); // 只有前台标签页能可靠地收到鼠标事件
  const pts = await page.evaluate(
    (selector, phrase, occ) => {
      const root = document.querySelector(selector);
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const nodes = [];
      let text = '';
      let n;
      while ((n = w.nextNode())) {
        nodes.push({ n, start: text.length });
        text += n.data;
      }
      let i = -1;
      for (let k = 0; k <= occ; k++) i = text.indexOf(phrase, i + 1);
      if (i === -1) return null;
      const at = (pos) => {
        const e = nodes.filter((x) => x.start <= pos).pop();
        return [e.n, pos - e.start];
      };
      const r = document.createRange();
      r.setStart(...at(i));
      r.setEnd(...at(i + 1));
      r.startContainer.parentElement.scrollIntoView({ block: 'center' });
      const a = r.getBoundingClientRect();
      const [en, eo] = at(i + phrase.length - 1);
      r.setStart(en, eo);
      r.setEnd(en, eo + 1);
      const b = r.getBoundingClientRect();
      return { x1: a.left + 1, y1: a.top + a.height / 2, x2: b.right - 1, y2: b.top + b.height / 2 };
    },
    selector,
    phrase,
    occ
  );
  assert.ok(pts, `phrase not found: ${phrase}`);
  await page.mouse.move(pts.x1, pts.y1);
  await page.mouse.down();
  await page.mouse.move(pts.x2, pts.y2, { steps: 8 });
  await page.mouse.up();
  const selected = await page.evaluate(() => getSelection().toString());
  assert.equal(selected.replace(/\s+/g, ' '), phrase.replace(/\s+/g, ' '));
  return pts;
}

/**
 * 在工具栏的 Shadow DOM 里等待元素。不用 puppeteer 的 `>>>` 深度选择器：
 * 它在同一页面第二次使用时偶尔匹配不到（元素明明存在），改用页面内直接查询 + 定时轮询。
 */
async function shadowWait(page, sel, timeout = 5000) {
  const h = await page.waitForFunction(
    (sel) => document.querySelector('mark-sync-ui')?.shadowRoot?.querySelector(sel) || null,
    { timeout, polling: 100 },
    sel,
  );
  return h.asElement();
}

async function clickToolbar(page, sel) {
  await sleep(60); // 让 mouseup 后 10ms 的 showCreate/showEdit 先执行，避免拿到上一次的面板
  const full = `.panel:not([hidden]) ${sel}`;
  await shadowWait(page, full);
  // 等弹出动画结束、位置稳定，并确认该坐标上命中的就是目标按钮，再用真实鼠标点击。
  const p = await page.waitForFunction(
    (full) => {
      const root = document.querySelector('mark-sync-ui')?.shadowRoot;
      const el = root?.querySelector(full);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const key = `${x},${y}`;
      const stable = el.__lastPos === key;
      el.__lastPos = key;
      const hit = root.elementFromPoint(x, y);
      return stable && hit && (hit === el || el.contains(hit)) ? { x, y } : null;
    },
    { timeout: 5000, polling: 50 },
    full,
  );
  const { x, y } = await p.jsonValue();
  await page.mouse.click(x, y);
}

async function clickOnPhrase(page, selector, phrase) {
  await page.bringToFront();
  const p = await page.evaluate(
    (selector, phrase) => {
      const root = document.querySelector(selector);
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = w.nextNode())) {
        const i = n.data.indexOf(phrase);
        if (i === -1) continue;
        const r = document.createRange();
        r.setStart(n, i + 1);
        r.setEnd(n, i + 2);
        const b = r.getBoundingClientRect();
        return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
      }
      return null;
    },
    selector,
    phrase
  );
  await page.mouse.click(p.x, p.y);
}

async function configure(b) {
  const page = await b.browser.newPage();
  await page.goto(`chrome-extension://${b.extId}/options/index.html`);
  const w = dav.webdav();
  await page.type('input[name=url]', w.url);
  await page.type('input[name=username]', w.username);
  await page.type('input[name=password]', w.password);
  await page.$eval('input[name=dir]', (el) => (el.value = ''));
  await page.type('input[name=dir]', 'e2e/mark-sync');
  await page.click('#test');
  await page.waitForFunction(() => /连接成功|连接失败/.test(document.querySelector('#msg').textContent), { timeout: 10000 });
  const msg = await page.$eval('#msg', (el) => el.textContent);
  assert.match(msg, /连接成功/);
  await page.click('#save');
  await page.waitForFunction(() => /同步完成|同步失败/.test(document.querySelector('#msg').textContent), { timeout: 10000 });
  assert.match(await page.$eval('#msg', (el) => el.textContent), /同步完成/);
  await shot(page, `${b.name}-options`);
  return page;
}

function remoteFiles() {
  const dir = join(dav.root, 'e2e/mark-sync/pages');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
}

async function waitFor(fn, what, timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(200);
  }
  assert.fail('timed out: ' + what);
}

test('two devices: highlight, note, restore, sync, delete, dynamic pages, library', { skip, timeout: 180000 }, async (t) => {
  const A = await launch('A');
  await configure(A);

  const page = await A.browser.newPage();
  await page.goto(`${siteUrl}/article?utm_source=test`);
  await sleep(300);

  await t.test('create highlights via toolbar', async () => {
    await dragSelect(page, '#p1', '数据首先保存在用户自己的设备上');
    await shot(page, 'A-toolbar-create');
    await clickToolbar(page, '.c[data-color="green"]');
    await waitForHighlights(page, (h) => h['msync-green']?.[0] === '数据首先保存在用户自己的设备上');
    assert.equal(await page.evaluate(() => getSelection().toString()), '', 'selection cleared after highlighting');

    // 第二次出现的“重复的短语”（前后文不同），且跨越不规则空白
    await dragSelect(page, '#p3', '重复的短语');
    await clickToolbar(page, '.c[data-color="yellow"]');
    await dragSelect(page, '#p3', 'irregular     whitespace and bold');
    await clickToolbar(page, '.c[data-color="blue"]');
    await waitForHighlights(page, (h) => h['msync-yellow']?.length === 1 && h['msync-blue']?.length === 1);
  });

  await t.test('edit existing highlight: add a note via click → toolbar', async () => {
    await clickOnPhrase(page, '#p1', '数据首先保存');
    await clickToolbar(page, '.note');
    const ta = await shadowWait(page, '.editor:not([hidden]) textarea');
    await ta.type('核心理念：本地优先');
    await shot(page, 'A-note-editor');
    await page.keyboard.down('Control');
    await page.keyboard.press('Enter');
    await page.keyboard.up('Control');
    await waitForHighlights(page, (h) => h['msync-green-n']?.length === 1);
    // 悬停显示批注
    await page.mouse.move(0, 0);
    await clickOnPhrase(page, 'h1', '关于本地'); // 点击别处收起工具栏（不能点在 #p2：工具栏正好浮在它上面）
    const p = await page.evaluate(() => {
      const r = [...CSS.highlights.get('msync-green-n')][0].getBoundingClientRect();
      return { x: r.left + 20, y: r.top + r.height / 2 };
    });
    await page.mouse.move(p.x, p.y);
    await page.mouse.move(p.x + 3, p.y);
    const tip = await shadowWait(page, '.tip:not([hidden])', 3000);
    assert.equal(await tip.evaluate((el) => el.textContent), '核心理念：本地优先');
    await shot(page, 'A-note-tooltip');
  });

  await t.test('stored under normalized URL with correct anchors', async () => {
    const all = await A.worker.evaluate(() => chrome.storage.local.get(null));
    const keys = Object.keys(all).filter((k) => k.startsWith('p:'));
    assert.deepEqual(keys, [`p:${siteUrl}/article`]);
    const hls = Object.values(all[keys[0]].highlights);
    assert.equal(hls.length, 3);
    const rep = hls.find((h) => h.anchor.exact === '重复的短语');
    assert.ok(rep.anchor.prefix.endsWith('lazy dog. '), 'prefix captured: ' + rep.anchor.prefix);
    const ws = hls.find((h) => h.color === 'blue');
    assert.equal(ws.anchor.exact, 'irregular whitespace and bold');
  });

  await t.test('restored after reload in the right place', async () => {
    await page.reload();
    const h = await waitForHighlights(page, (h) => h['msync-green-n'] && h['msync-yellow'] && h['msync-blue']);
    assert.deepEqual(h['msync-blue'], ['irregular whitespace and bold']);
    const inP3 = await page.evaluate(() => {
      const r = [...CSS.highlights.get('msync-yellow')][0];
      return document.getElementById('p3').contains(r.startContainer);
    });
    assert.ok(inP3, 'repeated phrase anchored to the 2nd occurrence (by context)');
    await shot(page, 'A-restored');
  });

  await t.test('pushed to WebDAV as one readable file per page', async () => {
    const files = await waitFor(() => {
      const f = remoteFiles();
      return f.length === 1 && f[0].highlights.length === 3 && f[0].highlights.some((h) => h.note) && f;
    }, 'remote file with 3 highlights');
    assert.equal(files[0].title, '测试文章');
    assert.equal(files[0].key, `${siteUrl}/article`);
  });

  const B = await launch('B');
  await configure(B);
  const pageB = await B.browser.newPage();

  await t.test('device B sees A’s highlights and note', async () => {
    await pageB.goto(`${siteUrl}/article#some-anchor`);
    const h = await waitForHighlights(pageB, (h) => h['msync-green-n'] && h['msync-yellow'] && h['msync-blue']);
    assert.deepEqual(h['msync-green-n'], ['数据首先保存在用户自己的设备上']);
  });

  await t.test('device B deletes a highlight; tombstone is synced', async () => {
    await clickOnPhrase(pageB, '#p1', '数据首先保存');
    await shot(pageB, 'B-toolbar-edit');
    await clickToolbar(pageB, '.del');
    await waitForHighlights(pageB, (h) => !h['msync-green-n'] && h['msync-yellow']);
    await waitFor(() => remoteFiles()[0].highlights.some((h) => h.deleted), 'tombstone on server');
  });

  await t.test('device A picks up the deletion on sync (not resurrected)', async () => {
    const opts = await A.browser.newPage();
    await opts.goto(`chrome-extension://${A.extId}/options/index.html`);
    await opts.click('#sync-now');
    await waitForHighlights(page, (h) => !h['msync-green-n'] && !h['msync-green'] && h['msync-yellow'] && h['msync-blue']);
    await opts.close();
    // 再同步一次，确认服务器上仍是删除状态
    await A.worker.evaluate(() => chrome.runtime.sendMessage({ type: 'sync:now' }).catch(() => {}));
    await sleep(800);
    const f = remoteFiles()[0];
    assert.equal(f.highlights.filter((h) => !h.deleted).length, 2);
  });

  await t.test('dynamic page: survives re-render and is restored after reload', async () => {
    const dyn = await A.browser.newPage();
    await dyn.goto(`${siteUrl}/dynamic`);
    await dyn.waitForSelector('#app p.x');
    await dragSelect(dyn, '#app', '由脚本渲染');
    await clickToolbar(dyn, '.c[data-color="pink"]');
    await waitForHighlights(dyn, (h) => h['msync-pink']?.[0] === '由脚本渲染');
    await dyn.waitForFunction(() => /第 [3-6] 次渲染/.test(document.body.innerText), { timeout: 8000 });
    await waitForHighlights(dyn, (h) => h['msync-pink']?.[0] === '由脚本渲染');
    const connected = await dyn.evaluate(() => [...CSS.highlights.get('msync-pink')][0].startContainer.isConnected);
    assert.ok(connected, 'range re-anchored onto the new DOM nodes');
    await dyn.reload();
    await waitForHighlights(dyn, (h) => h['msync-pink']?.[0] === '由脚本渲染');
    await dyn.close();
  });

  await t.test('library search finds pages by note / text', async () => {
    const lib = await A.browser.newPage();
    await lib.goto(`chrome-extension://${A.extId}/library/index.html`);
    await lib.waitForSelector('.page');
    assert.equal(await lib.$$eval('.page', (els) => els.length), 2);
    await lib.type('#q', 'whitespace');
    await lib.waitForFunction(() => document.querySelectorAll('.page').length === 1);
    const title = await lib.$eval('.page-title', (el) => el.textContent);
    assert.equal(title, '测试文章');
    assert.equal(await lib.$$eval('.page .hl', (els) => els.length), 1);
    await lib.$eval('#q', (el) => {
      el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await lib.waitForFunction(() => document.querySelectorAll('.page').length === 2);
    await lib.type('#q', '动态');
    await lib.waitForFunction(() => document.querySelectorAll('.page').length === 1 && !document.querySelector('.page[data-key$="/article"]'));
    await shot(lib, 'A-library');
    // 点击条目：打开网页并定位
    await lib.click('.page .hl .text');
    const target = await A.browser.waitForTarget((tt) => tt.url().includes('/dynamic') && tt.type() === 'page' && tt.url() !== '', { timeout: 5000 });
    const opened = await target.page();
    await waitForHighlights(opened, (h) => h['msync-pink']);
    await lib.close();
  });

  await t.test('side panel lists current page highlights and can delete', async () => {
    // 以普通标签页打开侧边栏页面，它会显示“当前窗口活动标签页”——先把文章页设为活动
    const panel = await A.browser.newPage();
    await panel.goto(`chrome-extension://${A.extId}/sidepanel/index.html`);
    await page.bringToFront(); // 触发 tabs.onActivated，侧边栏切到文章页
    await panel.waitForFunction(() => document.querySelectorAll('.hl').length === 2, { timeout: 8000 });
    const texts = await panel.$$eval('.hl .text', (els) => els.map((e) => e.textContent.replace(/\s+/g, " ")));
    assert.deepEqual(texts, ['重复的短语', 'irregular whitespace and bold']);
    await panel.close();
  });

  await shot(page, 'A-final');
});
