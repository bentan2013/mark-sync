import test from 'node:test';
import assert from 'node:assert/strict';
import { mergePages, wins, parsePage, serializePage, liveHighlights, makeTombstone } from '../extension/lib/model.js';

const hl = (id, updatedAt, extra = {}) => ({
  id, color: 'yellow', note: '', text: 't' + id, anchor: { exact: 't' + id, prefix: '', suffix: '', start: 0, end: 2 },
  createdAt: 1, updatedAt, ...extra,
});
const page = (hls, extra = {}) => ({
  key: 'https://a.com/', url: 'https://a.com/', title: 'A', createdAt: 1, updatedAt: 10,
  highlights: Object.fromEntries(hls.map((h) => [h.id, h])), ...extra,
});

test('newer edit wins per highlight; both sides converge', () => {
  const l = page([hl('1', 5, { note: 'local' }), hl('2', 9)]);
  const r = page([hl('1', 7, { note: 'remote' }), hl('3', 4)]);
  const a = mergePages(l, r);
  const b = mergePages(r, l);
  assert.equal(a.page.highlights['1'].note, 'remote');
  assert.deepEqual(Object.keys(a.page.highlights).sort(), ['1', '2', '3']);
  assert.ok(a.localChanged && a.remoteChanged);
  assert.deepEqual(serializePage(a.page).highlights, serializePage(b.page).highlights);
});

test('tombstone beats older live copy (deletion is not resurrected)', () => {
  const live = hl('1', 5);
  const dead = makeTombstone(live, 6);
  const m = mergePages(page([live]), page([dead]));
  assert.equal(m.page.highlights['1'].deleted, true);
  assert.equal(liveHighlights(m.page).length, 0);
  assert.equal(m.remoteChanged, false);
  // 反方向：本地是墓碑，远端是旧数据 → 仍保持删除，并需要上传
  const m2 = mergePages(page([dead]), page([live]));
  assert.equal(m2.page.highlights['1'].deleted, true);
  assert.equal(m2.localChanged, false);
  assert.equal(m2.remoteChanged, true);
});

test('edit after delete (on another device) wins', () => {
  const dead = makeTombstone(hl('1', 5), 6);
  const edited = hl('1', 8, { note: 'later edit' });
  assert.equal(mergePages(page([dead]), page([edited])).page.highlights['1'].note, 'later edit');
});

test('ties are resolved deterministically, delete first', () => {
  const a = hl('1', 5, { note: 'a' });
  const b = hl('1', 5, { note: 'b' });
  assert.notEqual(wins(a, b), wins(b, a));
  assert.equal(wins(makeTombstone(a, 5), a), true);
});

test('identical pages report no changes', () => {
  const p = page([hl('1', 5)]);
  const m = mergePages(p, structuredClone(p));
  assert.equal(m.localChanged, false);
  assert.equal(m.remoteChanged, false);
});

test('title ties converge (no ping-pong)', () => {
  const l = page([], { title: 'Local', updatedAt: 10 });
  const r = page([], { title: 'Remote', updatedAt: 10 });
  assert.equal(mergePages(l, r).page.title, mergePages(r, l).page.title);
});

test('serialize/parse roundtrip drops local-only fields and junk', () => {
  const p = page([hl('1', 5, { junk: 1 }), makeTombstone(hl('2', 1), 3)], { _sync: { etag: 'x' } });
  const json = JSON.stringify(serializePage(p));
  assert.ok(!json.includes('_sync') && !json.includes('junk'));
  const back = parsePage(json);
  assert.equal(back.highlights['1'].text, 't1');
  assert.deepEqual(back.highlights['2'], { id: '2', deleted: true, createdAt: 1, updatedAt: 3 });
  assert.throws(() => parsePage('{"foo":1}'));
});

test('liveHighlights sorted by document position', () => {
  const a = hl('a', 1, { anchor: { exact: 'x', start: 50, end: 51 } });
  const b = hl('b', 1, { anchor: { exact: 'y', start: 10, end: 11 } });
  assert.deepEqual(liveHighlights(page([a, b])).map((h) => h.id), ['b', 'a']);
});
