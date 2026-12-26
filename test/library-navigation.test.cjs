const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const track = (id) => ({ bvid: id, title: id, up: '测试音乐' });

function harness(file) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const slice = (from, to) => {
    const start = source.indexOf(from);
    const end = source.indexOf(to, start);
    assert.ok(start >= 0 && end > start);
    return source.slice(start, end);
  };
  const nodes = new Map();
  const frames = [];
  const animationCompletions = [];
  const node = (id) => {
    if (!nodes.has(id)) {
      const classes = new Set();
      nodes.set(id, {
        animate() {
          metrics.transitions++;
          return { cancel() { metrics.skipped++; }, finished: { then(fn) { animationCompletions.push(fn); return { catch() {} }; } } };
        },
        scrollTop: 0, style: {}, textContent: '', innerHTML: '', setAttribute() {},
        events: {}, addEventListener(name, fn) { this.events[name] = fn; },
        classList: {
          add: (c) => classes.add(c), remove: (...names) => names.forEach(c => classes.delete(c)),
          contains: (c) => classes.has(c), toggle() {},
        },
        querySelector: () => node(id + '-cover'),
      });
    }
    return nodes.get(id);
  };
  const metrics = { my: 0, rec: 0, ranking: 0, feed: 0, transitions: 0, skipped: 0, playingResets: 0 };
  const api = {
    hasBridge: true,
    ranking: async () => { metrics.ranking++; return [track('rank')]; },
    recommendMusic: async () => { metrics.feed++; return [track('first')]; },
  };
  const clock = { now: 100000 };
  const body = { dataset: { view: 'library' }, classList: { toggle() {} } };
  const context = vm.createContext({
    $, api, settings: { recommendMode: 'music' }, state: { recommendations: [], ranking: [], recommendFreshIdx: 0 },
    playHistory: [], likes: [], console: { error() {} }, URL, AbortController,
    authState: { isLogin: true, mid: 123 }, authRequest: null, dataNs: '123', dataNsRevision: 0,
    withTimeout: promise => promise, ensureAuth: async () => context.authState,
    musicLibrary: [], customPlaylists: [], renderFavButtons() {}, localStorage: { getItem: () => null },
    location: { href: 'http://localhost/' }, history: { replaceState() {} },
    window: { scrollTo() {}, matchMedia: () => ({ matches: false }), BiuRecommendation: require('../renderer/recommendation-profile') },
    recommendationProfiles: { manager() {}, isStrict: async () => false, recommend: async () => [], observeFeed() {} },
    document: {
      body,
      querySelector: node,
      querySelectorAll: (q) => q === '.view' ? [node('.view-library'), node('.view-playlist')] : [],
    },
    Date: class extends Date { static now() { return clock.now; } },
    matchMedia: () => ({ matches: false }), setTimeout() {},
    setVideoTheater() {}, setLiveTheater() {}, setVideoMode() { metrics.playingResets++; }, closePanel() {},
    refreshLikeUI() {}, refreshMusicLibraryUI() {}, renderMyPlaylists: () => { metrics.my++; },
    setShelfCover() {}, toast() {}, esc: (value) => String(value),
    publish: (name, value) => { if (name === 'lib.rec') node('grid-rec').textContent = value.hint; },
    renderRec: () => { metrics.rec++; },
  });
  function $(id) { return node(id); }
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../renderer/player-sheet-motion.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../renderer/recommendation-feed.js'), 'utf8'), context);
  vm.runInContext(
    slice('const VIEW_ORDER =', 'function setModeSelection(') + '\n' +
    slice('function refreshVisibleAuth(', 'let qrKey =') + '\n' +
    slice('async function loadBuckets(', 'let authRequestForced =') + '\n' +
    slice('let libraryLocalReady =', '/* ---------- 收藏夹 ---------- */') + '\n' +
    'renderRecommendationCards = renderRec; globalThis.loadMoreRecommendations = recommendationFeed.more;', context);
  const bindScroll = () => {
    context.requestAnimationFrame = (fn) => frames.push(fn);
    context.initRecommendationInfiniteScroll();
  };
  return { context, metrics, api, clock, node, body, animationCompletions, bindScroll, frames };
}

for (const file of ['renderer/app.js', 'web/src/legacy/controller.js']) {
  test(`${file}: carousel motion batches arriving recommendations and rechecks the height after paint`, async () => {
    const h = harness(file), jobs = [];
    h.bindScroll();
    h.context.window.BiuPlayerSheetMotion.afterMotion = callback => jobs.push(callback);
    h.api.recommendMusic = async (page, count, mode, opts) => {
      opts.onBatch([track('first')]);
      opts.onBatch([track('second')]);
      return [track('second'), track('third')];
    };
    await h.context.loadLibrary();
    assert.equal(h.metrics.rec, 0);
    assert.equal(jobs.length, 1);
    assert.equal(h.frames.length, 0);
    await h.context.loadMoreRecommendations();
    assert.equal(jobs.length, 1);
    jobs.shift()();
    assert.equal(h.metrics.rec, 1);
    assert.deepEqual(Array.from(h.context.state.recommendations, t => t.bvid), ['first', 'second', 'third']);
    assert.equal(h.frames.length, 1);
    await h.context.loadLibrary({ force: true });
    await h.context.loadLibrary({ force: true });
    jobs.shift()();
    assert.equal(h.metrics.rec, 1, 'a superseded account or feed cannot flush the previous page');
    jobs.shift()();
    assert.equal(h.metrics.rec, 2);
  });

  test(`${file}: rapid account changes cannot seed a request with the previous account's likes or history`, async () => {
    const h = harness(file), a = deferred(), b = deferred(), attempts = [];
    h.context.likes = [track('old-like')];
    h.context.playHistory = [track('old-history')];
    h.context.window.bili = {
      lanSyncStop: async () => { throw new Error('sync unavailable'); },
      storeGet: (key) => key.endsWith('@456') ? a.promise : b.promise,
    };
    h.api.recommendMusic = async (page, _count, _mode, opts) => {
      attempts.push([page, ...opts.seedBvids]);
      return [track('current')];
    };
    h.context.renderAuth({ isLogin: true, mid: 456, face: 'a' });
    await new Promise(setImmediate);
    await h.context.loadLibrary();
    h.context.renderAuth({ isLogin: true, mid: 789, face: 'b' });
    await new Promise(setImmediate);
    a.resolve([track('middle-account')]);
    await new Promise(setImmediate);
    await h.context.loadLibrary({ force: true });
    assert.equal(attempts.length, 0, 'old storage completion cannot unlock the latest account');
    b.resolve([track('latest-account')]);
    await new Promise(setImmediate);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0][0], 0);
    assert.deepEqual([...new Set(attempts[0].slice(1))], ['latest-account']);
  });

  test(`${file}: stalled and rejected storage reads release the new account without falling back to previous seeds`, async () => {
    const h = harness(file), hung = deferred(), seeds = [];
    h.context.likes = [track('old-like')];
    h.context.playHistory = [track('old-history')];
    h.context.window.bili = {
      storeGet: key => key === 'biu-likes@456' ? hung.promise : Promise.reject(new Error('read failed')),
    };
    h.context.withTimeout = (request, _ms, message) => request === hung.promise
      ? Promise.reject(new Error(message)) : request;
    h.api.recommendMusic = async (_page, _count, _mode, opts) => {
      seeds.push([...opts.seedBvids]);
      return [track('first')];
    };
    h.context.renderAuth({ isLogin: true, mid: 456, face: 'a' });
    await new Promise(setImmediate);
    assert.deepEqual(seeds, [[]]);
    hung.resolve([track('late')]);
    await h.context.loadLibrary({ force: true });
    assert.deepEqual(seeds, [[], []]);
  });

  test(`${file}: reconnect retries a failed in-flight page once while home stays visible`, async () => {
    const h = harness(file), offline = deferred(), pages = [];
    h.api.recommendMusic = async page => {
      pages.push(page);
      if (page === 1) return offline.promise;
      if (page === 3) throw new Error('offline');
      return [track('page' + page)];
    };
    await h.context.loadLibrary();
    const pending = h.context.loadMoreRecommendations();
    const reconnect = h.context.refreshVisibleAuth({ type: 'online' });
    await new Promise(setImmediate);
    offline.reject(new Error('offline'));
    await Promise.all([pending, reconnect]);
    await h.context.refreshVisibleAuth({ type: 'online' });
    assert.deepEqual(pages, [0, 1, 2]);
    assert.deepEqual(Array.from(h.context.state.recommendations, t => t.bvid), ['page0', 'page2']);
    await h.context.loadMoreRecommendations();
    h.body.dataset.view = 'radio';
    await h.context.refreshVisibleAuth({ type: 'online' });
    assert.deepEqual(pages, [0, 1, 2, 3], 'no background retry on a different view');
    h.body.dataset.view = 'library';
    const auth = deferred();
    h.context.ensureAuth = () => auth.promise;
    const stale = h.context.refreshVisibleAuth({ type: 'online' });
    h.context.dataNsRevision++;
    auth.resolve();
    await stale;
    assert.deepEqual(pages, [0, 1, 2, 3], 'a stale reconnect cannot load pages for another account');
  });

  test(`${file}: signed-in empty feed is retryable, advances its cursor and never uses chart videos or seeds`, async () => {
    const h = harness(file), requests = [];
    h.bindScroll();
    h.context.likes = [track('liked')];
    h.api.recommendMusic = async (page, _count, _mode, opts) => {
      requests.push({ page, seeds: [...opts.seedBvids] });
      opts.onPageAdvance(page + 2);
      if (!page) throw new Error('offline');
      return [track('page' + page)];
    };
    await h.context.loadLibrary();
    assert.equal(h.context.state.recommendations.length, 0);
    assert.equal(h.context.state.ranking[0].bvid, 'rank', 'the independent chart entry still works');
    const loader = h.node('recLoader');
    assert.equal(loader.classList.contains('retry'), true);
    assert.equal(loader.disabled, false);
    assert.equal(h.frames.length, 0, 'errors never trigger unbounded automatic retries');
    await loader.events.click();
    await h.context.loadMoreRecommendations();
    assert.deepEqual(requests, [
      { page: 0, seeds: ['liked'] },
      { page: 2, seeds: ['liked'] },
      { page: 4, seeds: ['page2', 'liked'] },
    ]);
    assert.deepEqual(Array.from(h.context.state.recommendations, t => t.bvid), ['page2', 'page4']);
    assert.equal(loader.classList.contains('retry'), false);
    assert.equal(h.metrics.my, 1);
  });

  test(`${file}: chart fallback is reserved for confirmed guests with an empty first page`, async () => {
    const h = harness(file);
    h.context.dataNs = '';
    h.context.authState = { isLogin: false, unverified: true };
    h.api.recommendMusic = async () => [];
    await h.context.loadLibrary();
    assert.equal(h.context.state.recommendations.length, 0);
    h.context.authState = { isLogin: false };
    await h.context.loadLibrary();
    assert.deepEqual(Array.from(h.context.state.recommendations, t => t.bvid), ['rank']);
    assert.match(h.node('recLoader').textContent, /当前显示音乐区热榜/);
    assert.equal(h.node('recLoader').classList.contains('loading'), false);
    h.api.recommendMusic = async () => [track('platform')];
    await h.context.loadMoreRecommendations();
    assert.equal(h.context.state.recommendations.length, 1, 'no mixed pagination after chart fallback');
    await h.context.loadLibrary({ force: true });
    assert.deepEqual(Array.from(h.context.state.recommendations, t => t.bvid), ['platform']);
  });

  test(`${file}: chart-labelled cards do not enter a normal feed or its pagination seeds`, async () => {
    const h = harness(file);
    h.api.recommendMusic = async (page, count, mode, opts) => {
      if (page) {
        assert.deepEqual([...opts.seedBvids], ['song']);
        return [track('more')];
      }
      const batch = [track('song'), { ...track('chart'), recommendationReason: '音乐热榜' }];
      opts.onBatch(batch);
      return batch;
    };
    await h.context.loadLibrary();
    await h.context.loadMoreRecommendations();
    assert.deepEqual(Array.from(h.context.state.recommendations, t => t.bvid), ['song', 'more']);
  });

  test(`${file}: login while the chart is pending prevents a late guest fallback`, async () => {
    const h = harness(file), gate = deferred();
    h.context.dataNs = '';
    h.context.authState = { isLogin: false };
    h.api.recommendMusic = async () => [];
    h.api.ranking = () => gate.promise;
    const pending = h.context.loadLibrary();
    await new Promise(setImmediate);
    h.context.authState = { isLogin: true, mid: 123 };
    h.context.dataNs = '123';
    gate.resolve([track('guest-chart')]);
    await pending;
    assert.equal(h.context.state.recommendations.length, 0);
    assert.equal(h.node('recLoader').classList.contains('retry'), true);
  });

  test(`${file}: fast startup login skips the duplicate guest feed while still rendering local cards`, async () => {
    const h = harness(file), auth = deferred();
    h.context.dataNs = '';
    h.context.authState = { isLogin: false, unverified: true };
    h.context.authRequest = auth.promise;
    const first = h.context.loadLibrary();
    assert.equal(h.metrics.my, 1);
    h.context.dataNs = '123';
    h.context.dataNsRevision++;
    h.context.authState = { isLogin: true, mid: 123 };
    auth.resolve(h.context.authState);
    await first;
    assert.equal(h.metrics.feed, 0);
    await h.context.loadLibrary({ force: true });
    assert.equal(h.metrics.feed, 1);
  });

  test(`${file}: reaching the end mid-request is rechecked, while duplicate pages stop and expose retry`, async () => {
    const h = harness(file), first = deferred(), profile = deferred(), pages = [];
    const view = h.node('.view-library');
    Object.assign(view, { scrollHeight: 700, clientHeight: 600, scrollTop: 100 });
    h.bindScroll();
    const firstRows = ['one', 'two', 'three', 'four'].map(track);
    h.context.recommendationProfiles.recommend = () => profile.promise;
    h.api.recommendMusic = async (page, _count, _mode, opts) => {
      pages.push(page);
      if (!page) { opts.onBatch(firstRows); await first.promise; }
      return page < 2 ? firstRows : [track('next')];
    };
    const loading = h.context.loadLibrary();
    await new Promise(setImmediate);
    view.events.wheel({ deltaY: 20 });
    h.frames.shift()();
    assert.deepEqual(pages, [0], 'cannot duplicate an active page');
    first.resolve();
    await loading;
    h.frames.shift()();
    await new Promise(setImmediate);
    assert.deepEqual(pages, [0, 1], 'no extra scroll event or completion of profile search needed');
    assert.equal(h.frames.length, 0, 'no more automatic pages without new cards');
    assert.equal(h.node('recLoader').classList.contains('retry'), true);
    assert.equal(h.metrics.rec, 1, 'streamed and duplicated rows render once');
    view.events.wheel({ deltaY: 20 });
    h.frames.shift()();
    assert.deepEqual(pages, [0, 1], 'inertia cannot flood retries');
    await h.node('recLoader').events.click();
    assert.deepEqual(pages, [0, 1, 2]);
    assert.equal(h.context.state.recommendations.at(-1).bvid, 'next');
    assert.equal(view.scrollTop, 100);
    profile.resolve([]);
  });

  test(`${file}: selected recommendation scope applies to initial and subsequent platform pages`, async () => {
    const h = harness(file), modes = [];
    h.api.recommendMusic = async (_page, _limit, mode) => { modes.push(mode); return [track('BV' + modes.length)]; };
    h.context.settings.recommendMode = 'all';
    await h.context.loadLibrary();
    await h.context.loadMoreRecommendations();
    h.context.settings.recommendMode = 'music';
    await h.context.loadLibrary({ force: true });
    assert.deepEqual(modes, ['all', 'all', 'music']);
    assert.deepEqual(Array.from(h.context.state.recommendations, (t) => t.bvid), ['BV3']);
  });

  test(`${file}: strict custom pages stream without rebuilding cards and ignore stale callbacks`, async () => {
    const h = harness(file), started = deferred(), remaining = deferred();
    let publish;
    h.context.recommendationProfiles.isStrict = async () => true;
    h.context.recommendationProfiles.recommend = async (_page, _exclude, onBatch) => {
      publish = onBatch;
      onBatch([track('BVfirst')]); started.resolve();
      await remaining.promise;
      onBatch([track('BVsecond')]);
      return [track('BVfirst'), track('BVsecond')];
    };
    const pending = h.context.loadLibrary();
    await started.promise;
    assert.deepEqual(Array.from(h.context.state.recommendations, (t) => t.bvid), ['BVfirst']);
    h.node('.view-library').scrollTop = 300;
    remaining.resolve(); await pending;
    assert.deepEqual(Array.from(h.context.state.recommendations, (t) => t.bvid), ['BVfirst', 'BVsecond']);
    assert.equal(h.metrics.rec, 2, 'final completion must not rebuild already streamed cards');
    assert.equal(h.node('.view-library').scrollTop, 300);
    const oldPublish = publish;
    h.context.recommendationProfiles.recommend = async () => [track('BVnewProfile')];
    await h.context.loadLibrary({ force: true });
    oldPublish([track('BVstale')]);
    assert.deepEqual(Array.from(h.context.state.recommendations, (t) => t.bvid), ['BVnewProfile']);
  });

  test(`${file}: strict custom profiles never display platform or ranking fallback, including empty pages`, async () => {
    const h = harness(file), gate = deferred();
    h.context.recommendationProfiles.isStrict = () => gate.promise;
    h.context.recommendationProfiles.recommend = async () => [track('BVmatching')];
    const loading = h.context.loadLibrary();
    assert.equal(h.metrics.feed, 0); assert.equal(h.metrics.ranking, 0);
    gate.resolve(true); await loading;
    assert.deepEqual(Array.from(h.context.state.recommendations, (t) => t.bvid), ['BVmatching']);
    h.context.recommendationProfiles.recommend = async () => [];
    await h.context.loadMoreRecommendations();
    assert.equal(h.context.state.recommendations.length, 1);
    await h.context.loadLibrary({ force: true });
    assert.equal(h.context.state.recommendations.length, 0);
    assert.match(h.node('recLoader').textContent, /继续查找/);
    assert.equal(h.metrics.feed, 0); assert.equal(h.metrics.ranking, 0);
    h.context.recommendationProfiles.recommend = async () => { throw new Error('推荐请求暂时被 B 站限制'); };
    await h.context.loadLibrary({ force: true });
    assert.match(file.startsWith('web') ? h.node('grid-rec').textContent : h.node('grid-rec').innerHTML, /B 站限制/);
    h.context.recommendationProfiles.recommend = async () => [];
    h.context.recommendationProfiles.isStrict = async () => false;
    await h.context.loadLibrary({ force: true });
    assert.equal(h.metrics.feed, 1);
  });
  test(`${file}: returning after 60 seconds keeps local cards and appended recommendations`, async () => {
    const h = harness(file);
    await h.context.loadLibrary();
    h.api.recommendMusic = async () => { h.metrics.feed++; return [track('second')]; };
    await h.context.loadMoreRecommendations();
    const retained = h.context.state.recommendations;
    const before = { ...h.metrics };
    h.clock.now += 3600000;
    for (const view of ['playlist', 'fav', 'radio', 'search', 'up', 'playing']) {
      h.body.dataset.view = view;
      h.context.go('library');
      await h.context.loadLibrary();
    }
    assert.equal(h.context.state.recommendations, retained);
    assert.equal(retained.length, 2);
    for (const key of ['my', 'rec', 'ranking', 'feed']) assert.equal(h.metrics[key], before[key]);
  });

  test(`${file}: repeated navigation shares the pending initial request`, async () => {
    const h = harness(file);
    const wait = deferred();
    h.api.recommendMusic = () => { h.metrics.feed++; return wait.promise; };
    const first = h.context.loadLibrary();
    const again = h.context.loadLibrary();
    await new Promise(setImmediate);
    assert.equal(h.metrics.my, 1);
    assert.equal(h.metrics.feed, 1);
    wait.resolve([track('first')]);
    await Promise.all([first, again]);
    assert.equal(h.metrics.rec, 1, 'completion does not rebuild already displayed cards');
  });

  test(`${file}: network retries do not rebuild the local playlist grid`, async () => {
    const h = harness(file);
    h.api.ranking = h.api.recommendMusic = async () => { throw new Error('offline'); };
    await h.context.loadLibrary();
    await h.context.loadLibrary();
    assert.equal(h.metrics.my, 1);
    h.api.recommendMusic = async () => [track('recovered')];
    await h.context.loadLibrary();
    assert.equal(h.context.state.recommendations[0].bvid, 'recovered');
    assert.equal(h.metrics.my, 1);
  });

  test(`${file}: switching account invalidates cached and pending recommendations`, async () => {
    const h = harness(file);
    await h.context.loadLibrary();
    const old = deferred();
    h.api.recommendMusic = () => old.promise;
    const previousAccount = h.context.loadMoreRecommendations();
    await new Promise(setImmediate);
    const current = deferred();
    h.api.recommendMusic = () => current.promise;
    const newAccount = h.context.loadLibrary({ force: true });
    old.reject(new Error('old account request failed'));
    await previousAccount;
    assert.equal(h.node('recLoader').textContent, '正在准备推荐流…');
    current.resolve([track('new-account')]);
    await newAccount;
    assert.deepEqual(Array.from(h.context.state.recommendations, (t) => t.bvid), ['new-account']);
    assert.equal(h.metrics.my, 2);
  });

  test(`${file}: a superseded initial load cannot overwrite the new account`, async () => {
    const h = harness(file);
    const old = deferred();
    h.api.recommendMusic = () => old.promise;
    const first = h.context.loadLibrary();
    await new Promise(setImmediate);
    h.api.recommendMusic = async () => [track('new-account')];
    await h.context.loadLibrary({ force: true });
    old.resolve([track('old-account')]);
    await first;
    assert.equal(h.context.state.recommendations[0].bvid, 'new-account');
    assert.equal(h.metrics.rec, 1, 'stale results never repaint the grid');
  });

  test(`${file}: returning preserves homepage scroll and skips loading-style transitions`, () => {
    const h = harness(file);
    const library = h.node('.view-library');
    library.scrollTop = 742;
    h.context.go('playlist');
    // 模拟隐藏视图不再保有可读 scrollTop；返回时必须用离开前记录的值。
    library.scrollTop = 0;
    h.context.go('library');
    assert.equal(library.scrollTop, 742);
    assert.equal(h.metrics.transitions, 2); // 两次真实 DOM 过渡都立即提交目标页。
    assert.equal(h.metrics.skipped, 1);
    assert.equal(library.classList.contains('view-entering'), false);
    h.context.go('library');
    assert.equal(library.scrollTop, 742);
  });

  test(`${file}: an interrupted transition cannot navigate away again after returning`, () => {
    const h = harness(file);
    h.node('.view-library').scrollTop = 600;
    h.context.go('playlist');
    h.context.go('library');
    h.animationCompletions[0](); // 旧动画稍后完成也不能重新提交页面。
    assert.equal(h.body.dataset.view, 'library');
    assert.equal(h.node('.view-library').scrollTop, 600);
  });

  test(`${file}: changing likes updates the local card without reloading recommendations`, async () => {
    const h = harness(file);
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const start = source.indexOf('function toggleLike(');
    const end = source.indexOf('// 收藏数变化后刷新相关 UI', start);
    vm.runInContext(`
      let likes = [];
      const trackKey = (t) => t.bvid;
      const trackCopy = (t) => ({ ...t });
      const isLiked = (t) => likes.some((l) => l.bvid === t.bvid);
      const saveLikes = () => {};
      const toast = () => {};
      ${source.slice(start, end)}
    `, h.context);
    await h.context.loadLibrary();
    h.context.toggleLike(track('liked'));
    assert.equal(vm.runInContext('likes.length', h.context), 1);
    assert.equal(h.metrics.my, 2);
    h.context.toggleLike(track('liked'));
    assert.equal(vm.runInContext('likes.length', h.context), 0);
    assert.equal(h.metrics.my, 3);
    await h.context.loadLibrary();
    assert.equal(h.metrics.my, 3);
    assert.equal(h.metrics.feed, 1);
  });
}

test('desktop renders the feed before ranking and appends late profile matches in place', async () => {
  const h = harness('web/src/legacy/controller.js');
  const ranking = deferred(), profile = deferred();
  h.api.ranking = () => ranking.promise;
  h.api.recommendMusic = async () => ['first', 'second', 'third', 'fourth'].map(track);
  h.context.recommendationProfiles.recommend = () => profile.promise;
  const pending = h.context.loadLibrary();
  await new Promise(setImmediate);
  const feed = h.context.state.recommendations;
  assert.deepEqual(Array.from(feed, t => t.bvid), ['first', 'second', 'third', 'fourth']);
  assert.equal(h.metrics.rec, 1);
  h.node('.view-library').scrollTop = 350;
  profile.resolve([track('first'), track('profile')]);
  await pending;
  assert.equal(h.context.state.recommendations, feed);
  assert.deepEqual(Array.from(feed, t => t.bvid), ['first', 'second', 'third', 'fourth', 'profile']);
  assert.equal(h.node('.view-library').scrollTop, 350);
  ranking.resolve([track('rank')]);
  await new Promise(setImmediate);
  assert.deepEqual(Array.from(h.context.state.ranking, t => t.bvid), ['rank']);
  assert.equal(h.metrics.rec, 2);
});

test('switching between desktop browsing pages leaves the media mode alone', () => {
  const h = harness('web/src/legacy/controller.js');
  h.context.go('fav');
  h.context.go('playlist');
  h.context.go('search');
  assert.equal(h.metrics.playingResets, 0);
  h.context.go('playing');
  h.context.go('library');
  h.context.window.BiuPlayerSheetMotion.cancel();
  assert.equal(h.metrics.playingResets, 1);
});
