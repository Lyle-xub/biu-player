const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../renderer/player-sheet-motion.js'), 'utf8');
test('reversing a partly open player continues the same animations and completes only the final route', async () => {
  const handles = [], body = { dataset: { view: 'library' } };
  const makeNode = () => ({
    inert: false, matches() { return false; }, classList: { add() {}, remove() {} },
    animate() {
      const handle = { reversals: 0, cancels: 0, reverse() { this.reversals++; }, cancel() { this.cancels++; } };
      handle.finished = new Promise(resolve => { handle.settle = resolve; });
      handles.push(handle); return handle;
    },
  });
  const library = makeNode(), sheet = makeNode(), controls = [makeNode(), makeNode()];
  controls[0].matches = selector => selector === '.mode-seg';
  const window = { matchMedia: () => ({ matches: false }) };
  const document = { body, querySelector: key => key === '.view-playing' ? sheet : library, querySelectorAll: () => controls };
  vm.runInNewContext(source, { window, document });
  const motion = window.BiuPlayerSheetMotion, completed = [];
  const nav = target => {
    const from = body.dataset.view;
    motion.start(from, target, () => { body.dataset.view = target; library.inert = target !== 'library'; },
      () => completed.push(target));
  };
  nav('playing');
  assert.equal(controls[0].inert, true);
  assert.equal(controls[1].inert, false, 'the Back button remains available to reverse the entrance');
  const count = handles.length;
  nav('library');
  assert.equal(controls[1].inert, true);
  nav('playing');
  assert.equal(handles.length, count);
  assert.ok(handles.every(h => h.reversals === 2 && !h.cancels));
  assert.equal(body.dataset.playerSheet, 'enter');
  handles[0].settle();
  await new Promise(setImmediate);
  assert.deepEqual(completed, ['playing']);
  assert.ok(handles.every(h => h.cancels === 1));
  assert.equal(body.dataset.playerSheet, undefined);
  assert.equal(library.inert, true);
  assert.equal(sheet.inert, false);
  nav('library'); motion.cancel();
  assert.equal(library.inert, false);
  assert.deepEqual(completed, ['playing', 'library']);
});

test('only the current decoded artwork is rasterized, bounded in size even on large displays', () => {
  const images = [], nodes = [], draws = [];
  class Image { constructor() { images.push(this); this.naturalHeight = 1200; this.naturalWidth = 1600; } }
  const host = { appendChild(node) { nodes.push(node); } };
  const document = { body: { dataset: { view: 'library' } }, getElementById: () => host, createElement: tag => ({
    tag, classList: { add() {} }, style: {}, remove() { nodes.splice(nodes.indexOf(this), 1); },
    getContext() { return { filter: '', drawImage(...args) { draws.push(args); } }; },
  }) };
  const window = { innerWidth: 3840, innerHeight: 2160 };
  vm.runInNewContext(source, { window, document, Image });
  const motion = window.BiuPlayerSheetMotion;
  motion.setArtwork('a'); motion.setArtwork('b');
  images[0].onload(); images[1].onload();
  assert.equal(draws.length, 1);
  assert.equal(draws[0][0], images[1]);
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].width, 512);
  assert.equal(nodes[0].height, 288);
  motion.setArtwork('b');
  assert.equal(images.length, 2);
  motion.setArtwork(''); assert.equal(nodes.length, 0);
});

test('background work follows the actual sheet completion and is spaced across carousel motion', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const window = { setTimeout, clearTimeout, matchMedia: () => ({ matches: false }) };
  const handles = [], jobs = [];
  const node = {
    classList: { add() {}, remove() {} },
    animate() {
      const handle = { cancel() {}, reverse() {} };
      handle.finished = new Promise(resolve => { handle.settle = resolve; });
      handles.push(handle);
      return handle;
    },
  };
  const document = { body: { dataset: {} }, querySelector: () => node, querySelectorAll: () => [] };
  vm.runInNewContext(source, { window, document, Date });
  const motion = window.BiuPlayerSheetMotion;
  motion.afterMotion(() => jobs.push('ready'));
  motion.start('library', 'playing', () => {});
  motion.afterMotion(() => jobs.push('cover'));
  motion.afterMotion(() => jobs.push('profile'));
  t.mock.timers.tick(450);
  assert.deepEqual(jobs, ['ready'], 'a delayed transition is not a fixed 380 ms timeout');
  handles[0].settle();
  await Promise.resolve();
  motion.hold(340);
  t.mock.timers.tick(300);
  assert.deepEqual(jobs, ['ready']);
  t.mock.timers.tick(40);
  assert.deepEqual(jobs, ['ready', 'cover']);
  t.mock.timers.tick(16);
  assert.deepEqual(jobs, ['ready', 'cover', 'profile']);
  motion.hold(8000);
  motion.afterMotion(() => jobs.push('saved'));
  t.mock.timers.tick(2000);
  assert.equal(jobs.at(-1), 'saved', 'an uninterrupted gesture cannot starve writes');
});

test('the palette uses a readback canvas once per cover and ignores late decode results', async () => {
  const images = [], reads = [], colors = [], changed = [];
  class Image {
    constructor() { images.push(this); }
    decode() { return new Promise(resolve => { this.ready = resolve; }); }
  }
  const window = {};
  const document = {
    body: { style: {} }, querySelector() { return null; },
    querySelectorAll: () => [{ style: { setProperty(k, v) { colors.push([k, v]); } } }],
    createElement() {
      return { getContext(kind, options) {
        reads.push([kind, options.willReadFrequently]);
        return { drawImage() {}, getImageData: () => ({ data: [50, 100, 150, 255] }) };
      } };
    },
  };
  vm.runInNewContext(source, { window, document, Image });
  const motion = window.BiuPlayerSheetMotion;
  const color = key => motion.colorize(key, async url => url, () => changed.push(key));
  const pending = color('old');
  await new Promise(setImmediate);
  const current = color('new');
  await new Promise(setImmediate);
  images[0].ready(); images[1].ready();
  await Promise.all([pending, current]);
  assert.deepEqual(changed, ['new']);
  assert.deepEqual(reads, [['2d', true]]);
  assert.equal(document.body.style.backgroundColor, 'rgb(9,18,27)');
  assert.equal(colors.length, 3);
  await color('new');
  assert.equal(images.length, 2, 'reopening a cached cover does not decode it again');
  assert.equal(reads.length, 1);
});

for (const file of ['renderer/app.js', 'web/src/legacy/controller.js']) {
  test(file + ': a cold spectrum waits for native playing and the end of the animation, resume never waits', () => {
    const fileSource = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(fileSource, /addEventListener\('pointerdown', activateSpectrum/);
    const media = new EventTarget();
    let opened = 0, resumed = 0, active = media;
    const pending = [];
    const scope = vm.createContext({
      window: { BiuPlayerSheetMotion: { afterMotion: job => pending.push(job) } },
      spectrumContext: null, activeMedia: () => active, activateSpectrum: () => { opened++; },
    });
    vm.runInContext(fileSource.slice(fileSource.indexOf('function bindSpectrum('), fileSource.indexOf('function activateSpectrum(')), scope);
    scope.bindSpectrum(media);
    media.dispatchEvent(new Event('play'));
    assert.equal(opened, 0);
    assert.equal(pending.length, 0);
    media.dispatchEvent(new Event('playing'));
    active = null;
    pending.shift()();
    assert.equal(opened, 0, 'a retired media element cannot acquire a context');
    active = media;
    media.dispatchEvent(new Event('playing'));
    assert.equal(opened, 0);
    pending.shift()();
    assert.equal(opened, 1);
    scope.spectrumContext = { state: 'suspended', async resume() { resumed++; } };
    media.dispatchEvent(new Event('play'));
    assert.equal(resumed, 1);
  });
}
