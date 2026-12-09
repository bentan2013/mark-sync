// 测试替身：内存版 chrome.storage.local，以及内存版 WebDAV（作为 fetch 实现）。

export class MemoryArea {
  constructor() {
    this.data = {};
  }
  async get(keys) {
    if (keys == null) return structuredClone(this.data);
    const list = Array.isArray(keys) ? keys : [keys];
    const o = {};
    for (const k of list) if (k in this.data) o[k] = structuredClone(this.data[k]);
    return o;
  }
  async set(obj) {
    for (const [k, v] of Object.entries(obj)) this.data[k] = structuredClone(v);
  }
  async remove(keys) {
    for (const k of [].concat(keys)) delete this.data[k];
  }
}

/** 支持 ETag / If-Match / If-None-Match 的最小 WebDAV 服务器 */
export function memoryDav({ user = 'u', pass = 'p' } = {}) {
  const files = new Map(); // path -> { body, etag, mtime }
  const dirs = new Set(['/']);
  let n = 0;
  const log = [];
  const auth = 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
  async function fetchImpl(url, init = {}) {
    const method = init.method || 'GET';
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname).replace(/\/+$/, '') || '/';
    const h = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    log.push(`${method} ${path}`);
    if (h.authorization !== auth) return new Response('', { status: 401 });
    const parent = path.replace(/\/[^/]*$/, '') || '/';
    if (method === 'PROPFIND') {
      if (files.has(path)) {
        return multi([[path, files.get(path)]], []);
      }
      if (!dirs.has(path)) return new Response('', { status: 404 });
      const kids = h.depth === '0' ? [] : [...files].filter(([p]) => p.replace(/\/[^/]*$/, '') === path);
      return multi(kids, [path]);
    }
    if (method === 'MKCOL') {
      if (dirs.has(path)) return new Response('', { status: 405 });
      if (!dirs.has(parent)) return new Response('', { status: 409 });
      dirs.add(path);
      return new Response('', { status: 201 });
    }
    if (method === 'GET') {
      const f = files.get(path);
      if (!f) return new Response('', { status: 404 });
      if (h['if-none-match'] && h['if-none-match'] === f.etag) return new Response(null, { status: 304 });
      return new Response(f.body, { status: 200, headers: { ETag: f.etag } });
    }
    if (method === 'PUT') {
      if (!dirs.has(parent)) return new Response('', { status: 409 });
      const f = files.get(path);
      if (h['if-match'] && (!f || f.etag !== h['if-match'])) return new Response('', { status: 412 });
      const etag = `"v${++n}"`;
      files.set(path, { body: String(init.body), etag, mtime: Date.now() });
      return new Response(null, { status: f ? 204 : 201, headers: { ETag: etag } });
    }
    if (method === 'DELETE') {
      if (!files.delete(path)) return new Response('', { status: 404 });
      return new Response(null, { status: 204 });
    }
    return new Response('', { status: 405 });
  }
  function multi(fileEntries, dirEntries) {
    const resp = (href, props) => `<d:response><d:href>${encodeURI(href)}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
    const xml =
      '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">' +
      dirEntries.map((p) => resp(p + '/', '<d:resourcetype><d:collection/></d:resourcetype>')).join('') +
      fileEntries.map(([p, f]) => resp(p, `<d:resourcetype/><d:getetag>${f.etag.replace(/"/g, '&quot;')}</d:getetag><d:getcontentlength>${f.body.length}</d:getcontentlength>`)).join('') +
      '</d:multistatus>';
    return new Response(xml, { status: 207 });
  }
  return { fetchImpl, files, dirs, log, webdav: { url: 'https://dav.test/', username: user, password: pass, dir: 'mark-sync' } };
}
