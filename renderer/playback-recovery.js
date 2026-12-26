/* Shared by the React desktop controller and the classic desktop UI. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BiuPlaybackRecovery = factory();
})(typeof window === 'object' ? window : this, function () {
  const validId = value => (typeof value === 'number' || typeof value === 'string')
    && Number.isSafeInteger(Number(value)) && Number(value) > 0;
  const missing = error => Number(error?.code) === -404 || error?.status === 404 || /啥都[木没]有/.test(error?.message || '');
  const restricted = error => [-10403, 62002, 62004, 62012, 19002003].includes(Number(error?.code));
  function unavailable(error) {
    return !!error?.unavailable || missing(error) || restricted(error) || [-403, -400].includes(Number(error?.code))
      || /稿件不可见|已删除|已失效|不存在|无法获取该视频的播放信息/.test(String(error?.message || error || ''));
  }
  function message(error) {
    if (missing(error)) return '暂时无法获取这首歌，请稍后重试';
    if (Number(error?.code) === -400) return '该视频编号无效或已下架';
    if (Number(error?.code) === -10403) return '该视频受版权或地区限制无法播放';
    return error?.message || String(error || '未知错误');
  }

  // A page is an independent recording. Never replace a missing P2 with P1,
  // or move an old split clip to a different recording on a metadata refresh.
  function cidFor(track, detail) {
    if (!detail || (detail.bvid && detail.bvid !== track.bvid)) return null;
    const pages = Array.isArray(detail.pages) ? detail.pages : [];
    const selected = pages.find(p => Number(p?.page) === Number(track.page || 1))
      || (pages.length === 1 && !pages[0]?.page && !track.page ? pages[0] : null);
    if (Number(track.page) > 1) return validId(selected?.cid) ? selected.cid : null;
    if (!track.page && validId(track.cid) && pages.some(p => Number(p?.cid) === Number(track.cid))) return track.cid;
    if (track.isSegment && !track.page && validId(track.cid) && pages.length > 1) return null;
    const cid = selected?.cid ?? detail.cid;
    return validId(cid) ? cid : null;
  }

  async function identity(api, track, force, obsolete) {
    let detail, failure;
    try {
      detail = await api.view(track.bvid, { force });
    } catch (error) {
      // Only playback needs this second opinion. Other /view callers must
      // still see a missing video, and access restrictions must propagate.
      if (!force && error.status === 412 && !obsolete()) {
        await new Promise(resolve => setTimeout(resolve, 650));
        return obsolete() ? null : identity(api, track, true, obsolete);
      }
      if (!missing(error) && error.status !== -1) throw error;
      failure = error;
    }
    if (obsolete()) return null;
    let cid = cidFor(track, detail);
    if (!cid && api.pageList) {
      try {
        const pages = await api.pageList(track.bvid);
        if (obsolete()) return null;
        const fallback = { bvid: track.bvid, pages };
        cid = cidFor(track, fallback);
        if (cid) detail = { ...(detail?.bvid === track.bvid ? detail : null), ...fallback, cid };
      } catch (error) {
        if (!missing(error)) throw error;
        failure = error;
      }
    }
    // Search-backed daily tracks and saved playlists often carry only an AID
    // and BV. Never accept a stale AID that refers to a different upload.
    if (!cid && !obsolete() && validId(track.aid) && api.viewByAid) {
      const byAid = await api.viewByAid(track.aid);
      if (obsolete()) return null;
      if (byAid?.bvid === track.bvid && Number(byAid.aid) === Number(track.aid)) {
        detail = byAid;
        cid = cidFor(track, detail);
      }
    }
    if (!cid) throw failure || Object.assign(new Error('无法获取该视频的分 P 信息'), { unavailable: true });
    return { cid, detail };
  }

  // Run once per play request. Metadata is optional when we already know the
  // CID. A forced refresh supersedes a slower background /view for this song.
  function source(api, track, obsolete, onDetail) {
    let refreshed = false;
    const apply = ({ cid, detail }) => {
      track.cid = cid;
      if (detail.aid) track.aid = detail.aid;
      onDetail(detail);
    };
    async function prepare() {
      if (!validId(track.cid)) {
        const result = await identity(api, track, false, obsolete);
        if (result && !obsolete()) apply(result);
        return;
      }
      api.view(track.bvid).then(detail => {
        if (obsolete() || refreshed || !detail || (detail.bvid && detail.bvid !== track.bvid)) return;
        if (!track.aid && detail.aid) track.aid = detail.aid;
        onDetail(detail);
      }).catch(() => {});
    }
    async function addresses(quality) {
      const request = async () => {
        const urls = api.playUrls ? await api.playUrls(track.bvid, track.cid, quality, refreshed)
          : [await api.playUrl(track.bvid, track.cid, quality)];
        return Array.isArray(urls) ? urls.filter(Boolean) : [];
      };
      try { return await request(); }
      catch (error) {
        if (obsolete() || refreshed || (error.status && !missing(error)) || restricted(error)) throw error;
        refreshed = true;
        const result = await identity(api, track, true, obsolete).catch(cause => {
          // Do not turn a failed network verification into a deletion verdict.
          if (missing(error) && !missing(cause)) throw cause;
          return null;
        });
        if (!result || obsolete()) throw error;
        // A temporary -404 also occurs for unchanged, confirmed CIDs.
        // Retry just once, without restarting playback or recording history.
        if (Number(result.cid) === Number(track.cid) && !missing(error) && !error.emptyMedia) throw error;
        apply(result);
        return request();
      }
    }
    return { prepare, addresses };
  }

  function expired(src, now) {
    try {
      let url = new URL(src);
      if (url.searchParams.has('url')) url = new URL(url.searchParams.get('url'));
      const deadline = Number(url.searchParams.get('deadline'))
        || parseInt(url.searchParams.get('wsTime') || '', 16);
      return Number.isFinite(deadline) && deadline > 0 && deadline * 1000 <= now + 30000;
    } catch { return false; }
  }

  function create({ read, refresh, report, changed = () => {}, cancelled = () => {}, now = Date.now }) {
    const samples = new WeakMap();
    let generation = 0, pending = null, attempted = false, refreshFailed = false, failedPosition = null;
    let stalled = null;
    const clearStall = media => {
      if (!stalled || (media && stalled.media !== media)) return;
      clearTimeout(stalled.timer);
      stalled = null;
    };
    function bind(media) {
      const sample = { position: 0, pausedAt: now(), wanted: false, started: false };
      samples.set(media, sample);
      media.addEventListener('timeupdate', () => {
        if (stalled?.media === media && media.currentTime !== stalled.position) clearStall(media);
        if (!media.error && Number.isFinite(media.currentTime)) sample.position = media.currentTime;
      });
      media.addEventListener('seeked', () => {
        if (!media.error && Number.isFinite(media.currentTime)) {
          sample.position = media.currentTime;
          if (!pending) { failedPosition = null; refreshFailed = false; }
        }
      });
      media.addEventListener('play', () => { sample.wanted = true; sample.pausedAt = null; });
      media.addEventListener('playing', () => {
        clearStall(media);
        sample.started = true;
        attempted = false;
      });
      // An interrupted stream can buffer forever without an error event.
      // Startup already has its own deadline. Only watch a previously playing
      // sound track, never a muted video warming up in the background.
      media.addEventListener('waiting', () => {
        const state = read();
        if (pending || !sample.started || !sample.wanted || stalled?.media === media
          || !state?.track || state.track.isLive || state.sound !== media) return;
        clearStall();
        const track = state.track, position = media.currentTime;
        const timer = setTimeout(() => {
          stalled = null;
          const current = read();
          if (current?.track !== track || current.sound !== media || pending || !sample.wanted
            || media.paused || media.ended || media.currentTime !== position) return;
          handleError(media);
        }, 8000);
        stalled = { media, position, timer };
      });
      media.addEventListener('ended', () => clearStall(media));
      media.addEventListener('pause', () => {
        clearStall(media);
        if (!media.error) { sample.wanted = false; sample.pausedAt = now(); }
      });
      media.addEventListener('emptied', () => {
        clearStall(media);
        sample.started = false; sample.position = 0; sample.wanted = false; sample.pausedAt = now();
      });
    }
    function cancel() {
      clearStall();
      generation++;
      if (pending) {
        failedPosition = pending.position;
        refreshFailed = true;
        cancelled();
      }
      pending = null;
      changed(false);
    }
    function reset() { cancel(); attempted = false; refreshFailed = false; failedPosition = null; }
    function stale(media, track) {
      const src = media.currentSrc || media.src;
      if (!src) return true;
      const loadedBvid = media.dataset?.bvid;
      if (loadedBvid && track?.bvid && loadedBvid !== `${track.bvid}:${track.cid}` && loadedBvid !== track.bvid) return true;
      return !!media.error || expired(src, now())
        || now() - (samples.get(media)?.pausedAt ?? now()) >= 5 * 60 * 1000;
    }
    function resume(force = false) {
      if (pending) return pending.promise;
      clearStall();
      const state = read();
      if (!state?.track || state.track.isLive) return Promise.resolve();
      const token = ++generation;
      const valid = () => token === generation && read()?.track === state.track;
      const position = state.sound.error ? samples.get(state.sound)?.position : state.sound.currentTime;
      state.position = refreshFailed && failedPosition !== null ? failedPosition
        : Number.isFinite(position) ? position : state.track.from || 0;
      const job = { position: state.position };
      pending = job;
      changed(true);
      // Defer until pending is installed: an error event and play() rejection
      // must share one refresh, including when both DASH tracks fail together.
      job.promise = Promise.resolve().then(async () => {
        const reload = async () => {
          if (!valid()) return;
          attempted = true;
          state.media.pause();
          if (state.sound !== state.media) state.sound.pause();
          await refresh(state, valid);
          if (valid()) { refreshFailed = false; failedPosition = null; }
        };
        if (!valid()) return;
        if (force || refreshFailed || stale(state.media, state.track) || stale(state.sound, state.track)) return reload();
        try {
          if (state.sound !== state.media) state.media.currentTime = state.sound.currentTime;
          let timer;
          try {
            await Promise.race([
              Promise.all([...new Set([state.media, state.sound])].map(media => media.play())),
              new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('播放连接超时')), 12000); }),
            ]);
          } finally { clearTimeout(timer); }
        } catch (error) {
          if (!valid() || error?.name === 'AbortError') return;
          await reload();
        }
      }).catch(error => {
        if (valid()) { refreshFailed = true; failedPosition = state.position; report(error, force); }
      }).finally(() => {
        if (pending === job) { pending = null; changed(false); }
      });
      return job.promise;
    }
    function handleError(media) {
      const state = read();
      if (!state?.track || state.track.isLive || (media !== state.media && media !== state.sound)) return;
      if (pending || !(samples.get(state.media)?.wanted || samples.get(state.sound)?.wanted)) return;
      if (attempted) { report(new Error('媒体连接失败，请检查网络后点击播放重试')); return; }
      void resume(true);
    }
    return { bind, reset, cancel, resume, handleError, get pending() { return !!pending; } };
  }
  return { create, expired, identity, source, missing, unavailable, message };
});
