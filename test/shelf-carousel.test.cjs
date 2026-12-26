const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function node(id = '') {
  const classes = new Set();
  return {
    id, style: {}, dataset: {}, attrs: {}, events: {}, children: [], clientWidth: 1088,
    classList: {
      add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c),
      toggle(c, on) { if (on) classes.add(c); else classes.delete(c); },
    },
    setAttribute(k, v) { this.attrs[k] = v; },
    getAttribute(k) { return k === 'src' ? this.src : this.attrs[k]; },
    addEventListener(k, fn) { (this.events[k] ||= []).push(fn); },
    emit(k, event = {}) { for (const fn of this.events[k] || []) fn({ type: k, target: this, ...event }); },
    prepend(child) { child.parent = this; this.children.unshift(child); },
    replaceWith(child) {
      const parent = this.parent;
      child.parent = parent;
      parent.children.splice(parent.children.indexOf(this), 1, child);
    },
    querySelector() { return this.children.find((n) => n.id === 'art'); },
    querySelectorAll() { return this.children; },
  };
}

function harness(file) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const shelf = node('shelf');
  const nodes = new Map(['shelfTitle', 'shelfMeta'].map((id) => [id, node(id)]));
  for (const id of ['cardLike', 'cardDaily', 'cardMusicLibrary', 'cardRank', 'cardHistory']) {
    const card = node(id), cover = node('cover');
    cover.prepend(node('capsule'));
    cover.prepend(node('art'));
    card.querySelector = () => cover;
    shelf.children.push(card);
    nodes.set(id, card);
  }
  const images = [], window = node('window');
  window.devicePixelRatio = 2;
  window.BiuDaily = { current: () => null };
  let captured;
  shelf.setPointerCapture = id => { captured = id; };
  shelf.hasPointerCapture = id => id === captured;
  shelf.releasePointerCapture = () => { captured = null; };
  const ctx = vm.createContext({
    document: { querySelector: () => shelf }, window,
    $: (id) => nodes.get(id), likes: [], playHistory: [], state: { ranking: [] },
    recommendationProfiles: { manager: () => ({ getSnapshot: () => ({}) }) }, musicLibraryTracks: () => [],
    activateShelfCard() {}, performance: { now: () => 0 }, setTimeout() {}, clearTimeout() {},
    Image: function () {
      const img = node('art');
      img.decode = () => Promise.resolve();
      images.push(img);
      return img;
    },
  });
  const start = source.indexOf('function initShelfCarousel()');
  const end = source.indexOf('function openPanel(', start);
  vm.runInContext(source.slice(start, end), ctx);
  return { ctx, shelf, nodes, images, window };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

for (const file of ['renderer/app.js', 'web/src/legacy/controller.js']) {
  test(`${file}: diagonal vertical wheel gestures keep native page scrolling`, () => {
    const h = harness(file);
    h.ctx.initShelfCarousel();
    let prevented = false;
    h.shelf.emit('wheel', { deltaX: 5, deltaY: 90, shiftKey: false,
      preventDefault() { prevented = true; } });
    assert.equal(prevented, false);
    assert.equal(h.nodes.get('cardLike').getAttribute('aria-current'), 'true');
  });

  test(`${file}: deliberate horizontal and Shift-wheel gestures still change cards`, () => {
    for (const delta of [{ deltaX: 90, deltaY: 5 }, { deltaX: 0, deltaY: 90, shiftKey: true }]) {
      const h = harness(file);
      h.ctx.initShelfCarousel();
      let prevented = false;
      h.shelf.emit('wheel', { ...delta, preventDefault() { prevented = true; } });
      assert.equal(prevented, true);
      assert.equal(h.nodes.get('cardDaily').getAttribute('aria-current'), 'true');
    }
  });

  test(`${file}: trackpad inertia stays on one card but a reversal or new gesture is immediate`, () => {
    const h = harness(file);
    h.ctx.initShelfCarousel();
    const move = (time, deltaX) => {
      h.ctx.performance.now = () => time;
      h.shelf.emit('wheel', { deltaX, deltaY: 1, preventDefault() {} });
      return h.shelf.dataset.activeCard;
    };
    assert.equal(move(0, 100), 'cardDaily');
    for (let t = 50; t <= 500; t += 50) assert.equal(move(t, 12), 'cardDaily');
    assert.equal(move(510, -70), 'cardLike');
    assert.equal(move(530, 80), 'cardDaily');
    assert.equal(move(700, 80), 'cardMusicLibrary');
  });

  test(`${file}: a new swipe during momentum works even if the event loop delivers both swipes at once`, () => {
    const h = harness(file), holds = [];
    h.window.BiuPlayerSheetMotion = { hold: ms => holds.push(ms) };
    h.ctx.recommendationProfiles.manager = () => assert.fail('do not initialize a profile inside a wheel event');
    h.ctx.musicLibraryTracks = () => assert.fail('do not rebuild the library inside a wheel event');
    h.ctx.initShelfCarousel();
    const wheel = (timeStamp, deltaX) => {
      let stopped = false;
      h.shelf.emit('wheel', { timeStamp, deltaX, deltaY: 0.3,
        preventDefault() {}, stopPropagation() { stopped = true; } });
      assert.equal(stopped, true, 'consumed events never trigger outer feed measurements');
      return h.shelf.dataset.activeCard;
    };
    assert.equal(wheel(0, 1.5), 'cardLike');
    assert.equal(wheel(10, 2.5), 'cardDaily', 'sub-threshold horizontal deltas accumulate');
    for (const [t, x] of [[30, 45], [50, 26], [90, 14], [140, 7], [170, 3]]) {
      assert.equal(wheel(t, x), 'cardDaily');
    }
    assert.equal(wheel(195, 40), 'cardMusicLibrary', 'a renewed impulse is not part of the previous tail');
    assert.equal(wheel(340, 25), 'cardRank', 'the original input gap wins over dispatch timing');
    assert.deepEqual(holds, [340, 340, 340]);
  });

  test(`${file}: lost capture, blur and pointer cancellation always unlock the shelf without opening a card`, () => {
    for (const interruption of ['lostpointercapture', 'blur', 'pointercancel']) {
      const h = harness(file), cancelled = [];
      h.ctx.requestAnimationFrame = () => 123;
      h.ctx.cancelAnimationFrame = id => cancelled.push(id);
      h.ctx.activateShelfCard = () => assert.fail('interrupted tap must not activate');
      h.ctx.initShelfCarousel();
      const start = { pointerId: 7, button: 0, clientX: 500, target: { closest: () => h.nodes.get('cardLike') } };
      h.shelf.emit('pointerdown', start);
      h.shelf.emit('pointermove', { pointerId: 7, clientX: 300 });
      assert.equal(h.shelf.classList.contains('dragging'), true);
      (interruption === 'blur' ? h.window : h.shelf).emit(interruption, { pointerId: 7 });
      assert.deepEqual(cancelled, [123]);
      assert.equal(h.shelf.classList.contains('dragging'), false);
      h.shelf.emit('pointerup', { pointerId: 7, clientX: 300 });
      h.shelf.emit('click', { ...start, preventDefault() {}, stopImmediatePropagation() {} });
      assert.equal(h.shelf.dataset.activeCard, 'cardLike');
      h.shelf.emit('wheel', { deltaX: 80, deltaY: 0, preventDefault() {} });
      assert.equal(h.shelf.dataset.activeCard, 'cardDaily');
    }
  });

  test(`${file}: quick flicks use release coordinates and interrupted motion resumes from its visible offset`, () => {
    const h = harness(file), holds = [], frames = [];
    let styleReads = 0, now = 0;
    h.window.BiuPlayerSheetMotion = { hold: ms => holds.push(ms) };
    h.ctx.performance.now = () => now;
    h.window.getComputedStyle = () => { styleReads++; return { transform: 'matrix(1,0,0,1,115,0)' }; };
    h.window.DOMMatrixReadOnly = class { m41 = 115; };
    h.ctx.requestAnimationFrame = fn => frames.push(fn);
    h.ctx.initShelfCarousel();
    const start = { pointerId: 1, button: 0, clientX: 500, target: { closest: () => h.nodes.get('cardLike') } };
    h.shelf.emit('pointerdown', start);
    h.shelf.emit('pointerup', { pointerId: 1, clientX: 420 });
    assert.equal(h.shelf.dataset.activeCard, 'cardDaily');
    now = 60;
    h.shelf.emit('pointerdown', start);
    assert.equal(h.shelf.classList.contains('dragging'), false, 'a tap alone must not snap the animation to its end');
    for (let x = 490; x >= 460; x--) h.shelf.emit('pointermove', { pointerId: 1, clientX: x });
    assert.equal(frames.length, 1);
    frames[0]();
    assert.match(h.nodes.get('cardDaily').style.transform, /translate3d\(75px,/);
    assert.equal(styleReads, 1, 'sample only once per interruption');
    now = 170;
    h.shelf.emit('pointermove', { pointerId: 1, clientX: 400 });
    frames[1]();
    h.shelf.emit('pointerup', { pointerId: 1, clientX: 400 });
    assert.equal(h.shelf.dataset.activeCard, 'cardMusicLibrary');
    assert.deepEqual(holds, [150, 340, 150, 150, 340]);
  });

  test(`${file}: keyboard selection keeps one focus point and never doubles as a playback shortcut`, () => {
    const h = harness(file), actions = [];
    h.ctx.activateShelfCard = card => actions.push(card.id);
    h.ctx.initShelfCarousel();
    h.ctx.document.activeElement = h.nodes.get('cardLike');
    for (const card of h.shelf.children) card.focus = options => {
      assert.equal(options.preventScroll, true);
      h.ctx.document.activeElement = card;
    };
    const press = (key, repeat = false) => {
      let prevented = false, stopped = false;
      h.ctx.document.activeElement.emit('keydown', { key, repeat,
        preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
      assert.ok(prevented && stopped);
      assert.deepEqual(h.shelf.children.filter(card => card.tabIndex === 0), [h.ctx.document.activeElement]);
    };
    press('ArrowRight');
    press(' ');
    press(' ', true);
    press('ArrowLeft');
    press('Enter');
    assert.deepEqual(actions, ['cardDaily', 'cardLike']);
  });

  test(`${file}: dragging batches work into one frame with no layout reads, filter passes or ARIA churn`, () => {
    const h = harness(file), frames = [];
    h.ctx.requestAnimationFrame = (fn) => frames.push(fn);
    h.shelf.setPointerCapture = () => {};
    h.shelf.hasPointerCapture = () => false;
    h.ctx.initShelfCarousel();
    const card = h.nodes.get('cardLike'), initial = card.style.transform;
    Object.defineProperty(h.shelf, 'clientWidth', { get() { assert.fail('drag cannot force layout'); } });
    const pointer = { pointerId: 1, clientX: 310, button: 0, target: { closest: () => card } };
    h.shelf.emit('pointerdown', pointer);
    for (let x = 300; x >= 110; x -= 10) h.shelf.emit('pointermove', { ...pointer, clientX: x });
    assert.equal(frames.length, 1);
    assert.equal(card.style.transform, initial);
    const setAttribute = card.setAttribute;
    card.setAttribute = () => assert.fail('dragging must not republish unchanged selection');
    frames[0]();
    card.setAttribute = setAttribute;
    assert.notEqual(card.style.transform, initial);
    assert.ok(h.shelf.children.every(item => !item.style.filter));
    h.shelf.emit('pointerup', { ...pointer, type: 'pointerup', clientX: 110 });
    assert.equal(h.shelf.dataset.activeCard, 'cardDaily');
  });

  test(`${file}: initialization positions cards without marking them as dragging`, () => {
    const h = harness(file);
    h.ctx.initShelfCarousel();
    assert.equal(h.shelf.classList.contains('positioning'), true);
    assert.equal(h.shelf.classList.contains('dragging'), false);
    const rank = h.nodes.get('cardRank');
    rank.emit('keydown', { key: 'Enter', preventDefault() {} });
    assert.equal(rank.getAttribute('aria-current'), 'true');
    const transform = rank.style.transform;
    h.ctx.initShelfCarousel();
    assert.equal(rank.style.transform, transform);
    assert.equal(rank.events.keydown.length, 1);
    assert.equal(h.nodes.get('shelfTitle').textContent, '音乐区热榜');
  });

  test(`${file}: a hidden zero-width resize does not collapse the carousel`, () => {
    const h = harness(file);
    h.ctx.initShelfCarousel();
    const rank = h.nodes.get('cardRank');
    const transform = rank.style.transform;
    h.shelf.clientWidth = 0;
    h.window.emit('resize');
    assert.equal(rank.style.transform, transform);
    h.shelf.clientWidth = 900;
    h.window.emit('resize');
    assert.equal(h.shelf.classList.contains('positioning'), true);
    assert.notEqual(rank.style.transform, transform);
  });

  test(`${file}: unchanged and in-flight covers reuse the artwork and keep the capsule`, async () => {
    const h = harness(file);
    const cover = h.nodes.get('cardHistory').querySelector('.cover');
    const previous = cover.children[0], capsule = cover.children[1];
    h.ctx.setShelfCover('cardHistory', '/cover.jpg');
    h.ctx.setShelfCover('cardHistory', '/cover.jpg');
    assert.equal(h.images.length, 1);
    assert.equal(cover.children[0], previous);
    let finish;
    h.images[0].decode = () => new Promise((resolve) => { finish = resolve; });
    h.images[0].onload();
    assert.equal(cover.children[0], previous);
    finish();
    await flush();
    assert.equal(cover.children[0], h.images[0]);
    assert.equal(cover.children[1], capsule);
    h.ctx.setShelfCover('cardHistory', '/cover.jpg');
    assert.equal(h.images.length, 1);
  });

  test(`${file}: only the latest decoded cover is swapped in after a slide`, async () => {
    const h = harness(file), afterSlide = [];
    h.window.BiuPlayerSheetMotion = { afterMotion: callback => afterSlide.push(callback) };
    const cover = h.nodes.get('cardHistory').querySelector('.cover');
    const previous = cover.children[0];
    h.ctx.setShelfCover('cardHistory', '/first.jpg');
    h.images[0].onload();
    await flush();
    h.ctx.setShelfCover('cardHistory', '/second.jpg');
    h.images[1].onload();
    await flush();
    assert.equal(cover.children[0], previous);
    afterSlide.shift()();
    assert.equal(cover.children[0], previous, 'a decoded but superseded image must never appear');
    afterSlide.shift()();
    assert.equal(cover.children[0], h.images[1]);
  });

  test(`${file}: failed or superseded covers never replace the current artwork`, async () => {
    const h = harness(file);
    const cover = h.nodes.get('cardRank').querySelector('.cover');
    const previous = cover.children[0];
    h.ctx.setShelfCover('cardRank', '/failed.jpg');
    h.images[0].onerror();
    assert.equal(cover.children[0], previous);
    h.ctx.setShelfCover('cardRank', '/first.jpg');
    h.ctx.setShelfCover('cardRank', '/second.jpg');
    h.images[1].onload();
    await flush();
    assert.equal(cover.children[0], previous);
    h.images[2].onload();
    await flush();
    assert.equal(cover.children[0].src, '/second.jpg');
    h.ctx.setShelfCover('cardRank', '/failed-decode.jpg');
    h.images[3].decode = () => Promise.reject(new Error('decode failed'));
    h.images[3].onload();
    await flush();
    assert.equal(cover.children[0].src, '/second.jpg');
  });
}
