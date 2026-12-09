import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMultistatus, joinUrl, normalizeEtag } from '../extension/lib/webdav.js';

test('parse Apache-style multistatus (prefixed, multiple propstat)', () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:" xmlns:ns0="DAV:">
<D:response xmlns:lp1="DAV:" xmlns:lp2="http://apache.org/dav/props/">
<D:href>/dav/mark-sync/pages/</D:href>
<D:propstat><D:prop><lp1:resourcetype><D:collection/></lp1:resourcetype><lp1:getetag>"1000-5f"</lp1:getetag></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
<D:propstat><D:prop><lp1:getcontentlength/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>
</D:response>
<D:response>
<D:href>/dav/mark-sync/pages/a.com__x__0123456789abcdef.json</D:href>
<D:propstat><D:prop><lp1:resourcetype/><lp1:getetag>"2a-60a"</lp1:getetag><lp1:getlastmodified>Wed, 09 Dec 2026 06:00:00 GMT</lp1:getlastmodified><lp1:getcontentlength>42</lp1:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
</D:response>
</D:multistatus>`;
  const e = parseMultistatus(xml);
  assert.equal(e.length, 2);
  assert.equal(e[0].isDir, true);
  assert.equal(e[1].isDir, false);
  assert.equal(e[1].name, 'a.com__x__0123456789abcdef.json');
  assert.equal(e[1].etag, '"2a-60a"');
  assert.equal(e[1].size, 42);
});

test('parse unprefixed / lowercase d: / absolute href / entities', () => {
  const xml = `<multistatus xmlns="DAV:"><response><href>https://dav.example.com/dav/m/p/%E4%B8%AD.json</href>
<propstat><prop><resourcetype></resourcetype><getetag>&quot;abc&quot;</getetag></prop><status>HTTP/1.1 200 OK</status></propstat></response>
<d:response xmlns:d="DAV:"><d:href>/dav/m/p/b.json</d:href><d:propstat><d:prop><d:getetag>W/"x"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></multistatus>`;
  const e = parseMultistatus(xml);
  assert.equal(e[0].name, '中.json');
  assert.equal(e[0].etag, '"abc"');
  assert.equal(normalizeEtag(e[1].etag), 'x');
});

test('joinUrl encodes segments once', () => {
  assert.equal(joinUrl('https://h/dav/', '笔记/mark sync', true), 'https://h/dav/%E7%AC%94%E8%AE%B0/mark%20sync/');
  assert.equal(joinUrl('https://h/dav', '%E7%AC%94%E8%AE%B0'), 'https://h/dav/%E7%AC%94%E8%AE%B0');
  assert.equal(joinUrl('https://h/dav/', '', true), 'https://h/dav/');
});
