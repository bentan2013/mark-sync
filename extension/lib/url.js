// URL 规范化：决定“同一个网页”的判定（pageKey），以及 WebDAV 上的文件名。

const TRACKING_PARAMS = [
  /^utm_/i,
  /^(fbclid|gclid|dclid|gbraid|wbraid|msclkid|yclid|igshid|twclid|ttclid)$/i,
  /^mc_(cid|eid)$/i,
  /^_hs(enc|mi)$/i,
  /^(spm|scm|ref_src|ref_url|share_source|share_medium|share_from|vd_source)$/i,
];

/**
 * 返回规范化后的 URL 字符串；不支持的协议（chrome:// 等）返回 null。
 * - 去掉普通 #锚点（保留 #/ 与 #! 形式的 hash 路由）
 * - 去掉常见追踪参数，剩余参数排序
 * - 去掉路径末尾的 /
 */
export function normalizeUrl(href) {
  let u;
  try {
    u = new URL(href);
  } catch {
    return null;
  }
  if (!['http:', 'https:', 'file:'].includes(u.protocol)) return null;
  const h = u.hash;
  u.hash = h.startsWith('#/') || h.startsWith('#!') ? h : '';
  u.username = '';
  u.password = '';
  const params = [...u.searchParams].filter(([k]) => !TRACKING_PARAMS.some((re) => re.test(k)));
  params.sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0));
  u.search = params.length ? new URLSearchParams(params).toString() : '';
  if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
    u.pathname = u.pathname.replace(/\/+$/, '') || '/';
  }
  return u.toString();
}

/** 64 位非加密哈希（cyrb53 变体），输出 16 位十六进制。 */
export function hash64(str) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

function slugify(s, max) {
  let out = s
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  if (out.length > max) out = out.slice(0, max).replace(/[-.]+$/, '');
  return out;
}

/** WebDAV 上的文件名：<域名>__<路径摘要>__<哈希>.json，只用 ASCII，人眼可辨认。 */
export function pageFileName(key) {
  let host = 'page';
  let path = '';
  try {
    const u = new URL(key);
    host = u.hostname || (u.protocol === 'file:' ? 'file' : 'page');
    let p = u.pathname;
    try {
      p = decodeURIComponent(p);
    } catch {}
    path = p + (u.hash.startsWith('#/') || u.hash.startsWith('#!') ? u.hash.slice(2) : '');
  } catch {}
  const hostSlug = slugify(host, 60) || 'page';
  const pathSlug = slugify(path, 50) || 'index';
  return `${hostSlug}__${pathSlug}__${hash64(key)}.json`;
}
