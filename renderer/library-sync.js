/* Shared wire format for desktop and RN. First contact merges; snapshots track deletions. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./recommendation-profile'));
  else root.BiuLibrarySync = factory(root.BiuRecommendation);
})(typeof window === 'object' ? window : this, function (recommendation) {
  const object = (v) => v && typeof v === 'object' && !Array.isArray(v);
  const text = (v, max = 2048) => typeof v === 'string' && v.length <= max;
  const TRACK_FIELDS = ['bvid', 'aid', 'cid', 'page', 'mid', 'title', 'up', 'duration', 'roomid', 'area', 'online', 'parentBvid', 'parentTitle', 'parentUp', 'parentMid', 'addedAt'];
  const LYRIC_REF_FIELDS = ['id', 'songmid'];
  const ALL_TRACK_SCALARS = ['bvid', 'aid', 'cid', 'page', 'mid', 'title', 'up', 'duration', 'roomid', 'area', 'online', 'parentBvid', 'parentTitle', 'parentUp', 'parentMid', 'addedAt', 'pic', 'isLive', 'isSegment', 'from', 'to'];
  function track(v) {
    if (!object(v) || (v.isLive
      ? !((text(v.roomid) || Number.isFinite(v.roomid)) && Number.isFinite(Number(v.roomid)) && Number(v.roomid) > 0)
      : !(text(v.bvid) && /^BV\w+$/.test(v.bvid)))) throw new Error('歌曲数据无效');
    const out = {};
    for (let i = 0; i < TRACK_FIELDS.length; i++) {
      const k = TRACK_FIELDS[i], val = v[k];
      if (text(val) || Number.isFinite(val)) out[k] = val;
    }
    if (text(v.pic, 8192) && /^https?:\/\//i.test(v.pic)) out.pic = v.pic;
    if (v.isLive) out.isLive = true;
    if (v.isSegment) {
      if (!Number.isFinite(v.from) || v.from < 0 || !Number.isFinite(v.to) || v.to <= v.from) throw new Error('分切歌曲时间无效');
      out.isSegment = true; out.from = v.from; out.to = v.to; out.duration = v.to - v.from;
    }
    if (object(v.lyricRef) && (v.lyricRef.source === 'qq' || v.lyricRef.source === 'netease' || v.lyricRef.source === 'ncm')) {
      const ref = { source: v.lyricRef.source };
      for (let i = 0; i < LYRIC_REF_FIELDS.length; i++) {
        const k = LYRIC_REF_FIELDS[i], val = v.lyricRef[k];
        if (text(val, 256) || Number.isFinite(val)) ref[k] = val;
      }
      out.lyricRef = ref;
    }
    return out;
  }
  const trackKey = (t) => t.isLive ? `live:${t.roomid}` : t.isSegment
    ? `${t.bvid}:${t.cid || 0}:${t.from}:${t.to}` : Number(t.page) > 1 && t.cid ? `${t.bvid}:p:${t.cid}` : t.bvid;
  function tracksEqual(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    for (let i = 0; i < ALL_TRACK_SCALARS.length; i++) {
      const k = ALL_TRACK_SCALARS[i];
      if (a[k] !== b[k]) return false;
    }
    const ar = a.lyricRef, br = b.lyricRef;
    if (ar === br) return true;
    if (!ar || !br) return false;
    return ar.source === br.source && ar.id === br.id && ar.songmid === br.songmid;
  }
  function tracks(values) {
    if (!Array.isArray(values)) throw new Error('歌曲数据格式无效');
    const result = new Map();
    for (let i = 0; i < values.length; i++) {
      const t = track(values[i]), k = trackKey(t);
      if (!result.has(k)) result.set(k, t);
    }
    return [...result.values()];
  }
  function unique(values, key) {
    const result = new Map();
    for (let i = 0; i < values.length; i++) {
      const v = values[i], k = key(v);
      if (!result.has(k)) result.set(k, v);
    }
    return [...result.values()];
  }
  function uniquePair(a, b, key) {
    const result = new Map();
    for (let i = 0; i < a.length; i++) { const k = key(a[i]); if (!result.has(k)) result.set(k, a[i]); }
    for (let i = 0; i < b.length; i++) { const k = key(b[i]); if (!result.has(k)) result.set(k, b[i]); }
    return [...result.values()];
  }
  function normalize(v, { discovery = true } = {}) {
    if (!object(v) || v.version !== 1 || !Array.isArray(v.playlists)) throw new Error('同步数据格式或版本不兼容');
    const likes = tracks(v.likes);
    const library = tracks(v.library || []);
    const seenIds = new Set();
    const playlists = new Array(v.playlists.length);
    for (let i = 0; i < v.playlists.length; i++) {
      const p = v.playlists[i];
      if (!object(p) || !(text(p.id, 128) && p.id || Number.isSafeInteger(p.id) && p.id > 0)
        || !text(p.title) || !p.title.trim()) throw new Error('歌单数据无效');
      const pid = String(p.id);
      if (seenIds.has(pid)) throw new Error('歌单标识重复');
      seenIds.add(pid);
      const out = { id: p.id, title: p.title, tracks: tracks(p.tracks) };
      if (Number.isFinite(p.createdAt)) out.createdAt = p.createdAt;
      if (text(p.desc, 8192)) out.desc = p.desc;
      if (typeof p.cover === 'string' && /^(https?:\/\/|data:image\/(png|jpeg|webp);base64,)/i.test(p.cover)) out.cover = p.cover;
      playlists[i] = out;
    }
    const out = { version: 1, likes, library, playlists };
    if (v.recommendation !== undefined) out.recommendation = recommendation.syncState(v.recommendation);
    if (discovery && v.discoveryRecommendation !== undefined) out.discoveryRecommendation = recommendation.syncState(v.discoveryRecommendation);
    return out;
  }
  const reconcileRec = (b, l, r) => recommendation.reconcileNormalized
    ? recommendation.reconcileNormalized(b, l, r)
    : recommendation.reconcile(b, l, r);
  function mergeNormalized(local, remote, { discovery = true } = {}) {
    const playlists = new Map();
    for (let i = 0; i < local.playlists.length; i++) playlists.set(String(local.playlists[i].id), local.playlists[i]);
    for (let i = 0; i < remote.playlists.length; i++) {
      const p = remote.playlists[i], pid = String(p.id), existing = playlists.get(pid);
      playlists.set(pid, existing
        ? { ...p, ...existing, tracks: uniquePair(existing.tracks, p.tracks, trackKey) } : p);
    }
    const out = {
      version: 1,
      likes: uniquePair(local.likes, remote.likes, trackKey),
      library: uniquePair(local.library, remote.library, trackKey),
      playlists: [...playlists.values()],
    };
    const rec = reconcileRec(undefined, local.recommendation, remote.recommendation);
    if (rec !== undefined) out.recommendation = rec;
    if (discovery) {
      const drec = reconcileRec(undefined, local.discoveryRecommendation, remote.discoveryRecommendation);
      if (drec !== undefined) out.discoveryRecommendation = drec;
    }
    return out;
  }
  function merge(a, b, options = {}) {
    return mergeNormalized(normalize(a, options), normalize(b, options), options);
  }
  function reconcileNormalized(base, local, remote, options = {}) {
    if (!base) return mergeNormalized(local, remote, options);
    const { discovery = true } = options;
    function list(before, left, right, key, combine, equal) {
      const b = new Map(), l = new Map(), r = new Map();
      const bKeys = new Array(before.length), rKeys = new Array(right.length);
      for (let i = 0; i < before.length; i++) { const k = key(before[i]); bKeys[i] = k; b.set(k, before[i]); }
      for (let i = 0; i < left.length; i++) l.set(key(left[i]), left[i]);
      for (let i = 0; i < right.length; i++) { const k = key(right[i]); rKeys[i] = k; r.set(k, right[i]); }
      // Prefer a changed remote order; otherwise keep the local order.
      let remoteOrderUnchanged = true, ri = 0;
      for (let i = 0; i < bKeys.length; i++) {
        const k = bKeys[i];
        if (!r.has(k)) continue;
        if (ri >= rKeys.length || rKeys[ri] !== k) { remoteOrderUnchanged = false; break; }
        ri++;
      }
      if (ri !== rKeys.length) remoteOrderUnchanged = false;
      const primary = remoteOrderUnchanged ? l : r;
      const secondary = remoteOrderUnchanged ? r : l;
      const out = [];
      const emit = (k) => {
        const hasB = b.has(k), hasL = l.has(k), hasR = r.has(k);
        if (hasB && (!hasL || !hasR)) return;
        if (!hasL) { out.push(r.get(k)); return; }
        if (!hasR) { out.push(l.get(k)); return; }
        const bv = b.get(k), lv = l.get(k), rv = r.get(k);
        out.push(combine ? combine(bv, lv, rv) : (bv !== undefined && equal(bv, rv)) ? lv : rv);
      };
      for (const k of primary.keys()) emit(k);
      for (const k of secondary.keys()) if (!primary.has(k)) emit(k);
      return out;
    }
    const playlists = list(base.playlists, local.playlists, remote.playlists, (p) => String(p.id), (b, l, r) => {
      const result = { ...l };
      for (const field of ['title', 'desc', 'cover', 'createdAt']) {
        if (b && b[field] !== r[field]) {
          if (r[field] === undefined) delete result[field]; else result[field] = r[field];
        }
      }
      result.tracks = list(b?.tracks || [], l.tracks, r.tracks, trackKey, null, tracksEqual);
      return result;
    });
    const out = {
      version: 1,
      likes: list(base.likes, local.likes, remote.likes, trackKey, null, tracksEqual),
      library: list(base.library, local.library, remote.library, trackKey, null, tracksEqual),
      playlists,
    };
    const rec = reconcileRec(base.recommendation, local.recommendation, remote.recommendation);
    if (rec !== undefined) out.recommendation = rec;
    if (discovery) {
      const drec = reconcileRec(base.discoveryRecommendation, local.discoveryRecommendation, remote.discoveryRecommendation);
      if (drec !== undefined) out.discoveryRecommendation = drec;
    }
    return out;
  }
  // First contact is additive. Later exchanges compare with the last shared copy,
  // so a removal is distinguishable from a song the other device has never seen.
  function reconcile(base, local, remote, options = {}) {
    const nLocal = options._preNormalizedLocal ? local : normalize(local, options);
    const nRemote = normalize(remote, options);
    if (!base) return mergeNormalized(nLocal, nRemote, options);
    return reconcileNormalized(normalize(base, options), nLocal, nRemote, options);
  }
  function libraryCount(value) {
    const keys = new Set();
    const likes = value.likes || [], lib = value.library || [];
    for (let i = 0; i < likes.length; i++) keys.add(trackKey(likes[i]));
    for (let i = 0; i < lib.length; i++) keys.add(trackKey(lib[i]));
    return keys.size;
  }
  const profileCount = (library) => [library.recommendation, library.discoveryRecommendation]
    .reduce((count, state) => count + (state ? state.profiles.length + 1 : 0), 0);
  function privateIPv4(address) {
    const parts = String(address).split('.');
    if (parts.length !== 4 || parts.some((s) => !/^(0|[1-9]\d{0,2})$/.test(s) || +s > 255)) return false;
    const [a, b] = parts.map(Number);
    return a === 10 || a === 127 || a === 192 && b === 168 || a === 172 && b >= 16 && b <= 31 || a === 169 && b === 254;
  }
  function endpoint(value) {
    const input = String(value || '').trim().replace(/^http:\/\//i, '').replace(/\/$/, '');
    const match = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(input);
    if (!match || !privateIPv4(match[1]) || +match[2] < 1 || +match[2] > 65535) throw new Error('请输入电脑显示的局域网地址和端口，例如 192.168.1.10:43821');
    return `http://${match[1]}:${Number(match[2])}`;
  }
  return { normalize, merge, reconcile, libraryCount, profileCount, trackKey, privateIPv4, endpoint };
});
