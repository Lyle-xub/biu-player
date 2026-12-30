const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');

function countId(content, id) {
  return (content.match(new RegExp(`id="${id}"`, 'g')) || []).length;
}

test('both desktop templates expose unique player-bar volume controls', () => {
  for (const rel of ['renderer/index.html', 'web/src/shell.jsx']) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    for (const id of ['ppVol', 'ppVolBtn', 'volTrack', 'volFill', 'volWave', 'volMuteX', 'volVal']) {
      assert.equal(countId(content, id), 1, `${rel} should define #${id} once`);
    }
  }
});

function loadVolumeHelpers(rel) {
  const source = fs.readFileSync(path.join(root, rel), 'utf8');
  const start = source.indexOf('/* ---------- 音量 ---------- */');
  const end = source.indexOf('/* 通用滑条拖动', start);
  assert.ok(start >= 0 && end > start, `${rel} should contain volume helper block`);
  const block = source.slice(start, end);

  const elements = {};
  const makeEl = () => ({
    style: {},
    textContent: '',
    title: '',
    attrs: {},
    setAttribute(k, v) { this.attrs[k] = v; },
  });
  for (const id of ['volFill', 'volWave', 'volMuteX', 'volVal', 'volTrack', 'ppVolBtn']) {
    elements[id] = makeEl();
  }
  const saved = [];
  const audio = { volume: 0.8, muted: false };
  const video = { volume: 0.8, muted: true };
  const liveVideo = { volume: 0.8, muted: false };
  const ctx = vm.createContext({
    $: (id) => elements[id] || null,
    state: { current: null },
    audio, video, liveVideo,
    videoModeOn: () => false,
    videoUsesSeparateAudio: () => true,
    syncVideoOptionButtons() {},
    store: { set: (k, v) => saved.push([k, v]) },
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout() {},
  });
  vm.runInContext(block, ctx);
  return { ctx, elements, audio, video, liveVideo, saved };
}

for (const rel of ['renderer/app.js', 'web/src/legacy/controller.js']) {
  test(`${rel}: volume clamping, mute toggle, and unmute on raise`, () => {
    const { ctx, elements, audio, video, liveVideo, saved } = loadVolumeHelpers(rel);

    ctx.setVolume(0.65);
    assert.equal(audio.volume, 0.65);
    assert.equal(video.volume, 0.65);
    assert.equal(liveVideo.volume, 0.65);
    assert.equal(elements.volFill.style.width, '65%');
    assert.equal(elements.volVal.textContent, '65%');
    assert.equal(elements.volWave.style.display, '');
    assert.equal(elements.volMuteX.style.display, 'none');
    assert.equal(elements.ppVolBtn.attrs['aria-pressed'], 'false');
    assert.deepEqual(saved.at(-1), ['biu-volume', 0.65]);

    ctx.toggleMute();
    assert.equal(audio.muted, true);
    assert.equal(liveVideo.muted, true);
    assert.equal(elements.volFill.style.width, '0%');
    assert.equal(elements.volVal.textContent, '0%');
    assert.equal(elements.volWave.style.display, 'none');
    assert.equal(elements.volMuteX.style.display, '');
    assert.equal(elements.ppVolBtn.attrs['aria-pressed'], 'true');

    ctx.toggleMute();
    assert.equal(audio.muted, false);
    assert.equal(audio.volume, 0.65);
    assert.equal(elements.volVal.textContent, '65%');

    ctx.toggleMute();
    ctx.setVolume(0.4);
    assert.equal(audio.muted, false, 'raising volume while muted should unmute');
    assert.equal(audio.volume, 0.4);
    assert.equal(elements.volVal.textContent, '40%');

    ctx.setVolume(0);
    assert.equal(elements.volVal.textContent, '0%');
    assert.equal(elements.ppVolBtn.attrs['aria-pressed'], 'true');
    ctx.toggleMute();
    assert.equal(audio.volume, 0.4, 'unmuting from 0 restores last audible volume');

    ctx.setVolume(2);
    assert.equal(audio.volume, 1);
    ctx.setVolume(-1);
    assert.equal(audio.volume, 0);
  });
}
