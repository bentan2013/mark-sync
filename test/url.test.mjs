import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUrl, pageFileName } from '../extension/lib/url.js';

test('normalizeUrl strips anchors, tracking params, trailing slash; sorts query', () => {
  assert.equal(normalizeUrl('https://Example.com/a/b/?utm_source=x&b=2&a=1#section'), 'https://example.com/a/b?a=1&b=2');
  assert.equal(normalizeUrl('https://example.com/?fbclid=1'), 'https://example.com/');
  assert.equal(normalizeUrl('https://example.com:443/x'), 'https://example.com/x');
  assert.equal(normalizeUrl('https://user:pw@example.com/x'), 'https://example.com/x');
});

test('normalizeUrl keeps hash routes', () => {
  assert.equal(normalizeUrl('https://app.com/#/notes/1'), 'https://app.com/#/notes/1');
  assert.equal(normalizeUrl('https://app.com/#!/a'), 'https://app.com/#!/a');
});

test('normalizeUrl rejects non-web schemes', () => {
  assert.equal(normalizeUrl('chrome://extensions'), null);
  assert.equal(normalizeUrl('not a url'), null);
  assert.ok(normalizeUrl('file:///Users/x/doc.html'));
});

test('pageFileName is deterministic, ascii, readable', () => {
  const k = normalizeUrl('https://www.zhihu.com/question/123/answer/456');
  const f = pageFileName(k);
  assert.equal(f, pageFileName(k));
  assert.match(f, /^www\.zhihu\.com__question-123-answer-456__[0-9a-f]{16}\.json$/);
  const cn = pageFileName('https://zh.wikipedia.org/wiki/%E4%B8%AD%E6%96%87');
  assert.match(cn, /^[A-Za-z0-9._-]+$/);
  assert.notEqual(pageFileName('https://a.com/x?id=1'), pageFileName('https://a.com/x?id=2'));
});
