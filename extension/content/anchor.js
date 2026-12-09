// 文本锚点：把选区描述为「引用文本 + 前后文 + 位置」，并在页面重新加载/动态渲染后找回原位置。
// 所有比较都在“空白折叠后的纯文本”上进行，对换行、缩进差异不敏感。
(function (global) {
  if (global.MarkSyncAnchor) return;

  const CONTEXT = 32;
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'SELECT', 'IFRAME', 'OBJECT', 'MARK-SYNC-UI']);

  function isSpace(c) {
    return (
      c === 32 || (c >= 9 && c <= 13) || c === 160 || c === 0x1680 || (c >= 0x2000 && c <= 0x200b) ||
      c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff
    );
  }

  /** 与 buildIndex 相同规则的空白折叠，并去掉首尾空格 */
  function normalizeText(s) {
    let out = '';
    let prev = true;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (isSpace(c)) {
        if (!prev) {
          out += ' ';
          prev = true;
        }
      } else {
        out += s[i];
        prev = false;
      }
    }
    return out.endsWith(' ') ? out.slice(0, -1) : out;
  }

  function makeWalker(root, exclude) {
    return document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (n.nodeType === 3) return NodeFilter.FILTER_ACCEPT;
        if (SKIP_TAGS.has(n.tagName) || n === exclude) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_SKIP;
      },
    });
  }

  /**
   * 遍历 root 下所有可见文本节点，生成折叠空白后的全文与映射表。
   * starts[i]/lens[i]：第 i 个文本节点在全文中的起点与长度；ps0[i]：进入该节点前上一个输出字符是否为空格。
   */
  function buildIndex(root, exclude) {
    root = root || document.body;
    const nodes = [];
    const starts = [];
    const lens = [];
    const ps0 = [];
    const parts = [];
    let len = 0;
    let prev = true;
    const walker = makeWalker(root, exclude);
    let n;
    while ((n = walker.nextNode())) {
      const d = n.data;
      ps0.push(prev);
      let out = '';
      let runStart = 0;
      for (let i = 0; i < d.length; i++) {
        if (isSpace(d.charCodeAt(i))) {
          if (i > runStart) {
            out += d.slice(runStart, i);
            prev = false;
          }
          if (!prev) {
            out += ' ';
            prev = true;
          }
          runStart = i + 1;
        }
      }
      if (d.length > runStart) {
        out += d.slice(runStart);
        prev = false;
      }
      nodes.push(n);
      starts.push(len);
      lens.push(out.length);
      parts.push(out);
      len += out.length;
    }
    const nodeIndex = new Map();
    nodes.forEach((node, i) => nodeIndex.set(node, i));
    return { text: parts.join(''), nodes, starts, lens, ps0, nodeIndex, root, exclude };
  }

  /** 文本节点内原始偏移 → 全文偏移 */
  function rawToNorm(idx, i, offset) {
    const d = idx.nodes[i].data;
    let ps = idx.ps0[i];
    let pos = idx.starts[i];
    const end = Math.min(offset, d.length);
    for (let k = 0; k < end; k++) {
      if (isSpace(d.charCodeAt(k))) {
        if (!ps) {
          pos++;
          ps = true;
        }
      } else {
        pos++;
        ps = false;
      }
    }
    return pos;
  }

  /** Range 边界 (container, offset) → 全文偏移 */
  function boundaryToNorm(idx, container, offset, isStart) {
    if (container.nodeType === 3 && idx.nodeIndex.has(container)) {
      return rawToNorm(idx, idx.nodeIndex.get(container), offset);
    }
    // 边界落在元素上或被排除的节点里：找文档顺序中最近的文本节点
    const r = document.createRange();
    try {
      r.setStart(container, offset);
    } catch {
      return null;
    }
    const nodes = idx.nodes;
    if (isStart) {
      // 第一个起点不早于该边界的文本节点
      let lo = 0;
      let hi = nodes.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (r.comparePoint(nodes[mid], 0) >= 0) hi = mid;
        else lo = mid + 1;
      }
      return lo < nodes.length ? idx.starts[lo] : idx.text.length;
    }
    // 最后一个终点不晚于该边界的文本节点
    let lo = -1;
    let hi = nodes.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (r.comparePoint(nodes[mid], nodes[mid].data.length) <= 0) lo = mid;
      else hi = mid - 1;
    }
    return lo >= 0 ? idx.starts[lo] + idx.lens[lo] : 0;
  }

  function firstNodeEndingAfter(idx, pos, inclusive) {
    let lo = 0;
    let hi = idx.nodes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const end = idx.starts[mid] + idx.lens[mid];
      if (inclusive ? end >= pos : end > pos) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  /** 全文偏移 [start, end) → DOM Range */
  function normToRange(idx, start, end) {
    if (!(end > start) || end > idx.text.length) return null;
    const si = firstNodeEndingAfter(idx, start, false);
    const ei = firstNodeEndingAfter(idx, end, true);
    if (si >= idx.nodes.length || ei >= idx.nodes.length) return null;
    const range = document.createRange();
    range.setStart(idx.nodes[si], normToRaw(idx, si, start - idx.starts[si], false));
    range.setEnd(idx.nodes[ei], normToRaw(idx, ei, end - idx.starts[ei], true));
    return range;
  }

  /** 节点内第 target 个输出字符对应的原始偏移；after=true 时返回该字符之后 */
  function normToRaw(idx, i, target, after) {
    const d = idx.nodes[i].data;
    let ps = idx.ps0[i];
    let emitted = 0;
    for (let k = 0; k < d.length; k++) {
      const sp = isSpace(d.charCodeAt(k));
      const emits = !sp || !ps;
      if (emits) {
        if (!after && emitted === target) return k;
        emitted++;
        if (after && emitted === target) return k + 1;
      }
      ps = sp ? true : false;
    }
    return d.length;
  }

  /** 选区 → 锚点描述 */
  function describe(range, idx) {
    let s = boundaryToNorm(idx, range.startContainer, range.startOffset, true);
    let e = boundaryToNorm(idx, range.endContainer, range.endOffset, false);
    if (s == null || e == null) return null;
    const t = idx.text;
    while (s < e && t[s] === ' ') s++;
    while (e > s && t[e - 1] === ' ') e--;
    if (e <= s) return null;
    return {
      exact: t.slice(s, e),
      prefix: t.slice(Math.max(0, s - CONTEXT), s),
      suffix: t.slice(e, e + CONTEXT),
      start: s,
      end: e,
    };
  }

  function commonSuffixLen(a, b) {
    let n = 0;
    while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
    return n;
  }

  function commonPrefixLen(a, b) {
    let n = 0;
    while (n < a.length && n < b.length && a[n] === b[n]) n++;
    return n;
  }

  /** 在全文中找回锚点位置：所有出现处按前后文吻合度打分，位置接近度作为次要依据 */
  function locate(idx, anchor) {
    const exact = anchor && anchor.exact;
    if (!exact) return null;
    const t = idx.text;
    const prefix = anchor.prefix || '';
    const suffix = anchor.suffix || '';
    const hint = typeof anchor.start === 'number' ? anchor.start : null;
    let best = null;
    let bestScore = -1;
    let i = t.indexOf(exact);
    let guard = 0;
    while (i !== -1 && guard++ < 5000) {
      let score =
        commonSuffixLen(t.slice(Math.max(0, i - prefix.length), i), prefix) +
        commonPrefixLen(t.slice(i + exact.length, i + exact.length + suffix.length), suffix);
      if (hint != null) score += 1 - Math.min(1, Math.abs(i - hint) / Math.max(1, t.length));
      if (score > bestScore) {
        bestScore = score;
        best = i;
      }
      i = t.indexOf(exact, i + 1);
    }
    return best == null ? null : { start: best, end: best + exact.length };
  }

  function anchor(idx, a) {
    const pos = locate(idx, a);
    return pos ? normToRange(idx, pos.start, pos.end) : null;
  }

  /** Range 覆盖的可见文本（规则同 buildIndex），用于校验已定位的高亮是否仍然有效 */
  function rangeText(range, exclude) {
    const root = range.commonAncestorContainer;
    if (root.nodeType === 3) return normalizeText(root.data.slice(range.startOffset, range.endOffset));
    const walker = makeWalker(root, exclude);
    let out = '';
    let n;
    while ((n = walker.nextNode())) {
      if (!range.intersectsNode(n)) continue;
      let d = n.data;
      if (n === range.endContainer) d = d.slice(0, range.endOffset);
      if (n === range.startContainer) d = d.slice(range.startOffset);
      out += d;
    }
    return normalizeText(out);
  }

  global.MarkSyncAnchor = { buildIndex, describe, locate, anchor, normToRange, rangeText, normalizeText };
})(globalThis);
