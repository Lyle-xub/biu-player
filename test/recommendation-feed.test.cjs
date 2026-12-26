const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function harness(reply) {
  const calls = [];
  const window = { bili: { get: async (url, opts) => {
    // Electron IPC performs a structured clone before a request can reach the main process.
    const options = structuredClone(opts);
    calls.push({ url, options });
    const data = await reply(new URL(url));
    return { status: 200, body: JSON.stringify({ code: 0, data }) };
  } } };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../renderer/api.js'), 'utf8'),
    { window, console, URLSearchParams, setTimeout, clearTimeout });
  return { api: window.api, calls };
}
const item = (bvid, extra) => ({ goto: 'av', bvid, title: bvid, owner: { name: 'UP' }, ...extra });
const ids = tracks => Array.from(tracks, t => t.bvid);

test('desktop IPC accepts the signed feed and related requests, and uses alternate partition fields without metadata calls', async () => {
  const { api, calls } = harness(url => {
    if (url.pathname.includes('/feed/')) return { item: [item('first', { typeid: 3, typename: '音乐' })] };
    if (url.pathname.includes('/archive/related')) return [item('second', { tid: 3 })];
    throw new Error('unexpected network request');
  });
  const emitted = [];
  const tracks = await api.recommendMusic(7, 2, 'music', { maxPages: 1, onBatch: batch => emitted.push(...batch) });
  assert.deepEqual(ids(tracks), ['first', 'second']);
  assert.deepEqual(ids(emitted), ['first', 'second']);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].options, { wbi: true });
  assert.equal(new URL(calls[0].url).searchParams.get('fresh_idx'), '7');
  assert.match(calls[1].url, /archive\/related\?bvid=first/);
});

test('desktop metadata filtering keeps cancellation callbacks inside the renderer', async () => {
  const { api, calls } = harness(url => url.pathname.includes('/feed/')
    ? { item: [item('unknown')] } : { bvid: 'unknown', tid: 3, cid: 82 });
  const tracks = await api.recommendMusic(0, 1, 'music', { maxPages: 1 });
  assert.deepEqual(ids(tracks), ['unknown']);
  assert.equal(tracks[0].cid, 82);
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /view\?bvid=unknown/);
});

test('a chart-labelled drop cannot fill a requested batch or seed related recommendations', async () => {
  const { api, calls } = harness(url => {
    if (url.pathname.includes('/feed/')) return { item: [
      item('chart', { tid: 3, rcmd_reason: { content: '音乐热榜' } }), item('song', { tid: 3 }),
    ] };
    return [item('related', { tid: 3 })];
  });
  const result = await api.recommendMusic(0, 2, 'music', {
    maxPages: 1, isChartItem: track => track.recommendationReason === '音乐热榜',
  });
  assert.deepEqual(ids(result), ['song', 'related']);
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /related\?bvid=song/);
});

test('a complete batch releases pagination even when another parallel IPC request is still pending', async () => {
  const { api, calls } = harness(url => url.searchParams.get('fresh_idx') === '0'
    ? new Promise(() => {}) : { item: [item('fast', { tid: 3 })] });
  let result;
  const pending = api.recommendMusic(0, 1, 'music').then(tracks => { result = tracks; });
  await new Promise(setImmediate);
  assert.equal(calls.length, 2);
  assert.ok(result, 'completed page should not wait for the other worker or its timeout');
  assert.deepEqual(ids(result), ['fast']);
  await pending;
});

test('all-category pages advance past duplicates without requesting unrelated expansion or metadata', async () => {
  const { api, calls } = harness(url => ({ item: [item(url.searchParams.get('fresh_idx') === '0' ? 'old' : 'new')] }));
  const advanced = [];
  const tracks = await api.recommendMusic(0, 1, 'all', {
    exclude: ['old'], seedBvids: ['ignored'], onPageAdvance: page => advanced.push(page),
  });
  assert.deepEqual(ids(tracks), ['new']);
  assert.deepEqual(advanced, [1, 2]);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ url }) => url.includes('/feed/')));
});

test('initial request failures reach the retry UI and do not poison a later request', async () => {
  let offline = true;
  const { api } = harness(() => {
    if (offline) throw new Error('offline');
    return { item: [item('online', { tid: 3 })] };
  });
  await assert.rejects(api.recommendMusic(0, 1, 'music'), /offline/);
  offline = false;
  assert.deepEqual(ids(await api.recommendMusic(2, 1, 'music')), ['online']);
});

test('desktop preview can load recommendations without a native updater bridge', () => {
  const window = {}, document = { readyState: 'complete' };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../renderer/app-update-settings.js'), 'utf8'),
    { window, document });
  window.BiuAppUpdates.beginRecommendation()();
});
