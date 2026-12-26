const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const mobile = path.resolve(__dirname, '../mobile-rn');
const dependency = name => require(require.resolve(name, { paths: [mobile] }));
const React = dependency('react'), { act, create } = dependency('react-test-renderer');
global.IS_REACT_ACT_ENVIRONMENT = true;

function modules(window) {
  const loaded = new Map(), root = path.resolve(__dirname, '../web/src');
  function load(file) {
    file = path.resolve(root, file);
    if (loaded.has(file)) return loaded.get(file).exports;
    const module = { exports: {} }; loaded.set(file, module);
    const { code } = dependency('@babel/core').transformSync(fs.readFileSync(file, 'utf8'), {
      filename: file, configFile: false, babelrc: false,
      plugins: [dependency('@babel/plugin-transform-react-jsx'), dependency('@babel/plugin-transform-modules-commonjs')],
    });
    const requireModule = name => {
      if (name === 'react') return React;
      if (name.endsWith('trackSource.js')) return { useTrackSource: track => { window.rendered?.push(track.bvid); return track; } };
      if (name.includes('renderer/')) return {};
      return load(path.relative(root, path.resolve(path.dirname(file), name)));
    };
    new Function('require', 'module', 'exports', 'window', code)(requireModule, module, module.exports, window);
    return module.exports;
  }
  return load;
}

test('closed queue retains its rendered snapshot but does not process track updates until reopened', async () => {
  const rendered = [], plays = [];
  const window = { rendered, bili: {}, biuActions: { playIndex: i => plays.push(i) }, coverSVG: () => '<svg></svg>' };
  const load = modules(window), { publish } = load('store.js'), { QueueList } = load('views/QueueList.jsx');
  const tracks = Array.from({ length: 5 }, (_, i) => ({ bvid: 'BV' + i, title: '旧歌 ' + i }));
  let tree;
  await act(async () => { publish('queue', { tracks, qi: 0 }); tree = create(React.createElement(QueueList)); });
  assert.equal(rendered.length, 0, 'startup does not mount hidden queue tracks');
  await act(async () => publish('panel', 'queue'));
  assert.equal(rendered.length, 5);
  await act(async () => publish('panel', null));
  const afterClose = rendered.length;
  const next = [{ bvid: 'BVnew', title: '新队列' }];
  await act(async () => { for (let i = 0; i < 10; i++) publish('queue', { tracks: next, qi: 0 }); });
  assert.equal(rendered.length, afterClose, 'hidden updates perform no row work');
  assert.match(JSON.stringify(tree.toJSON()), /旧歌/);
  await act(async () => publish('panel', 'queue'));
  assert.match(JSON.stringify(tree.toJSON()), /新队列/);
  assert.doesNotMatch(JSON.stringify(tree.toJSON()), /旧歌/);
  tree.root.findByProps({ className: 'qrow on' }).props.onClick();
  assert.deepEqual(plays, [0]);
  await act(async () => tree.unmount());
});

test('paused slice subscriptions refresh on activation and never expose the previous key', async () => {
  const load = modules({}), { publish, useSlice } = load('store.js');
  let active = true, slice = 'a', renders = 0, value, tree;
  function Probe() { renders++; value = useSlice(slice, active); return null; }
  const render = () => React.createElement(Probe);
  await act(async () => { publish('a', 'one'); tree = create(render()); });
  assert.equal(value, 'one');
  active = false; await act(async () => tree.update(render()));
  const before = renders;
  await act(async () => publish('a', 'two'));
  assert.equal(renders, before); assert.equal(value, 'one');
  slice = 'b'; await act(async () => tree.update(render())); assert.equal(value, undefined);
  publish('b', 'other'); active = true; await act(async () => tree.update(render()));
  assert.equal(value, 'other');
  await act(async () => tree.unmount());
});

test('switching desktop pages reuses rendered playlist cards until their own data changes', async () => {
  let coverRenders = 0, tree;
  const window = { biuActions: {}, coverSVG() { coverRenders++; return '<svg></svg>'; } };
  const load = modules(window), { publish } = load('store.js');
  const { GridMy } = load('views/LibraryGrids.jsx');
  const playlists = Array.from({ length: 60 }, (_, i) => ({ id: i + 1, title: '歌单' + i, count: i, seed: i + 20 }));
  await act(async () => {
    publish('lib.my', { playlists, likesCount: 1 });
    tree = create(React.createElement(GridMy));
  });
  const firstRender = coverRenders;
  assert.ok(firstRender >= playlists.length);
  for (const page of ['fav', 'radio', 'search', 'library', 'playlist']) {
    await act(async () => publish('view', page));
  }
  assert.equal(coverRenders, firstRender, 'navigation alone must never rebuild the covers');
  await act(async () => {
    for (let i = 2; i < 10; i++) publish('lib.my', { playlists, likesCount: i });
  });
  assert.equal(coverRenders, firstRender, 'hidden updates are deferred');
  await act(async () => publish('view', 'library'));
  assert.equal(coverRenders, firstRender, 'returning updates only the likes counter');
  assert.equal(tree.root.findByProps({ id: 'gcardLike' }).props.meta, '9 首歌曲');
  await act(async () => tree.unmount());
});

test('playlist snapshots track edits and card actions resolve the latest object and index', async () => {
  const opened = [], deleted = [], counter = {};
  const window = { biuActions: {}, coverSVG: (seed) => `<svg id="${seed}"></svg>` };
  const load = modules(window), { publish, peek } = load('store.js');
  const { GridMy } = load('views/LibraryGrids.jsx');
  const source = fs.readFileSync(path.resolve(__dirname, '../web/src/legacy/controller.js'), 'utf8');
  const ctx = vm.createContext({
    publish, peek, $: () => counter, likes: [],
    customPlaylists: [
      { id: 1, title: 'One', tracks: [] },
      { id: 2, title: 'Two', tracks: [{ pic: 'a' }, { pic: 'b' }] },
    ],
    openPlaylist: (pl) => opened.push(pl),
    openPlDialog: (mode, index) => deleted.push([mode, index]),
  });
  vm.runInContext(source.slice(source.indexOf('function customPlaylistDetail('),
    source.indexOf('/* ---------- 歌单库 ---------- */')), ctx);
  window.biuActions.activateCustomPlaylist = ctx.activateCustomPlaylist;
  const redraw = () => act(async () => ctx.renderMyPlaylists());
  let tree;
  await act(async () => { ctx.renderMyPlaylists(); tree = create(React.createElement(GridMy)); });
  const card = i => tree.root.findByProps({ 'data-cpi': i });
  const remove = el => el.findByProps({ className: 'pl-del' }).props.onClick({ stopPropagation() {} });
  const original = peek('lib.my').playlists;
  assert.equal(counter.textContent, '4 个');
  ctx.likes.push({ bvid: 'BV1' });
  await redraw();
  assert.equal(peek('lib.my').playlists, original);
  const pl = ctx.customPlaylists[1];
  pl.title = 'Renamed';
  pl.tracks.reverse();
  await redraw();
  assert.equal(peek('lib.my').playlists[0], original[0]);
  assert.equal(card(1).findByType('h4').props.children, 'Renamed');
  assert.equal(card(1).findByType('img').props.src, 'b');
  pl.cover = 'custom';
  pl.tracks.pop();
  await redraw();
  const image = card(1).findByType('img').props;
  assert.equal(image.src, 'custom');
  assert.equal(image.loading, 'lazy');
  assert.equal(image.decoding, 'async');
  assert.equal(card(1).findByType('p').props.children, '1 首歌曲');
  const before = peek('lib.my');
  ctx.customPlaylists[1] = { ...pl, desc: 'synced', tracks: [{ pic: 'new' }] };
  await redraw();
  assert.equal(peek('lib.my'), before, 'a sync with unchanged card details can reuse the rendered snapshot');
  card(1).props.onClick();
  assert.equal(opened[0].desc, 'synced');
  assert.equal(opened[0].tracks[0].pic, 'new');
  const obsolete = card(0).props.onClick;
  ctx.customPlaylists.shift();
  remove(card(1));
  assert.deepEqual(deleted, [['delete', 0]], 'an action before commit resolves the new index');
  await redraw();
  assert.equal(counter.textContent, '3 个');
  assert.equal(card(0).findByType('h4').props.children, 'Renamed');
  obsolete();
  assert.equal(opened.length, 1, 'a stale click cannot open another playlist');
  await act(async () => tree.unmount());
});

test('settings editor and status subscriptions are active only while the settings panel is open', async () => {
  const calls = { profile: 0, profileStops: 0, updates: 0, updateStops: 0, cloud: [] };
  const window = {
    biuActions: {},
    biuProfiles: { mount: () => { calls.profile++; return () => calls.profileStops++; } },
    BiuAppUpdates: { mount: () => { calls.updates++; return () => calls.updateStops++; } },
    BiuVideoCloud: { mount: (_host, options) => {
      assert.equal(options.active, false);
      const cleanup = () => calls.cloud.push('disposed'); cleanup.setActive = state => calls.cloud.push(state); return cleanup;
    } },
  };
  const load = modules(window), { publish } = load('store.js'), { SettingsModal } = load('views/SettingsView.jsx');
  let tree;
  await act(async () => { tree = create(React.createElement(SettingsModal), { createNodeMock: () => ({}) }); });
  assert.equal(calls.profile, 0); assert.equal(calls.updates, 0);
  await act(async () => { publish('auth', { mid: 123, isLogin: true }); publish('panel', 'settings'); });
  assert.equal(calls.profile, 1); assert.equal(calls.updates, 1); assert.equal(calls.cloud.at(-1), true);
  assert.match(JSON.stringify(tree.toJSON()), /UID 123/);
  await act(async () => publish('panel', null));
  assert.equal(calls.profileStops, 1); assert.equal(calls.updateStops, 1); assert.equal(calls.cloud.at(-1), false);
  await act(async () => { for (let i = 0; i < 20; i++) publish('auth', { mid: 456, isLogin: true }); });
  assert.equal(calls.profile, 1); assert.match(JSON.stringify(tree.toJSON()), /UID 123/);
  await act(async () => publish('panel', 'settings'));
  assert.equal(calls.profile, 2); assert.match(JSON.stringify(tree.toJSON()), /UID 456/);
  await act(async () => tree.unmount()); assert.equal(calls.cloud.at(-1), 'disposed');
});

function cloudHost() {
  const calls = { textWrites: 0, plays: 0, pauses: 0, loads: 0, previews: [], observers: [] };
  const nodes = new Map(), listeners = new Map();
  const node = name => {
    if (nodes.has(name)) return nodes.get(name);
    const attrs = new Map(); let text = '';
    const item = { dataset: {}, hidden: false, disabled: false, scrollTop: 0, scrollHeight: 100,
      set textContent(value) { calls.textWrites++; text = value; }, get textContent() { return text; },
      classList: { toggle() {} }, setAttribute: (key, value) => attrs.set(key, value),
      hasAttribute: key => attrs.has(key), removeAttribute: key => attrs.delete(key),
      set src(value) { attrs.set('src', value); }, get src() { return attrs.get('src'); },
      querySelectorAll: () => [3, 6, 12, 24].map(hours => ({ ...node('hour' + hours), dataset: { hours } })),
      pause() { calls.pauses++; }, load() { calls.loads++; }, play() { calls.plays++; return Promise.resolve(); },
    };
    nodes.set(name, item); return item;
  };
  const host = { querySelector: selector => node(selector.match(/"([^"]+)"/)[1]),
    querySelectorAll: () => [], replaceChildren() {} };
  const document = { hidden: false, addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name) };
  let statusListener;
  const initial = { scope: '123', signedIn: true, enabled: true, bvid: 'BVcloud', logs: [], decoded: 'verified', preview: 'https://cdn.bilivideo.com/a' };
  const window = { bili: {
    videoCloudStatus: async () => initial,
    onVideoCloudStatus: fn => { statusListener = fn; return () => { statusListener = null; }; },
    videoCloudPreview: () => new Promise(resolve => calls.previews.push(resolve)),
  } };
  class IntersectionObserver {
    constructor(fn) { this.callback = fn; calls.observers.push(this); } observe() {} disconnect() { this.stopped = true; }
  }
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../renderer/video-cloud-settings.js'), 'utf8'), { window, document, Intl, Date, IntersectionObserver });
  return { calls, nodes, document, listeners, host, initial, window, push: state => statusListener(state), hasListener: () => !!statusListener };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('cloud status rendering and preview decoding pause when settings are hidden or the preview is outside the viewport', async () => {
  const h = cloudHost(), cleanup = h.window.BiuVideoCloud.mount(h.host, { active: false });
  await settle(); assert.equal(h.calls.textWrites, 0); assert.equal(h.calls.plays, 0);
  h.calls.observers[0].callback([{ isIntersecting: true }]);
  assert.equal(h.calls.plays, 0);
  cleanup.setActive(true); assert.equal(h.calls.plays, 1);
  cleanup.setActive(false); assert.equal(h.nodes.get('video').hasAttribute('src'), false);
  const writes = h.calls.textWrites;
  for (let i = 0; i < 30; i++) h.push({ ...h.initial, logs: [{ at: Date.now(), message: '后台解码 ' + i }] });
  assert.equal(h.calls.textWrites, writes); assert.equal(h.calls.plays, 1);
  cleanup.setActive(true); assert.equal(h.calls.plays, 2);
  h.calls.observers[0].callback([{ isIntersecting: false }]); assert.equal(h.nodes.get('video').hasAttribute('src'), false);
  h.calls.observers[0].callback([{ isIntersecting: true }]); assert.equal(h.calls.plays, 3);
  h.document.hidden = true; h.listeners.get('visibilitychange')();
  assert.equal(h.nodes.get('video').hasAttribute('src'), false);
  h.document.hidden = false; h.listeners.get('visibilitychange')(); assert.equal(h.calls.plays, 4);
  cleanup(); assert.equal(h.hasListener(), false); assert.equal(h.listeners.size, 0);
  assert.equal(h.calls.observers[0].stopped, true);
});

test('an old cloud preview request cannot start after closing and reopening the same settings account', async () => {
  const h = cloudHost(), cleanup = h.window.BiuVideoCloud.mount(h.host, { active: false });
  await settle();
  h.push({ ...h.initial, preview: '' });
  h.calls.observers[0].callback([{ isIntersecting: true }]);
  cleanup.setActive(true); assert.equal(h.calls.previews.length, 1);
  cleanup.setActive(false); cleanup.setActive(true); assert.equal(h.calls.previews.length, 2);
  h.calls.previews[0]('https://cdn.bilivideo.com/stale'); await settle(); assert.equal(h.calls.plays, 0);
  h.calls.previews[1]('https://cdn.bilivideo.com/current'); await settle(); assert.equal(h.calls.plays, 1);
  assert.match(h.nodes.get('video').src, /current/);
  cleanup();
});

test('controller panel changes publish matching visibility after changing body classes', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../web/src/legacy/controller.js'), 'utf8');
  const classes = new Set(), values = new Map(), publications = [];
  const context = vm.createContext({ document: { body: { classList: {
    add: value => classes.add(value), remove: (...names) => names.forEach(value => classes.delete(value)),
  } } }, peek: key => values.get(key), publish: (key, value) => {
    if (value) assert.ok(classes.has('panel-' + value));
    else assert.equal(classes.size, 0);
    values.set(key, value); publications.push(value);
  } });
  const start = source.indexOf('function openPanel('), end = source.indexOf('/* ---------- 全局状态', start);
  vm.runInContext(source.slice(start, end), context);
  context.openPanel('queue'); context.openPanel('queue');
  assert.deepEqual([...classes], ['panel-queue']); assert.deepEqual(publications, ['queue']);
  context.openPanel('settings'); assert.deepEqual([...classes], ['panel-settings']);
  context.closePanel(); assert.equal(values.get('panel'), null);
  context.openPanel('other'); assert.equal(values.get('panel'), null);
});

test('appending recommendation batches leaves prior cards intact and clicking them uses the entire updated queue', async () => {
  const covers = [], played = [];
  const window = { coverSVG(seed) { covers.push(seed); return '<svg></svg>'; },
    biuActions: { setQueue(tracks, _name, index) { played.push([tracks.length, index]); } } };
  const load = modules(window), { publish, peek } = load('store.js');
  const { GridRec } = load('views/LibraryGrids.jsx');
  const source = fs.readFileSync(path.resolve(__dirname, '../web/src/legacy/controller.js'), 'utf8');
  const start = source.indexOf('function renderRecommendationCards(');
  const end = source.indexOf('const recommendationFeed =', start);
  const state = { recommendations: [] };
  const append = vm.runInNewContext(source.slice(start, end) + '\nrenderRecommendationCards', { state, publish, peek });
  let tree;
  const page = (first) => Array.from({ length: 20 }, (_, i) =>
    ({ bvid: 'BV' + (i + first), title: '推荐' + (i + first), seed: i + first }));
  await act(async () => {
    state.recommendations.push(...page(1));
    append(0);
    tree = create(React.createElement(GridRec));
  });
  const firstBatch = peek('lib.rec').batches[0];
  const firstCard = tree.root.findByProps({ 'data-ri': 0 });
  assert.equal(covers.length, 20);
  await act(async () => { state.recommendations.push(...page(21)); append(20); });
  assert.equal(peek('lib.rec').batches[0], firstBatch);
  assert.equal(covers.length, 40);
  assert.equal(tree.root.findByProps({ 'data-ri': 0 }), firstCard);
  firstCard.props.onClick();
  tree.root.findByProps({ 'data-ri': 32 }).props.onClick();
  assert.deepEqual(played, [[40, 0], [40, 32]]);
  await act(async () => tree.unmount());
});
