const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');

function loadDesktopShuffle(rel) {
  const source = fs.readFileSync(path.join(root, rel), 'utf8');
  const start = source.indexOf('const shuffleState = {');
  const end = source.indexOf('function togglePlay()', start);
  assert.ok(start >= 0 && end > start, `${rel} should contain shuffle block`);
  const block = source.slice(start, end);

  const state = { queue: [], qi: 0 };
  const played = [];
  const ctx = vm.createContext({
    state,
    playMode: 'shuffle',
    playIndex(i) {
      state.qi = i;
      played.push(i);
    },
    Math,
    Array,
  });
  vm.runInContext(block, ctx);
  return { ctx, state, played };
}

function loadMobileShuffle() {
  const source = fs.readFileSync(path.join(root, 'mobile-rn/src/player/PlayerContext.js'), 'utf8');
  const start = source.indexOf('function shuffleArray(');
  const end = source.indexOf('export const RECOMMEND_MODES', start);
  assert.ok(start >= 0 && end > start, 'PlayerContext.js should contain stepShuffleOrder');
  const block = source.slice(start, end);
  const ctx = vm.createContext({ Math, Array });
  vm.runInContext(block, ctx);
  return ctx.stepShuffleOrder;
}

for (const rel of ['renderer/app.js', 'web/src/legacy/controller.js']) {
  test(`${rel}: visits every track once per cycle without back-to-back repeats across cycles`, () => {
    const { ctx, state } = loadDesktopShuffle(rel);
    state.queue = Array.from({ length: 12 }, (_, i) => ({ bvid: `BV${i}` }));
    state.qi = 3;

    // First cycle: starting at index 3, 11 next() calls must visit all remaining 11 tracks once.
    const firstCycle = [state.qi];
    for (let k = 0; k < 11; k++) {
      ctx.next();
      firstCycle.push(state.qi);
    }
    assert.equal(new Set(firstCycle).size, 12);

    // Multiple subsequent cycles: each cycle covers all 12 tracks and never repeats boundary track.
    let prevTrack = state.qi;
    for (let round = 0; round < 5; round++) {
      const seen = new Set();
      for (let k = 0; k < 12; k++) {
        ctx.next();
        if (k === 0) {
          assert.notEqual(state.qi, prevTrack, 'first track of new cycle must differ from last track of previous cycle');
        }
        assert.ok(!seen.has(state.qi), `duplicate track ${state.qi} in round ${round}`);
        seen.add(state.qi);
        prevTrack = state.qi;
      }
      assert.equal(seen.size, 12);
    }
  });

  test(`${rel}: prev() retraces shuffle history and handles small/changed queues`, () => {
    const { ctx, state } = loadDesktopShuffle(rel);
    state.queue = Array.from({ length: 6 }, (_, i) => ({ bvid: `BV${i}` }));
    state.qi = 0;

    const history = [0];
    for (let k = 0; k < 4; k++) {
      ctx.next();
      history.push(state.qi);
    }
    for (let k = history.length - 2; k >= 0; k--) {
      ctx.prev();
      assert.equal(state.qi, history[k], 'prev() should walk back through shuffle order');
    }
    // Advancing again follows the same order forward.
    ctx.next();
    assert.equal(state.qi, history[1]);

    // Queue replacement rebuilds shuffle safely.
    state.queue = [{ bvid: 'A' }, { bvid: 'B' }];
    state.qi = 0;
    for (let k = 0; k < 10; k++) {
      const before = state.qi;
      ctx.next();
      assert.notEqual(state.qi, before, '2-track queue must alternate without immediate repeat');
    }

    // 1-track queue stays at 0.
    state.queue = [{ bvid: 'ONLY' }];
    state.qi = 0;
    ctx.next();
    assert.equal(state.qi, 0);
    ctx.prev();
    assert.equal(state.qi, 0);
  });
}

test('mobile-rn/src/player/PlayerContext.js: Fisher-Yates shuffle cycle and prev history', () => {
  const stepShuffleOrder = loadMobileShuffle();
  const shuffleState = { queue: null, order: [], pos: -1 };
  const queue = Array.from({ length: 8 }, (_, i) => ({ bvid: `BV${i}` }));
  let cur = 2;

  const cycle = [cur];
  for (let k = 0; k < 7; k++) {
    cur = stepShuffleOrder(shuffleState, queue, cur, 1);
    cycle.push(cur);
  }
  assert.equal(new Set(cycle).size, 8);

  // Backtrack through the entire cycle.
  for (let k = cycle.length - 2; k >= 0; k--) {
    cur = stepShuffleOrder(shuffleState, queue, cur, -1);
    assert.equal(cur, cycle[k]);
  }

  // Advance to end and cross into next cycle: no immediate repeat at boundary.
  cur = cycle[cycle.length - 1];
  const lastOfFirst = cur;
  const secondCycle = [];
  for (let k = 0; k < 8; k++) {
    cur = stepShuffleOrder(shuffleState, queue, cur, 1);
    secondCycle.push(cur);
  }
  assert.notEqual(secondCycle[0], lastOfFirst);
  assert.equal(new Set(secondCycle).size, 8);
});
