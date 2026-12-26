const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

for (const file of ['renderer/app.js', 'web/src/legacy/controller.js']) {
  const source = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const extract = (start, end) => {
    const a = source.indexOf(start), b = source.indexOf(end, a);
    assert.ok(a >= 0 && b > a, start);
    return source.slice(a, b);
  };
  test(`${file}: local startup reads once in parallel, becomes interactive without waiting on network or window.load`, async () => {
    const pending = new Map(), frames = [], log = [];
    const mask = { classList: { add: name => log.push(name) }, addEventListener() {} };
    const ctx = vm.createContext({
      $: () => mask, setTimeout() {}, clearTimeout() {}, requestAnimationFrame: fn => frames.push(fn),
      withTimeout: promise => promise,
      window: { bili: { storeGet: key => new Promise(resolve => {
        assert.ok(!pending.has(key));
        pending.set(key, resolve);
      }) } },
      localStorage: { getItem() { assert.fail('existing data must skip synchronous mirror reads'); } },
      api: { hasBridge: true }, PLAYBACK_SESSION_KEY: 'queue', publish() {},
      document: { body: { dataset: { view: 'library' } } },
      renderQueue() { log.push('queue'); }, loadLibrary() { log.push('home'); return new Promise(() => {}); },
      loadFav() { log.push('fav'); }, loadRadio() { log.push('radio'); },
      initPlaybackSession() { log.push('player'); }, restorePlaybackSession: session => log.push(session),
    });
    const end = source.indexOf('// 启动时先恢复 likes');
    const init = source.slice(source.lastIndexOf('  renderQueue();', end), end);
    const launch = vm.runInContext(
      'let dataNs="",dataNsRevision=0,likes,musicLibrary,customPlaylists,playHistory;\n' +
      extract('const dismissBootMask =', '/* ---------- toast') +
      extract('async function loadBuckets(', 'async function switchDataNs(') +
      'function init() {\n' + init +
      extract('// 启动时先恢复 likes', '})();') + '})();', ctx);
    assert.deepEqual([...pending.keys()].sort(), ['biu-history', 'biu-library', 'biu-likes', 'biu-playlists', 'queue']);
    for (const [key, resolve] of pending) resolve(key === 'queue' ? 'saved' : [key]);
    await launch;
    assert.deepEqual(log, ['queue', 'home', 'player', 'saved']);
    assert.equal(frames.length, 1);
    frames[0]();
    assert.equal(log.at(-1), 'done');
    for (const page of ['fav', 'radio']) {
      log.length = 0;
      ctx.document.body.dataset.view = page;
      ctx.init();
      assert.deepEqual(log, ['queue', 'home', page]);
    }
  });

  test(`${file}: login never rereads existing account buckets or overwrites intentionally empty collections`, async () => {
    const reads = [], writes = [], mirror = new Map([['biu-history@8', '["local-history"]']]);
    const saved = new Map([['biu-likes@8', []], ['biu-library@8', ['own']], ['biu-playlists', ['guest']]]);
    const ctx = vm.createContext({
      api: { hasBridge: true }, withTimeout: promise => promise, window: { bili: {
        storeGet: async key => { reads.push(key); return saved.get(key); },
        storeSet: (key, value) => writes.push([key, value]),
      } },
      localStorage: { getItem: key => mirror.get(key), setItem: (key, val) => mirror.set(key, val) },
      recommendationProfiles: { manager() {} }, publish() {}, loadLibrary: async () => {},
      refreshMusicLibraryUI() {}, renderFavButtons() {},
    });
    vm.runInContext('let dataNs="", dataNsRevision=0, likes, musicLibrary, customPlaylists, playHistory;\n' +
      extract('async function loadBuckets(', 'function renderAuth('), ctx);
    await ctx.switchDataNs('8');
    assert.deepEqual(reads.sort(), ['biu-history@8', 'biu-library@8', 'biu-likes@8', 'biu-playlists', 'biu-playlists@8']);
    assert.deepEqual(writes.map(([key]) => key).sort(), ['biu-history@8', 'biu-playlists@8']);
    assert.equal(vm.runInContext('JSON.stringify([likes,musicLibrary,customPlaylists,playHistory])', ctx),
      '[[],["own"],["guest"],["local-history"]]');
  });

  test(`${file}: returning to radio reuses pending requests and retains the list during a refresh`, async () => {
    let now = 100000, follows = 0;
    const pending = [], grid = { innerHTML: '', querySelectorAll: () => [] };
    const ctx = vm.createContext({
      $: () => grid, Date: { now: () => now }, authState: { isLogin: true, mid: 1 },
      api: {
        hasBridge: true,
        rooms: () => new Promise(resolve => pending.push(resolve)),
        followedLives: async () => { follows++; return []; },
      },
      publish: (key, data) => { if (key === 'radio') grid.innerHTML = data.hint || data.rooms[0].title; },
      bindCoverLoading() {}, gcardHTML: title => title, fmtNum: String, covHTML() {},
    });
    vm.runInContext(extract('let radioPage =', 'function initRadioInfiniteScroll()'), ctx);
    const first = ctx.loadRadio();
    ctx.loadRadio();
    assert.equal(pending.length, 1);
    pending[0]([{ roomid: 5, title: 'old' }]);
    await first;
    await ctx.loadRadio();
    assert.equal(pending.length, 1);
    assert.equal(follows, 1);
    ctx.authState.mid = 2;
    await ctx.loadRadio();
    assert.equal(follows, 2, 'cached follows are isolated by account');
    now += 61000;
    const refresh = ctx.loadRadio();
    assert.equal(grid.innerHTML, 'old');
    pending[1]([{ roomid: 10, title: 'new' }]);
    await refresh;
    assert.equal(grid.innerHTML, 'new');
  });

  test(`${file}: favorites do not repeat a verified account lookup during navigation`, async () => {
    let navCalls = 0, requests = 0;
    const grid = { dataset: {}, querySelectorAll: () => [] };
    const ctx = vm.createContext({
      $: () => grid, ensureAuth: async () => ({ isLogin: true, mid: 8 }),
      api: { hasBridge: true, nav() { navCalls++; }, favFolders: async () => { requests++; return []; } },
      publish() {}, bindCoverLoading() {},
    });
    vm.runInContext(extract('let favCache =', 'async function openFavFolder('), ctx);
    await Promise.all([ctx.loadFav(), ctx.loadFav()]);
    await ctx.loadFav();
    assert.equal(navCalls, 0);
    assert.equal(requests, 1);
  });
}
