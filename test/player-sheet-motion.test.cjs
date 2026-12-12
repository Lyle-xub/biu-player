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
