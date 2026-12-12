const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function railHarness(file) {
  const source = fs.readFileSync(file, 'utf8');
  const box = makeElement();
  let measurements = 0;
  function makeElement() {
    const values = {}, classes = new Set(), children = [];
    const el = { dataset: {}, values, children, listeners: {},
      style: { setProperty: (key, value) => { values[key] = value; }, getPropertyValue: key => values[key] || '' },
      classList: {
        add: value => classes.add(value), remove: value => classes.delete(value), contains: value => classes.has(value),
        toggle: (value, on) => on ? classes.add(value) : classes.delete(value),
      },
      get isConnected() { return !!el.parent; },
      get offsetHeight() { measurements++; return 54; },
      get scrollHeight() { measurements++; return 54; },
      get clientHeight() { measurements++; return 600; },
      set className(value) { classes.clear(); value.split(' ').forEach(c => classes.add(c)); },
      set innerHTML(value) {
        el.markup = value;
        el.words = Array.from(value.matchAll(/class="lw(?: |")/g), () => { const word = makeElement(); word.querySelector = () => makeElement(); return word; });
      },
      querySelectorAll: selector => selector === '.lw' ? el.words || [] : children.filter(x => x.classList.contains('line')),
      addEventListener: (name, fn) => { el.listeners[name] = fn; },
      appendChild: child => el.insertBefore(child, null),
      insertBefore(child, next) {
        if (child.parent) child.remove();
        const index = next ? children.indexOf(next) : children.length;
        children.splice(index, 0, child); child.parent = el;
      },
      replaceChildren() { children.forEach(x => { x.parent = null; }); children.length = 0; },
      remove() {
        const list = el.parent?.children;
        if (list) list.splice(list.indexOf(el), 1);
        el.parent = null;
      },
      getContext: () => ({ measureText: text => ({ width: text.length * 10 }) }),
    };
    return el;
  }
  const media = { currentTime: 1500, duration: 5000, paused: false };
  const document = { hidden: false, body: { dataset: { view: 'library' } }, createElement: makeElement };
  const ctx = vm.createContext({ document, window: { innerWidth: 1200 }, activeMedia: () => media,
    videoModeOn: () => false, lyricOffsetOf: () => 0, deskLyricOn: false, api: { hasBridge: false }, state: { current: {} },
    $: () => box, esc: x => x, clearTimeout() {}, requestAnimationFrame() {}, matchMedia: () => ({ matches: false }),
    getComputedStyle: () => ({ fontSize: '36px', fontWeight: '600', fontFamily: 'sans-serif', color: 'rgb(255,255,255)' }),
    video: {}, videoUsesSeparateAudio: () => false,
  });
  const start = source.indexOf('/* ---------- 歌词：B 站 AI 字幕时间轴');
  const end = source.indexOf('/* ---------- 手动匹配歌词', start);
  vm.runInContext(source.slice(start, end) + `
    lyrics = Array.from({length: 1500}, (_, i) => ({from:i*2,to:i*2+2,text:'This is a lyric line.'}));
    globalThis.railTest = { states: monetLineStates, tokenized: () => lyrics.filter(x=>x.tokens).length,
      anchor: i => { lyricManualAnchor=i; }, setSegment: x => {state.current=x;} };
  `, ctx);
  return { ctx, box, media, document, measurements: () => measurements, rows: () => box.querySelectorAll('.line') };
}

for (const file of ['renderer/app.js', 'web/src/legacy/controller.js']) {
  test(`${file}: entering a long lyric builds a bounded rail and preserves manual scrolling and seek identity`, () => {
    const h = railHarness(file);
    h.ctx.syncLyric(true);
    assert.equal(h.rows().length, 0); assert.equal(h.ctx.railTest.tokenized(), 0);
    h.document.body.dataset.view = 'playing';
    h.ctx.syncLyric(true);
    assert.equal(h.rows().length, 17);
    assert.equal(h.ctx.railTest.tokenized(), 17, 'do not tokenize the entire 1500-line song on entry');
    assert.ok(h.measurements() < 60, 'entry measures only the viewport plus overscan');
    const retained = h.ctx.railTest.states.get(750).el;
    h.media.currentTime += 2; h.ctx.syncLyric();
    assert.equal(h.ctx.railTest.states.get(750).el, retained, 'retain existing DOM so transitions do not restart');
    assert.equal(h.rows().length, 17);
    const indices = h.rows().map(x => +x.dataset.li);
    assert.deepEqual(indices, [...indices].sort((a, b) => a - b));
    h.ctx.railTest.anchor(1200); h.ctx.layoutLyricRail(1200, true);
    assert.equal(h.rows().length, 17);
    assert.ok(!h.ctx.railTest.states.has(750), 'old offscreen rail is released');
    h.ctx.railTest.states.get(1200).el.listeners.click();
    assert.equal(h.media.currentTime, 2400.01, 'click uses the source line number, not its virtual row slot');
    h.ctx.railTest.setSegment({ isSegment: true, from: 2400, to: 2405 });
    h.ctx.railTest.states.get(1203).el.listeners.click();
    assert.equal(h.media.currentTime, 2404.95, 'segment clicks remain clamped');
    h.media.currentTime = 0; h.ctx.syncLyric();
    assert.equal(h.ctx.railTest.states.get(0).el.classList.contains('on'), true, 'backward seeks restore the first line');
    assert.equal(h.rows().length, 9);
    h.media.paused = true; h.media.currentTime = 1500.4; h.ctx.syncLyric();
    const fill = h.ctx.railTest.states.get(750).tokens[0].el.values['--w-sweep'];
    assert.ok(parseFloat(fill) > 0);
    h.ctx.railTest.anchor(1200); h.ctx.layoutLyricRail(1200, true);
    h.ctx.railTest.anchor(750); h.ctx.layoutLyricRail(750, true);
    assert.equal(h.ctx.railTest.states.get(750).tokens[0].el.values['--w-sweep'], fill,
      'paused auto-follow restores word fill without needing another media frame');
  });

  test(`${file}: header geometry is skipped while hidden and identical values do not schedule layout again`, () => {
    const source = fs.readFileSync(file, 'utf8');
    const start = source.indexOf('function syncPlayingHeaderLayout()');
    const end = source.indexOf('const playingHeaderObserver', start);
    let reads = 0, writes = 0, value = '';
    const document = { hidden: false, body: { dataset: { view: 'library' } } };
    const heading = { get offsetHeight() { reads++; return 160; } };
    const lyric = { style: { getPropertyValue: () => value, setProperty: (_, next) => { value = next; writes++; } } };
    const ctx = vm.createContext({ document, window: { innerHeight: 800 }, $: id => id === 'npHeading' ? heading : lyric });
    vm.runInContext(source.slice(start, end), ctx);
    ctx.syncPlayingHeaderLayout(); assert.equal(reads, 0); assert.equal(writes, 0);
    document.body.dataset.view = 'playing'; ctx.syncPlayingHeaderLayout();
    assert.equal(value, '191px'); assert.equal(writes, 1);
    ctx.syncPlayingHeaderLayout(); assert.equal(writes, 1);
    document.hidden = true; ctx.syncPlayingHeaderLayout(); assert.equal(reads, 2);
  });
}
