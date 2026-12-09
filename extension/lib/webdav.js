// 极简 WebDAV 客户端：PROPFIND / GET / PUT / MKCOL / DELETE。
// Service Worker 里没有 DOMParser，所以 PROPFIND 的 XML 用正则解析（只取需要的几个属性）。

export class WebDAVError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'WebDAVError';
    this.status = status;
  }
}

const STATUS_TEXT = {
  400: '请求无效（400）',
  401: '认证失败：用户名或密码错误（401）',
  403: '没有权限访问该路径（403）',
  404: '路径不存在（404）',
  405: '服务器不允许该操作（405）',
  409: '父目录不存在（409）',
  423: '资源被锁定（423）',
  429: '请求太频繁，被服务器限流（429）',
  500: '服务器内部错误（500）',
  502: '网关错误（502）',
  503: '服务器暂不可用或限流（503）',
  507: '服务器空间不足（507）',
};

export function describeStatus(status) {
  return STATUS_TEXT[status] || `服务器返回 HTTP ${status}`;
}

function base64Utf8(s) {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** base + 若干路径段（逐段编码），dir=true 时以 / 结尾 */
export function joinUrl(base, path, dir = false) {
  const b = String(base).trim().replace(/\/+$/, '');
  const parts = String(path || '')
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(safeDecode(seg)));
  const url = parts.length ? `${b}/${parts.join('/')}` : b;
  return dir ? url + '/' : url;
}

function decodeEntities(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

function findTag(xml, name) {
  const re = new RegExp(
    `<(?:[\\w.-]+:)?${name}\\b[^>]*?(?:/>|>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}\\s*>)`,
    'i'
  );
  const m = re.exec(xml);
  return m ? m[1] ?? '' : null;
}

function findAll(xml, name) {
  const re = new RegExp(`<(?:[\\w.-]+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}\\s*>`, 'gi');
  const out = [];
  let m;
  while ((m = re.exec(xml))) out.push(m[1]);
  return out;
}

/** 解析 207 Multi-Status 响应 */
export function parseMultistatus(xml) {
  const entries = [];
  for (const body of findAll(xml, 'response')) {
    const hrefRaw = findTag(body, 'href');
    if (hrefRaw == null) continue;
    const href = decodeEntities(hrefRaw.trim());
    // 只看状态为 200 的 propstat
    const propstats = findAll(body, 'propstat');
    const okProps =
      propstats.filter((ps) => /\s200\s/.test(` ${findTag(ps, 'status') || ''} `)).join('\n') ||
      (propstats.length ? '' : body);
    const rt = findTag(okProps, 'resourcetype');
    const etag = findTag(okProps, 'getetag');
    const lm = findTag(okProps, 'getlastmodified');
    const len = findTag(okProps, 'getcontentlength');
    let path = href;
    try {
      path = new URL(href, 'http://x').pathname;
    } catch {}
    const segs = path.split('/').filter(Boolean);
    entries.push({
      href,
      name: safeDecode(segs[segs.length - 1] || ''),
      isDir: !!rt && /collection/i.test(rt),
      etag: etag ? decodeEntities(etag.trim()) : null,
      lastModified: lm ? lm.trim() : null,
      size: len ? Number(len.trim()) : null,
    });
  }
  return entries;
}

export function normalizeEtag(e) {
  return e ? String(e).trim().replace(/^W\//i, '').replace(/"/g, '') : '';
}

const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?>' +
  '<d:propfind xmlns:d="DAV:"><d:prop>' +
  '<d:resourcetype/><d:getetag/><d:getlastmodified/><d:getcontentlength/>' +
  '</d:prop></d:propfind>';

export class WebDAVClient {
  constructor({ url, username, password }, fetchImpl) {
    if (!url || !/^https?:\/\//i.test(url.trim())) throw new WebDAVError('WebDAV 地址需以 http:// 或 https:// 开头');
    this.base = url.trim();
    this.auth = 'Basic ' + base64Utf8(`${username || ''}:${password || ''}`);
    this.fetch = fetchImpl || ((...a) => globalThis.fetch(...a));
  }

  async request(method, url, { headers = {}, body } = {}) {
    try {
      return await this.fetch(url, {
        method,
        headers: { Authorization: this.auth, ...headers },
        body,
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'follow',
      });
    } catch (e) {
      throw new WebDAVError(`网络错误：${e.message || e}`, 0);
    }
  }

  fail(res, what) {
    throw new WebDAVError(`${what}失败：${describeStatus(res.status)}`, res.status);
  }

  /** 返回条目数组；路径不存在返回 null */
  async propfind(path, depth = 1) {
    const res = await this.request('PROPFIND', joinUrl(this.base, path, true), {
      headers: { Depth: String(depth), 'Content-Type': 'application/xml; charset=utf-8' },
      body: PROPFIND_BODY,
    });
    if (res.status === 404) return null;
    if (res.status !== 207) this.fail(res, '读取目录');
    return parseMultistatus(await res.text());
  }

  /** { status: 200|304|404, text?, etag? } */
  async getFile(path, { etag } = {}) {
    const headers = {};
    if (etag) headers['If-None-Match'] = etag;
    const res = await this.request('GET', joinUrl(this.base, path), { headers });
    if (res.status === 304 || res.status === 404) return { status: res.status };
    if (!res.ok) this.fail(res, '下载文件');
    return { status: 200, text: await res.text(), etag: res.headers.get('ETag') };
  }

  /** { status, etag }；412（If-Match 不满足）不抛错，交给调用方重试 */
  async putFile(path, text, { ifMatch } = {}) {
    const headers = { 'Content-Type': 'application/json; charset=utf-8' };
    if (ifMatch) headers['If-Match'] = ifMatch;
    const res = await this.request('PUT', joinUrl(this.base, path), { headers, body: text });
    if (res.status === 412) return { status: 412 };
    if (!res.ok) this.fail(res, '上传文件');
    return { status: res.status, etag: res.headers.get('ETag') };
  }

  async deleteFile(path) {
    const res = await this.request('DELETE', joinUrl(this.base, path));
    if (!res.ok && res.status !== 404) this.fail(res, '删除文件');
  }

  async mkcol(path) {
    const res = await this.request('MKCOL', joinUrl(this.base, path, true));
    if (res.ok || res.status === 405) return; // 405：已存在
    this.fail(res, `创建目录 ${path} `);
  }

  /** 逐级确保目录存在 */
  async ensureDir(path) {
    const segs = String(path).split('/').filter(Boolean);
    let cur = '';
    for (const seg of segs) {
      cur += '/' + seg;
      const res = await this.request('PROPFIND', joinUrl(this.base, cur, true), {
        headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
        body: PROPFIND_BODY,
      });
      if (res.status === 207) continue;
      if (res.status === 404) {
        await this.mkcol(cur);
        continue;
      }
      this.fail(res, `检查目录 ${cur} `);
    }
  }
}
