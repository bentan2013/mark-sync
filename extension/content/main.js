// 内容脚本：划词工具栏、高亮渲染（CSS Custom Highlight API，不改动页面 DOM）、动态页面重定位。
(function () {
  if (window.__markSyncLoaded) return;
  window.__markSyncLoaded = true;
  if (!('highlights' in CSS) || typeof Highlight === 'undefined') return;

  const A = globalThis.MarkSyncAnchor;
  // 与 lib/constants.js 保持一致
  const COLORS = [
    { id: 'yellow', name: '黄', solid: '#F5C400', bg: 'rgba(255, 212, 0, 0.42)' },
    { id: 'green', name: '绿', solid: '#34C759', bg: 'rgba(76, 217, 100, 0.34)' },
    { id: 'blue', name: '蓝', solid: '#3B8BEB', bg: 'rgba(64, 156, 255, 0.30)' },
    { id: 'pink', name: '粉', solid: '#F0508A', bg: 'rgba(255, 92, 150, 0.30)' },
  ];
  const COLOR_IDS = COLORS.map((c) => c.id);

  const state = {
    key: null,
    href: location.href,
    entries: new Map(), // id -> { data, range }
    lastColor: 'yellow',
    pendingScroll: null,
  };

  // ---------------- 后台通信 ----------------

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          if (chrome.runtime.lastError) resolve({ error: chrome.runtime.lastError.message });
          else resolve(res || {});
        });
      } catch (e) {
        // 扩展被重新加载后，旧的内容脚本会失效
        resolve({ error: String(e) });
      }
    });
  }

  function uid() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return Date.now().toString(36) + Math.random().toString(36).slice(2);
  }

  // ---------------- 高亮渲染 ----------------

  let styleEl = null;
  function ensureStyle() {
    if (styleEl && styleEl.isConnected) return;
    styleEl = document.createElement('style');
    styleEl.setAttribute('data-mark-sync', '');
    styleEl.textContent =
      COLORS.map(
        (c) =>
          `::highlight(msync-${c.id}){background-color:${c.bg};}` +
          `::highlight(msync-${c.id}-n){background-color:${c.bg};text-decoration:underline dotted ${c.solid};text-decoration-thickness:2px;text-underline-offset:3px;}`
      ).join('\n') + '\n::highlight(msync-flash){background-color:rgba(255,149,0,.65);}';
    (document.head || document.documentElement).appendChild(styleEl);
  }

  const groups = {};
  for (const c of COLORS) {
    groups[c.id] = new Highlight();
    groups[c.id + '-n'] = new Highlight();
  }
  const flashGroup = new Highlight();
  flashGroup.priority = 10;
  let registered = false;

  function render() {
    for (const g of Object.values(groups)) g.clear();
    for (const { data, range } of state.entries.values()) {
      if (!range) continue;
      const color = COLOR_IDS.includes(data.color) ? data.color : 'yellow';
      groups[color + (data.note ? '-n' : '')].add(range);
    }
    if (!registered) {
      for (const [name, g] of Object.entries(groups)) CSS.highlights.set('msync-' + name, g);
      CSS.highlights.set('msync-flash', flashGroup);
      registered = true;
    }
    if (state.entries.size) ensureStyle();
  }

  // ---------------- 定位 / 重定位 ----------------

  function rangeValid(e) {
    const r = e.range;
    if (!r || r.collapsed) return false;
    if (!r.startContainer.isConnected || !r.endContainer.isConnected) return false;
    if (!document.body || !document.body.contains(r.commonAncestorContainer)) return false;
    return A.rangeText(r, ui.host) === e.data.anchor.exact;
  }

  let lastIndexAt = 0;
  let failStreak = 0;

  /** 返回仍未能定位的条数 */
  function anchorAll() {
    if (!document.body) return 0;
    const need = [];
    for (const e of state.entries.values()) {
      if (!e.data.anchor) continue;
      if (!rangeValid(e)) {
        e.range = null;
        need.push(e);
      }
    }
    if (!need.length) {
      failStreak = 0;
      render();
      return 0;
    }
    const idx = A.buildIndex(document.body, ui.host);
    lastIndexAt = Date.now();
    let missing = 0;
    for (const e of need) {
      e.range = A.anchor(idx, e.data.anchor);
      if (!e.range) missing++;
    }
    failStreak = missing ? failStreak + 1 : 0;
    render();
    tryPendingScroll();
    return missing;
  }

  let anchorTimer = null;
  function scheduleAnchor() {
    if (anchorTimer || !state.entries.size) return;
    // 页面持续变化且有找不到的高亮时逐步放慢，避免拖慢页面
    const minGap = Math.min(5000, 400 * Math.pow(1.5, Math.min(failStreak, 8)));
    const wait = Math.max(300, minGap - (Date.now() - lastIndexAt));
    anchorTimer = setTimeout(() => {
      anchorTimer = null;
      const run = () => anchorAll();
      if (window.requestIdleCallback) requestIdleCallback(run, { timeout: 1000 });
      else run();
    }, wait);
  }

  let observer = null;
  function ensureObserver() {
    if (observer || !state.entries.size || !document.body) return;
    observer = new MutationObserver((muts) => {
      for (const m of muts) {
        if (ui.host && (m.target === ui.host || ui.host.contains(m.target))) continue;
        scheduleAnchor();
        return;
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  }

  // ---------------- 页面数据 ----------------

  function liveList(page) {
    if (!page || !page.highlights) return [];
    return Object.values(page.highlights).filter((h) => h && !h.deleted);
  }

  function applyPage(page) {
    const live = liveList(page);
    const ids = new Set();
    for (const h of live) {
      ids.add(h.id);
      const e = state.entries.get(h.id);
      if (!e) state.entries.set(h.id, { data: h, range: null });
      else {
        if (JSON.stringify(e.data.anchor) !== JSON.stringify(h.anchor)) e.range = null;
        e.data = h;
      }
    }
    for (const id of [...state.entries.keys()]) if (!ids.has(id)) state.entries.delete(id);
    if (ui.mode === 'edit' && !state.entries.has(ui.id)) ui.hide();
    else if (ui.mode === 'edit') ui.refreshActive();
    anchorAll();
    ensureObserver();
  }

  async function loadPage() {
    const res = await send({ type: 'page:get', url: location.href });
    if (res.error) return;
    state.key = res.key;
    if (res.scrollTo) state.pendingScroll = { id: res.scrollTo, until: Date.now() + 15000 };
    applyPage(res.page);
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !state.key) return;
    const c = changes['p:' + state.key];
    if (c) applyPage(c.newValue);
  });

  // SPA 路由变化
  function checkUrl() {
    if (location.href === state.href) return;
    state.href = location.href;
    send({ type: 'page:get', url: location.href }).then((res) => {
      if (res.error) return;
      if (res.key === state.key) return;
      state.key = res.key;
      state.entries.clear();
      ui.hide();
      applyPage(res.page);
    });
  }
  setInterval(checkUrl, 1000);
  window.addEventListener('popstate', () => setTimeout(checkUrl, 50));

  // ---------------- 操作 ----------------

  function pageMeta() {
    return { url: location.href, title: document.title };
  }

  async function createFromRange(range, color, note) {
    if (!state.key) {
      const res = await send({ type: 'page:get', url: location.href, passive: true });
      if (!res.key) return null;
      state.key = res.key;
    }
    const idx = A.buildIndex(document.body, ui.host);
    const anchor = A.describe(range, idx);
    if (!anchor) return null;
    const exactRange = A.normToRange(idx, anchor.start, anchor.end);
    const id = uid();
    const text = (range.toString() || anchor.exact).trim().slice(0, 5000);
    const data = { id, color, note: note || '', text, anchor, createdAt: Date.now(), updatedAt: Date.now() };
    state.entries.set(id, { data, range: exactRange });
    state.lastColor = color;
    clearSelection();
    render();
    ensureObserver();
    const res = await send({ type: 'hl:create', ...pageMeta(), highlight: data });
    if (res.error) {
      state.entries.delete(id);
      render();
      toast('保存失败：' + res.error);
      return null;
    }
    return id;
  }

  function updateHighlight(id, patch) {
    const e = state.entries.get(id);
    if (!e) return;
    e.data = { ...e.data, ...patch };
    if (patch.color) state.lastColor = patch.color;
    render();
    send({ type: 'hl:update', key: state.key, id, patch, ...pageMeta() });
  }

  function deleteHighlight(id) {
    state.entries.delete(id);
    render();
    send({ type: 'hl:delete', key: state.key, ids: [id] });
  }

  function scrollableParent(el) {
    for (let p = el && el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (/(auto|scroll|overlay)/.test(s.overflowY) && p.scrollHeight > p.clientHeight + 4) return p;
    }
    return null;
  }

  function scrollToHighlight(id) {
    const e = state.entries.get(id);
    if (!e || !e.range) return false;
    const el = e.range.startContainer.parentElement;
    const box = scrollableParent(el);
    if (box) {
      const r = e.range.getBoundingClientRect();
      const b = box.getBoundingClientRect();
      box.scrollBy({ top: r.top - b.top - b.height / 2 + r.height / 2, behavior: 'smooth' });
    }
    const r = e.range.getBoundingClientRect();
    window.scrollBy({ top: r.top - window.innerHeight / 2 + Math.min(r.height, window.innerHeight / 2) / 2, behavior: 'smooth' });
    flashGroup.clear();
    flashGroup.add(e.range);
    clearTimeout(scrollToHighlight.t);
    scrollToHighlight.t = setTimeout(() => flashGroup.clear(), 1600);
    return true;
  }

  function tryPendingScroll() {
    const p = state.pendingScroll;
    if (!p) return;
    if (Date.now() > p.until) {
      state.pendingScroll = null;
      return;
    }
    if (scrollToHighlight(p.id)) state.pendingScroll = null;
  }

  /** 点击位置命中的高亮（多个重叠时取文本最短的） */
  function hitTest(x, y, onlyWithNote) {
    let best = null;
    let bestLen = Infinity;
    for (const [id, e] of state.entries) {
      if (!e.range || (onlyWithNote && !e.data.note)) continue;
      const len = e.data.anchor ? e.data.anchor.exact.length : 0;
      if (len >= bestLen) continue;
      for (const r of e.range.getClientRects()) {
        if (x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 1) {
          best = id;
          bestLen = len;
          break;
        }
      }
    }
    return best;
  }

  // ---------------- UI（Shadow DOM，与页面样式隔离） ----------------

  const ICONS = {
    note: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
    copy: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    del: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>',
  };

  const CSS_TEXT = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .layer { position: fixed; z-index: 2147483647; font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; color: #1d1d1f; }
    .bar { display: flex; align-items: center; gap: 2px; padding: 4px; background: #fff; border-radius: 10px;
      box-shadow: 0 6px 24px rgba(0,0,0,.18), 0 0 0 1px rgba(0,0,0,.06); user-select: none; animation: pop .12s ease-out; }
    @keyframes pop { from { opacity: 0; transform: translateY(3px) scale(.97); } to { opacity: 1; transform: none; } }
    button { all: unset; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; border-radius: 7px; }
    .c { width: 28px; height: 28px; }
    .c span { width: 16px; height: 16px; border-radius: 50%; box-shadow: inset 0 0 0 1px rgba(0,0,0,.12); transition: transform .1s; }
    .c:hover span { transform: scale(1.18); }
    .c.active span { box-shadow: 0 0 0 2px #fff, 0 0 0 4px currentColor; }
    .sep { width: 1px; height: 18px; background: #e5e5ea; margin: 0 3px; }
    .act { width: 30px; height: 28px; color: #3a3a3c; }
    .act:hover { background: #f2f2f7; }
    .act.del:hover { color: #d70015; background: #fff0f0; }
    .act.on { color: #0a84ff; }
    .editor { margin-top: 6px; width: 300px; background: #fff; border-radius: 10px; padding: 8px;
      box-shadow: 0 6px 24px rgba(0,0,0,.18), 0 0 0 1px rgba(0,0,0,.06); }
    textarea { all: unset; display: block; width: 100%; min-height: 72px; max-height: 240px; overflow: auto; white-space: pre-wrap;
      font-family: inherit; font-size: 13px; line-height: 1.5; color: #1d1d1f; padding: 6px 8px; border-radius: 6px; background: #f5f5f7; }
    textarea::placeholder { color: #8e8e93; }
    .row { display: flex; justify-content: space-between; align-items: center; margin-top: 6px; }
    .hint { color: #8e8e93; font-size: 11px; }
    .btn { padding: 4px 12px; font-size: 12px; border-radius: 6px; }
    .btn.primary { background: #0a84ff; color: #fff; }
    .btn.ghost { color: #3a3a3c; }
    .btn.ghost:hover { background: #f2f2f7; }
    .tip { max-width: 320px; padding: 7px 10px; background: rgba(28,28,30,.94); color: #fff; border-radius: 8px; white-space: pre-wrap;
      word-break: break-word; box-shadow: 0 4px 16px rgba(0,0,0,.2); pointer-events: none; font-size: 12.5px; }
    .toast { left: 50%; bottom: 24px; transform: translateX(-50%); padding: 8px 14px; background: rgba(28,28,30,.92); color: #fff;
      border-radius: 8px; pointer-events: none; }
    [hidden] { display: none !important; }
    @media (prefers-color-scheme: dark) {
      .layer { color: #f2f2f7; }
      .bar, .editor { background: #2c2c2e; box-shadow: 0 6px 24px rgba(0,0,0,.5), 0 0 0 1px rgba(255,255,255,.08); }
      .sep { background: #48484a; }
      .act { color: #e5e5ea; } .act:hover, .btn.ghost:hover { background: #3a3a3c; }
      .act.del:hover { background: #3a1d1d; color: #ff6961; }
      .c.active span { box-shadow: 0 0 0 2px #2c2c2e, 0 0 0 4px currentColor; }
      textarea { background: #1c1c1e; color: #f2f2f7; }
      .btn.ghost { color: #e5e5ea; }
    }
  `;

  const ui = {
    host: null,
    root: null,
    mode: null, // 'create' | 'edit' | null
    id: null,
    range: null,
    els: {},

    init() {
      if (this.host) return;
      const host = document.createElement('mark-sync-ui');
      host.style.cssText = 'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;';
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `
        <style>${CSS_TEXT}</style>
        <div class="layer panel" hidden>
          <div class="bar">
            ${COLORS.map((c) => `<button class="c" data-color="${c.id}" title="${c.name}色高亮" style="color:${c.solid}"><span style="background:${c.solid}"></span></button>`).join('')}
            <span class="sep"></span>
            <button class="act note" title="批注">${ICONS.note}</button>
            <button class="act copy" title="复制文字">${ICONS.copy}</button>
            <button class="act del" title="删除高亮">${ICONS.del}</button>
          </div>
          <div class="editor" hidden>
            <textarea placeholder="写下批注…"></textarea>
            <div class="row">
              <span class="hint">⌘/Ctrl+Enter 保存 · Esc 取消</span>
              <span><button class="btn ghost cancel">取消</button><button class="btn primary save">保存</button></span>
            </div>
          </div>
        </div>
        <div class="layer tip" hidden></div>
        <div class="layer toast" hidden></div>`;
      const $ = (s) => root.querySelector(s);
      this.els = {
        panel: $('.panel'),
        bar: $('.bar'),
        colors: [...root.querySelectorAll('.c')],
        note: $('.note'),
        copy: $('.copy'),
        del: $('.del'),
        editor: $('.editor'),
        textarea: $('textarea'),
        save: $('.save'),
        cancel: $('.cancel'),
        tip: $('.tip'),
        toast: $('.toast'),
      };
      // 阻止键盘事件冒泡到页面（避免触发网站快捷键）
      for (const t of ['keydown', 'keyup', 'keypress', 'input']) host.addEventListener(t, (e) => e.stopPropagation());
      for (const t of ['mousedown', 'mouseup', 'click', 'pointerdown', 'pointerup']) {
        host.addEventListener(t, (e) => e.stopPropagation());
      }
      // 点击工具栏按钮时不让页面选区丢失
      this.els.bar.addEventListener('mousedown', (e) => e.preventDefault());

      this.els.colors.forEach((b) => b.addEventListener('click', () => this.onColor(b.dataset.color)));
      this.els.note.addEventListener('click', () => this.onNote());
      this.els.copy.addEventListener('click', () => this.onCopy());
      this.els.del.addEventListener('click', () => this.onDelete());
      this.els.save.addEventListener('click', () => this.saveNote());
      this.els.cancel.addEventListener('click', () => this.closeEditor());
      this.els.textarea.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          this.saveNote();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          this.closeEditor();
        }
      });
      document.documentElement.appendChild(host);
      this.host = host;
      this.root = root;
    },

    ensureAttached() {
      this.init();
      if (!this.host.isConnected) document.documentElement.appendChild(this.host);
    },

    showCreate(range) {
      this.ensureAttached();
      this.mode = 'create';
      this.id = null;
      this.range = range;
      this.els.del.hidden = true;
      this.els.editor.hidden = true;
      this.refreshActive();
      this.els.panel.hidden = false;
      this.position();
    },

    showEdit(id) {
      const e = state.entries.get(id);
      if (!e || !e.range) return;
      this.ensureAttached();
      this.mode = 'edit';
      this.id = id;
      this.range = e.range;
      this.els.del.hidden = false;
      this.els.editor.hidden = true;
      this.refreshActive();
      this.els.panel.hidden = false;
      this.hideTip();
      this.position();
    },

    refreshActive() {
      const e = this.mode === 'edit' && state.entries.get(this.id);
      const color = e ? e.data.color : null;
      this.els.colors.forEach((b) => b.classList.toggle('active', b.dataset.color === color));
      this.els.note.classList.toggle('on', !!(e && e.data.note));
    },

    hide() {
      if (!this.host) return;
      if (this.mode && !this.els.editor.hidden) this.saveNote(true);
      this.els.panel.hidden = true;
      this.mode = null;
      this.id = null;
      this.range = null;
    },

    isOpen() {
      return !!this.mode;
    },

    position() {
      if (!this.range || this.els.panel.hidden) return;
      const rects = [...this.range.getClientRects()].filter((r) => r.width || r.height);
      if (!rects.length) return;
      const first = rects[0];
      const last = rects[rects.length - 1];
      const panel = this.els.panel;
      const w = panel.offsetWidth || 220;
      const h = panel.offsetHeight || 40;
      const vw = document.documentElement.clientWidth || window.innerWidth;
      const vh = window.innerHeight;
      let top = last.bottom + 8;
      let anchorX = this.mode === 'create' ? last.right : (first.left + last.right) / 2;
      if (top + h > vh - 8) top = first.top - h - 8;
      if (top < 8) top = Math.min(vh - h - 8, last.bottom + 8);
      let left = Math.max(8, Math.min(anchorX - w / 2, vw - w - 8));
      panel.style.top = `${Math.round(top)}px`;
      panel.style.left = `${Math.round(left)}px`;
    },

    async onColor(color) {
      if (this.mode === 'create') {
        const range = this.range;
        this.hide();
        await createFromRange(range, color);
      } else if (this.mode === 'edit') {
        updateHighlight(this.id, { color });
        this.refreshActive();
      }
    },

    async onNote() {
      if (this.mode === 'create') {
        const range = this.range;
        const id = await createFromRange(range, state.lastColor);
        if (!id) return this.hide();
        this.showEdit(id);
      }
      if (this.mode !== 'edit') return;
      const e = state.entries.get(this.id);
      this.els.textarea.value = (e && e.data.note) || '';
      this.els.editor.hidden = false;
      this.position();
      setTimeout(() => this.els.textarea.focus(), 0);
    },

    saveNote(silent) {
      if (this.mode !== 'edit' || this.els.editor.hidden) return;
      const e = state.entries.get(this.id);
      const note = this.els.textarea.value.trim();
      if (e && note !== (e.data.note || '')) updateHighlight(this.id, { note });
      this.els.editor.hidden = true;
      if (!silent) {
        this.refreshActive();
        this.position();
      }
    },

    closeEditor() {
      this.els.editor.hidden = true;
      this.position();
    },

    async onCopy() {
      let text = '';
      if (this.mode === 'create' && this.range) text = this.range.toString();
      else if (this.mode === 'edit') {
        const e = state.entries.get(this.id);
        text = e ? e.data.text || e.data.anchor.exact : '';
      }
      try {
        await navigator.clipboard.writeText(text.trim());
        toast('已复制');
      } catch {
        toast('复制失败');
      }
      this.hide();
    },

    onDelete() {
      if (this.mode !== 'edit') return;
      const id = this.id;
      this.els.editor.hidden = true;
      this.hide();
      deleteHighlight(id);
    },

    showTip(id, x, y) {
      const e = state.entries.get(id);
      if (!e || !e.data.note) return this.hideTip();
      this.ensureAttached();
      const tip = this.els.tip;
      if (tip.dataset.id !== id) {
        tip.textContent = e.data.note;
        tip.dataset.id = id;
      }
      tip.hidden = false;
      const w = tip.offsetWidth;
      const h = tip.offsetHeight;
      const vw = document.documentElement.clientWidth || window.innerWidth;
      let top = y + 18;
      if (top + h > window.innerHeight - 8) top = y - h - 12;
      tip.style.top = `${Math.round(top)}px`;
      tip.style.left = `${Math.round(Math.max(8, Math.min(x - w / 2, vw - w - 8)))}px`;
    },

    hideTip() {
      if (this.host && !this.els.tip.hidden) {
        this.els.tip.hidden = true;
        this.els.tip.dataset.id = '';
      }
    },
  };

  function toast(text) {
    ui.ensureAttached();
    const t = ui.els.toast;
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toast.t);
    toast.t = setTimeout(() => (t.hidden = true), 1600);
  }

  function clearSelection() {
    const sel = window.getSelection();
    if (sel) sel.removeAllRanges();
  }

  // ---------------- 事件 ----------------

  function fromOurUi(e) {
    return ui.host && e.composedPath().includes(ui.host);
  }

  function isEditable(node) {
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    if (!el) return false;
    if (el.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]')) return true;
    return !!el.isContentEditable;
  }

  function currentSelectionRange() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    if (!range.toString().trim()) return null;
    if (!document.body || !document.body.contains(range.commonAncestorContainer)) return null;
    if (isEditable(range.commonAncestorContainer)) return null;
    return range.cloneRange();
  }

  function onPointerUp(e) {
    if (fromOurUi(e) || e.button !== 0) return;
    const x = e.clientX;
    const y = e.clientY;
    setTimeout(() => {
      const range = currentSelectionRange();
      if (range) {
        ui.showCreate(range);
        return;
      }
      const id = hitTest(x, y);
      if (id) ui.showEdit(id);
      else ui.hide();
    }, 10);
  }

  window.addEventListener('mouseup', onPointerUp, true);
  window.addEventListener(
    'mousedown',
    (e) => {
      if (fromOurUi(e)) return;
      if (ui.isOpen()) ui.hide();
    },
    true
  );
  window.addEventListener(
    'keyup',
    (e) => {
      if (fromOurUi(e)) return;
      if (e.key === 'Escape') {
        ui.hide();
        return;
      }
      if (e.shiftKey || e.key === 'Shift') {
        const range = currentSelectionRange();
        if (range) ui.showCreate(range);
      }
    },
    true
  );
  document.addEventListener('selectionchange', () => {
    if (ui.mode === 'create') {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) ui.hide();
    }
  });

  let rafPending = false;
  window.addEventListener(
    'scroll',
    () => {
      if (rafPending || (!ui.isOpen() && (!ui.host || ui.els.tip.hidden))) return;
      rafPending = true;
      requestAnimationFrame(() => {
        rafPending = false;
        ui.position();
        ui.hideTip();
      });
    },
    true
  );
  window.addEventListener('resize', () => ui.position());

  // 悬停批注提示：节流 80ms，并在鼠标停下后补算一次最终位置（否则停在高亮上可能不出提示）
  let lastMove = 0;
  let moveTimer = 0;
  function onHover(x, y, buttons) {
    lastMove = Date.now();
    if (ui.isOpen() || buttons) return ui.hideTip();
    const id = hitTest(x, y, true);
    if (id) ui.showTip(id, x, y);
    else ui.hideTip();
  }
  document.addEventListener(
    'mousemove',
    (e) => {
      if (!state.entries.size) return;
      clearTimeout(moveTimer);
      const wait = 80 - (Date.now() - lastMove);
      if (wait <= 0) onHover(e.clientX, e.clientY, e.buttons);
      else moveTimer = setTimeout(onHover, wait, e.clientX, e.clientY, e.buttons);
    },
    { passive: true }
  );

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return false;
    if (msg.type === 'hl:scrollTo') {
      let ok = scrollToHighlight(msg.id);
      if (!ok) {
        anchorAll();
        ok = scrollToHighlight(msg.id);
      }
      sendResponse({ ok });
    } else if (msg.type === 'hl:status') {
      sendResponse({
        key: state.key,
        anchored: [...state.entries].filter(([, e]) => e.range).map(([id]) => id),
      });
    } else if (msg.type === 'hl:fromSelection') {
      const range = currentSelectionRange();
      if (range) {
        ui.hide();
        createFromRange(range, state.lastColor);
      }
      sendResponse({ ok: !!range });
    } else {
      return false;
    }
    return false;
  });

  loadPage();
})();
