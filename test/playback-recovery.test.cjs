const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const recovery = require('../renderer/playback-recovery');

class Media extends EventTarget {
  constructor() { super(); Object.assign(this, { src: 'https://cdn.test/audio', currentTime: 83.5, paused: true, error: null, plays: 0, dataset: {}, duration: 300, readyState: 4 }); }
  play() { this.plays++; this.paused = false; this.dispatchEvent(new Event('play')); return Promise.resolve(); }
  pause() { this.paused = true; this.dispatchEvent(new Event('pause')); }
  load() {}
  removeAttribute(name) {
    if (name === 'src') this.src = '';
    else if (name.startsWith('data-')) delete this.dataset[name.slice(5)];
  }
}
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function harness(separate = false) {
  const audio = new Media(), video = separate ? new Media() : audio;
  const track = { bvid: 'A', cid: 1, isSegment: true, from: 60, to: 180 };
  let state = { track, media: video, sound: audio, videoMode: separate }, now = 1000000, refresh;
  const calls = [], errors = [];
  const manager = recovery.create({ read: () => state, now: () => now, report: error => errors.push(error),
    refresh: async (snapshot, valid) => { calls.push(snapshot); if (refresh) await refresh(snapshot, valid); } });
  manager.bind(audio); if (separate) manager.bind(video);
  return { audio, video, track, manager, calls, errors, advance: ms => { now += ms; },
    select: t => { state = { ...state, track: t }; manager.reset(); }, refresh: fn => { refresh = fn; } };
}

test('signed CDN expiry is detected through the desktop proxy and short pauses keep the buffered connection', async () => {
  const url = 'https://cdn.test/audio?deadline=2000';
  assert.equal(recovery.expired('biu-media://stream/?url=' + encodeURIComponent(url), 2000000), true);
  assert.equal(recovery.expired('https://cdn.test/audio?wsTime=' + (2000).toString(16), 2000000), true);
  assert.equal(recovery.expired(url, 1000000), false);
  assert.equal(recovery.expired('file:///music/song.mp3', 2000000), false);
  const h = harness(); h.advance(20000);
  await h.manager.resume();
  assert.equal(h.audio.plays, 1); assert.equal(h.calls.length, 0);
});

test('a long pause refreshes before play and retains absolute segment position and video mode', async () => {
  const h = harness(true); h.video.currentTime = 82;
  h.advance(8 * 60 * 60 * 1000);
  await h.manager.resume();
  assert.equal(h.calls.length, 1); assert.equal(h.audio.plays, 0); assert.equal(h.video.plays, 0);
  assert.equal(h.calls[0].position, 83.5); assert.equal(h.calls[0].videoMode, true);
  assert.equal(h.calls[0].track, h.track);
});

test('error events and rejected play promises coalesce into one refresh, with last good position', async () => {
  const h = harness();
  h.audio.dispatchEvent(new Event('timeupdate'));
  h.audio.currentTime = 0; h.audio.error = { code: 2 };
  h.manager.handleError(h.audio);
  assert.equal(h.calls.length, 0, 'a paused failure waits for the user to resume');
  await h.manager.resume();
  assert.equal(h.calls[0].position, 83.5);
  const h2 = harness();
  h2.audio.play = () => { h2.manager.handleError(h2.audio); return Promise.reject(new Error('HTTP 403')); };
  const first = h2.manager.resume();
  assert.equal(h2.manager.resume(), first);
  await first;
  assert.equal(h2.calls.length, 1); assert.equal(h2.errors.length, 0);
});

test('cancelling recovery or selecting another song prevents late refresh results from starting playback', async () => {
  for (const select of [false, true]) {
    const h = harness(), wait = deferred(); let applied = 0;
    h.refresh(async (_, valid) => { await wait.promise; if (valid()) applied++; });
    const task = h.manager.resume(true);
    await Promise.resolve();
    if (select) h.select({ bvid: 'B', cid: 2 }); else h.manager.cancel();
    wait.resolve(); await task;
    assert.equal(applied, 0); assert.equal(h.manager.pending, false);
  }
});

test('failed refresh terminates once, while a later explicit click may retry', async () => {
  const h = harness(); h.advance(600000);
  h.refresh(async () => { h.audio.currentTime = 0; throw new Error('offline'); });
  await h.manager.resume();
  assert.equal(h.calls.length, 1); assert.equal(h.errors.length, 1); assert.equal(h.manager.pending, false);
  h.manager.handleError(h.audio);
  assert.equal(h.calls.length, 1);
  await h.manager.resume();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].position, 83.5, 'retry retains the position even if a failed new source reset currentTime');
});

test('a silent mid-song stall refreshes once at the last position, respecting pause, progress and selection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const action of ['stalled', 'progress', 'pause', 'switch', 'muted-video']) {
    const h = harness(true);
    const media = action === 'muted-video' ? h.video : h.audio;
    await media.play();
    media.dispatchEvent(new Event('playing'));
    media.dispatchEvent(new Event('waiting'));
    t.mock.timers.tick(5000);
    media.dispatchEvent(new Event('waiting'));
    assert.equal(h.calls.length, 0);
    if (action === 'progress') {
      media.currentTime++;
      media.dispatchEvent(new Event('timeupdate'));
    }
    if (action === 'pause') media.pause();
    if (action === 'switch') h.select({ bvid: 'BVnew', cid: 2 });
    t.mock.timers.tick(3000);
    await Promise.resolve();
    assert.equal(h.calls.length, action === 'stalled' ? 1 : 0, action);
    if (action === 'stalled') assert.equal(h.calls[0].position, 83.5);
  }
});

test('DASH resumes both tracks from the audio timeline, and stalled play receives a bounded refresh', async t => {
  const h = harness(true); h.video.currentTime = 81;
  await h.manager.resume();
  assert.equal(h.video.currentTime, 83.5); assert.equal(h.audio.currentTime, 83.5);
  assert.equal(h.video.plays, 1); assert.equal(h.audio.plays, 1);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stalled = harness(); stalled.audio.play = () => new Promise(() => {});
  const task = stalled.manager.resume(); await Promise.resolve();
  t.mock.timers.tick(12000); await task;
  assert.equal(stalled.calls.length, 1);
});

for (const file of ['renderer/app.js', 'web/src/legacy/controller.js']) {
  test(`${file}: recovery bypasses segment source reuse without adding listening history`, async () => {
    const source = fs.readFileSync(file, 'utf8');
    const block = source.slice(source.indexOf('async function playTrack(t, options = {})'), source.indexOf('// 电台直播：HLS 流'));
    const audio = new Media(), video = new Media(), liveVideo = new Media();
    audio.dataset = { bvid: 'A', quality: '1' };
    const track = { bvid: 'A', cid: 1, aid: 1, isSegment: true, from: 60, to: 180 };
    const noop = () => {}, element = { style: {}, dataset: {} }; let requested = 0, learned = 0;
    const context = { audio, video, liveVideo, state: { current: track }, settings: { quality: 1 },
      videoModeOn: () => false, videoLoadToken: 0, audioLoadToken: 0,
      recommendationProfiles: { startListening: () => learned++ }, recordHistory: () => learned++,
      pendingPlaybackStart: null, videoPreparePromise: null, videoPrepareKey: '', videoQualityOptions: [], videoQualityOptionsKey: '', lastLi: 0,
      $: () => element, fmt: String, segmentRange: () => ({ from: 60, to: 180 }),
      api: { hasBridge: true, media: url => url, view: async () => ({}), playUrl: async () => { requested++; return 'https://cdn.test/fresh'; } },
      BiuPlaybackRecovery: recovery, BiuPlaybackSession: require('../renderer/playback-session'), withTimeout: promise => promise,
      waitForPlaybackMetadata: async () => {}, resolveSourceTrack: async () => ({}),
      patchSlice: noop, requestAnimationFrame: noop, console, toast: noop, playbackRecovery: { reset: noop },
    };
    for (const name of ['scheduleHeaderLayout', 'fillPlayingAttribution', 'syncToggleIcon', 'stopLiveDanmaku', 'setLiveTheater',
      'destroyHls', 'fillPlayingBase', 'pushDeskLyric', 'resetFavState', 'savePlaybackSession', 'syncFavState', 'fillPlayingDetail',
      'syncProgress', 'applyArtColors', 'loadComments', 'loadLyrics', 'scheduleVideoWarmup']) context[name] = noop;
    vm.createContext(context); vm.runInContext(block, context);
    await context.playTrack(track, { recover: true, forceAudioRefresh: true, startTime: 83.5, keepView: true });
    assert.equal(requested, 1); assert.equal(audio.src, 'https://cdn.test/fresh');
    assert.equal(audio.currentTime, 83.5); assert.equal(audio.plays, 1); assert.equal(learned, 0);
    await context.playTrack(track, { recover: true, forceAudioRefresh: true, startTime: 95, keepView: true, cancelled: () => true });
    assert.equal(audio.plays, 1, 'cancelled loading cannot restart the old song');
  });

  test(`${file}: switching to a failing track stops and clears previous audio and refreshes stale cid`, async () => {
    const source = fs.readFileSync(file, 'utf8');
    const block = source.slice(source.indexOf('async function playTrack(t, options = {})'), source.indexOf('// 电台直播：HLS 流'));
    const audio = new Media(), video = new Media(), liveVideo = new Media();
    audio.src = 'https://cdn.test/songA';
    audio.paused = false;
    audio.dataset = { bvid: 'BVA:100', quality: '1' };
    const hints = [];
    const trackB = { bvid: 'BVB', cid: 999, aid: 2, title: 'Song B', up: 'UP' };
    const noop = () => {}, element = { style: {}, dataset: {} };
    let playAttempts = 0;
    const context = { audio, video, liveVideo, state: { current: { bvid: 'BVA', cid: 100 } }, settings: { quality: 1 },
      videoModeOn: () => false, videoLoadToken: 0, audioLoadToken: 0,
      recommendationProfiles: { startListening: noop }, recordHistory: noop,
      pendingPlaybackStart: null, videoPreparePromise: null, videoPrepareKey: '', videoQualityOptions: [], videoQualityOptionsKey: '', lastLi: 5,
      $: () => element, fmt: String, segmentRange: () => null,
      setLyricHint: (msg) => hints.push(msg),
      api: {
        hasBridge: true, media: url => url,
        view: async () => { throw new Error('offline'); },
        playUrl: async (_bvid, cid) => {
          playAttempts++;
          if (cid === 999) throw new Error('stale cid');
          return 'https://cdn.test/songB-fresh';
        },
      },
      BiuPlaybackRecovery: recovery, BiuPlaybackSession: require('../renderer/playback-session'), withTimeout: promise => promise,
      waitForPlaybackMetadata: async () => {}, resolveSourceTrack: async () => ({}),
      patchSlice: noop, requestAnimationFrame: noop, console: { error: noop }, toast: noop, playbackRecovery: { reset: noop },
    };
    for (const name of ['scheduleHeaderLayout', 'fillPlayingAttribution', 'syncToggleIcon', 'stopLiveDanmaku', 'setLiveTheater',
      'destroyHls', 'fillPlayingBase', 'pushDeskLyric', 'resetFavState', 'savePlaybackSession', 'syncFavState', 'fillPlayingDetail',
      'syncProgress', 'applyArtColors', 'loadComments', 'loadLyrics', 'scheduleVideoWarmup', 'go']) context[name] = noop;
    vm.createContext(context); vm.runInContext(block, context);
    // 1. Failing switch must immediately stop and clear Song A's audio and stale lyrics
    await context.playTrack(trackB, { keepView: true });
    assert.equal(audio.paused, true);
    assert.equal(audio.src, '');
    assert.equal(audio.dataset.bvid, undefined);
    assert.equal(hints[0], '歌词加载中…');
    // 2. When view returns a fresh cid, stale cid self-heals and loads Song B
    context.api.view = async () => ({ cid: 2002, aid: 2 });
    await context.playTrack(trackB, { keepView: true });
    assert.equal(trackB.cid, 2002);
    assert.equal(audio.src, 'https://cdn.test/songB-fresh');
    assert.equal(audio.dataset.bvid, 'BVB:2002');
    assert.equal(audio.plays, 1);
    assert.equal(playAttempts, 3);
  });

  test(`${file}: falls back across candidate CDN audio URLs and auto-skips -404 unavailable tracks on automatic next`, async () => {
    const source = fs.readFileSync(file, 'utf8');
    const block = source.slice(source.indexOf('async function playTrack(t, options = {})'), source.indexOf('// 电台直播：HLS 流'));
    const audio = new Media(), video = new Media(), liveVideo = new Media();
    const tried = [], hints = [], skipped = [], toasts = [];
    audio.play = function () {
      tried.push(this.src);
      if (this.src.includes('bad-cdn')) return Promise.reject(new Error('NotSupportedError'));
      this.plays++;
      this.paused = false;
      this.dispatchEvent(new Event('play'));
      return Promise.resolve();
    };
    const trackOk = { bvid: 'BVok', cid: 11, aid: 11, title: 'Working Song', up: 'UP' };
    const trackGone = { bvid: 'BVgone', title: 'Deleted Song', up: 'UP' };
    const noop = () => {}, element = { style: {}, dataset: {} };
    const context = {
      audio, video, liveVideo,
      state: { current: null, queue: [trackGone, trackOk], qi: 0 },
      settings: { quality: 1 },
      videoModeOn: () => false, videoLoadToken: 0, audioLoadToken: 0, audioLoadingRequest: 0,
      recommendationProfiles: { startListening: noop }, recordHistory: noop,
      pendingPlaybackStart: null, videoPreparePromise: null, videoPrepareKey: '',
      videoQualityOptions: [], videoQualityOptionsKey: '', lastLi: -1,
      $: () => element, fmt: String, segmentRange: () => null,
      setLyricHint: (msg) => hints.push(msg), setHotCommentText: noop,
      next: (auto, skipCount) => skipped.push({ auto, skipCount }),
      api: {
        hasBridge: true, media: url => url,
        view: async (bvid) => {
          if (bvid === 'BVgone') throw Object.assign(new Error('啥都木有'), { code: -404 });
          return { cid: 11, aid: 11 };
        },
        playUrls: async () => ['https://bad-cdn.example/a.m4s', 'https://good-cdn.example/a.m4s'],
        playUrl: async () => 'https://good-cdn.example/a.m4s',
      },
      BiuPlaybackRecovery: recovery, BiuPlaybackSession: require('../renderer/playback-session'), withTimeout: promise => promise,
      waitForPlaybackMetadata: async () => {}, resolveSourceTrack: async () => ({}),
      patchSlice: noop, requestAnimationFrame: noop, console: { error: noop },
      toast: (msg) => toasts.push(msg), playbackRecovery: { reset: noop },
    };
    for (const name of ['scheduleHeaderLayout', 'fillPlayingAttribution', 'syncToggleIcon', 'stopLiveDanmaku', 'setLiveTheater',
      'destroyHls', 'fillPlayingBase', 'pushDeskLyric', 'resetFavState', 'savePlaybackSession', 'syncFavState', 'fillPlayingDetail',
      'syncProgress', 'applyArtColors', 'loadComments', 'loadLyrics', 'scheduleVideoWarmup', 'go']) context[name] = noop;
    vm.createContext(context); vm.runInContext(block, context);
    // 1. Primary CDN fails -> automatically falls back to backup CDN and plays
    await context.playTrack(trackOk, { keepView: true });
    assert.deepEqual(tried, ['https://bad-cdn.example/a.m4s', 'https://good-cdn.example/a.m4s']);
    assert.equal(audio.src, 'https://good-cdn.example/a.m4s');
    assert.equal(audio.paused, false);
    assert.equal(context.audioLoadingRequest, 0);
    // 2. Unavailable (-404 啥都木有) track during automatic advance clears stuck hint and auto-skips
    hints.length = 0;
    await context.playTrack(trackGone, { automatic: true, keepView: true });
    assert.equal(hints[hints.length - 1], '该视频已失效或暂不可播放');
    assert.deepEqual(skipped, [{ auto: true, skipCount: 1 }]);
    // 3. Manual click of unavailable track shows friendly message and does not auto-skip
    skipped.length = 0; toasts.length = 0;
    await context.playTrack(trackGone, { automatic: false, keepView: true });
    assert.equal(skipped.length, 0);
    assert.match(toasts[0], /暂时无法获取这首歌，请稍后重试/);
    // 4. Silent startup restore of unavailable (-404 啥都木有) track emits NO toast and silently advances to next valid track
    skipped.length = 0; toasts.length = 0;
    context.state.queue = [trackGone, trackOk];
    context.state.qi = 0;
    await context.playTrack(trackGone, { autoplay: false, startTime: 10, videoMode: false, keepView: true });
    assert.equal(toasts.length, 0, 'startup restore must never show a -404 toast');
    assert.equal(context.state.current, trackOk);
    assert.equal(context.state.qi, 1);
    assert.equal(audio.paused, true);
    // 5. Silent startup restore when the sole saved track is unavailable clears state.current quietly
    toasts.length = 0;
    context.state.queue = [trackGone];
    context.state.qi = 0;
    await context.playTrack(trackGone, { autoplay: false, startTime: 5, videoMode: false, keepView: true });
    assert.equal(toasts.length, 0, 'single dead track on startup must stay quiet');
    assert.equal(context.state.current, null);
    assert.equal(context.state.qi, -1);
  });

  test(`${file}: waitForDecodedVideoFrame succeeds when video is hidden and requestVideoFrameCallback is throttled`, async () => {
    const source = fs.readFileSync(file, 'utf8');
    const block = source.slice(source.indexOf('async function waitForDecodedVideoFrame('), source.indexOf('function resetDanmaku('));
    const video = new Media();
    video.videoWidth = 853;
    video.videoHeight = 480;
    video.readyState = 4;
    let frames = 0;
    video.getVideoPlaybackQuality = () => ({ totalVideoFrames: frames });
    video.requestVideoFrameCallback = () => {}; // never fires while visibility:hidden / occluded
    const context = { video, setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame: (fn) => setTimeout(fn, 0) };
    vm.createContext(context);
    vm.runInContext(block, context);
    setTimeout(() => { frames = 4; }, 20);
    assert.equal(await context.waitForDecodedVideoFrame(400), true);
    video.error = { code: 3 };
    assert.equal(await context.waitForDecodedVideoFrame(200), false);
  });
}

test('playback recovery reloads instead of playing a mismatched or empty media source', async () => {
  const h = harness();
  h.audio.dataset.bvid = 'OLD:99';
  await h.manager.resume();
  assert.equal(h.calls.length, 1);
  assert.equal(h.audio.plays, 0, 'cannot resume previous song audio under a new track');
  const h2 = harness();
  h2.audio.src = '';
  await h2.manager.resume();
  assert.equal(h2.calls.length, 1);
  assert.equal(h2.audio.plays, 0);
});
