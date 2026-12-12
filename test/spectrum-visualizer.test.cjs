const { test } = require('node:test');
const assert = require('node:assert/strict');
const { create } = require('../renderer/spectrum-visualizer');

function harness({ width = 620, height = 80, gap = 2, ratio = 2 } = {}) {
  const calls = { draws: [], clears: 0, geometry: 0, styles: 0, transforms: [], stops: [], allocations: 0 };
  let resize, disconnected = false;
  const listeners = new Map();
  const context = {
    globalAlpha: 1,
    clearRect() { calls.clears++; },
    setTransform(...args) { calls.transforms.push(args); },
    drawImage(sprite, x, y, w, h) { calls.draws.push({ x, y, w, h, opacity: this.globalAlpha, sprite }); },
  };
  const ink = { setTransform() {}, beginPath() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {}, closePath() {}, fill() {},
    createLinearGradient: () => ({ addColorStop: (...args) => calls.stops.push(args) }),
  };
  const host = { devicePixelRatio: ratio,
    getComputedStyle() { calls.styles++; return { columnGap: String(gap) }; },
    ResizeObserver: class { constructor(cb) { resize = cb; } observe() {} disconnect() { disconnected = true; } },
    addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name),
  };
  const sprite = { getContext: () => ink };
  const canvas = { ownerDocument: { defaultView: host, createElement: name => {
    assert.equal(name, 'canvas'); calls.allocations++; return sprite;
  } }, getContext: () => context, parentElement: {
    get clientWidth() { calls.geometry++; return width; }, get clientHeight() { calls.geometry++; return height; },
  } };
  const renderer = create(canvas);
  return { canvas, sprite, context, calls, host, renderer,
    resize: () => resize(), disconnected: () => disconnected, listeners,
    size: (w, h) => { width = w; height = h; },
  };
}

test('canvas spectrum retains all 112 scaled rounded gradient bars and the CSS opacity quantization', () => {
  const h = harness();
  const levels = Float32Array.from({ length: 112 }, (_, i) => i / 112);
  const signals = Float64Array.from({ length: 112 }, (_, i) => i / 111);
  h.renderer.draw(levels, signals);
  assert.equal(h.canvas.width, 1240); assert.equal(h.canvas.height, 160);
  assert.equal(h.sprite.height, 160);
  assert.deepEqual(h.calls.stops, [[0, 'rgba(255,255,255,.92)'], [.58, 'rgba(255,255,255,.36)'], [1, 'rgba(255,255,255,0)']]);
  assert.equal(h.calls.allocations, 1, 'one reusable gradient sprite, no per-frame images');
  assert.equal(h.calls.draws.length, 112);
  h.calls.draws.forEach((bar, i) => {
    const scale = Number(Math.max(.018, levels[i]).toFixed(3));
    assert.equal(bar.h, scale * 80);
    assert.equal(bar.y, 80 - scale * 80);
    assert.equal(bar.opacity, Number((.34 + signals[i]*.66).toFixed(2)));
  });
  const last = h.calls.draws.at(-1);
  assert.ok(Math.abs(last.x + last.w - 620) < .000001);
  assert.equal(h.context.globalAlpha, 1);
});

test('steady spectrum frames avoid layout reads, bitmap reallocations and animation schedulers', () => {
  const h = harness(); const levels = new Float32Array(112).fill(.5), signals = new Float64Array(112).fill(.4);
  const reads = h.calls.geometry, styles = h.calls.styles;
  for (let frame = 0; frame < 60; frame++) h.renderer.draw(levels, signals);
  assert.equal(h.calls.draws.length, 112*60);
  assert.equal(h.calls.geometry, reads);
  assert.equal(h.calls.styles, styles);
  assert.equal(h.calls.allocations, 1);
  assert.deepEqual(h.calls.transforms, [[2, 0, 0, 2, 0, 0]]);
  h.size(500, 60); h.resize();
  assert.equal(h.canvas.width, 1000); assert.equal(h.canvas.height, 120);
  assert.equal(h.calls.draws.length, 112*61, 'resize restores the paused frame too');
  h.host.devicePixelRatio = 1.5; h.renderer.draw(levels, signals);
  assert.equal(h.canvas.width, 750); assert.equal(h.canvas.height, 90);
  assert.equal(h.calls.draws.length, 112*62);
  h.renderer.destroy();
  assert.equal(h.disconnected(), true); assert.equal(h.listeners.size, 0);
  h.renderer.draw(levels, signals); assert.equal(h.calls.draws.length, 112*62);
});

test('spectrum can initialize while hidden and paints at the correct size on its first visible frame', () => {
  const h = harness({ width: 0, height: 0 });
  const levels = new Float32Array(112).fill(.8);
  h.renderer.draw(levels, levels); assert.equal(h.calls.draws.length, 0);
  h.size(620, 80); h.renderer.draw(levels, levels);
  assert.equal(h.calls.draws.length, 112);
  assert.equal(h.canvas.width, 1240);
});
