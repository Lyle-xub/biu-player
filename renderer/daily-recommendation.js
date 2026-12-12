/* Pure, shared daily selection and metadata rules. No model or platform runtime. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./music-dictionary'));
  else root.BiuDaily = factory(root.BiuMusicDictionary);
})(typeof window === 'object' ? window : this, function (dictionaryData) {
  // Hermes delegates localeCompare to Android ICU. Reuse its native collator
  // instead of allocating one per comparison during large sync/profile sorts.
  const compareText = typeof Intl !== 'undefined' && Intl.Collator
    ? new Intl.Collator().compare : (a, b) => a.localeCompare(b);
  const DAY = 86400000;
  const SOURCE = 'music-catalog-v3';
  const NEEDS_NFKC_OR_HTML = /[^\x20-\x7e\u4e00-\u9fff]|</;
  const clean = (v, max = 500) => {
    const s = typeof v === 'string' ? v : String(v || '');
    if (!s) return '';
    if (!NEEDS_NFKC_OR_HTML.test(s)) return s.trim().slice(0, max);
    return s.normalize('NFKC').replace(/<[^>]*>/g, '').trim().slice(0, max);
  };
  const key = (v) => clean(v, 80).toLowerCase();
  const MUSIC = new Set([3, 28, 29, 30, 31, 59, 130, 193, 194, 243, 244, 265, 267]);
  const PROMO = /商务|合作联系|加群|公众号|关注.*点赞|一键三连|征集令|音乐分享官|活动投稿|创作激励/;
  const dictionary = dictionaryData.entries;
  const aliases = new Map(dictionary.flatMap(([type, name, ...words]) => [name, ...words].map((v) => [dictionaryData.normalized(v), { type, name }])));
  const isNoiseKey = dictionaryData.isNoiseKey || ((k) => dictionaryData.isNoise(k));
  const isFormatKey = dictionaryData.isFormatKey || ((k) => dictionaryData.isFormat(k));
  const canonical = (name) => aliases.get(dictionaryData.normalized(name))?.name || clean(name, 40);
  const category = (name) => {
    const k = dictionaryData.normalized(name);
    return isNoiseKey(k) ? 'noise' : aliases.get(k)?.type || (isFormatKey(k) ? 'format' : 'tag');
  };
  const escaped = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const NEGATION_RE = /(不是|并非|不要|告别|非|not\s+)\s*$/i;
  function compileContains(term) {
    const pattern = /[a-z]/i.test(term) ? `(^|[^a-z0-9])(${escaped(term)})(?=$|[^a-z0-9])` : escaped(term);
    return new RegExp(pattern, 'i');
  }
  function containsWith(text, regex) {
    const match = regex.exec(text);
    if (!match) return false;
    const start = match.index + (match.length === 3 ? match[1].length : 0);
    return !NEGATION_RE.test(text.slice(Math.max(0, start - 8), start));
  }
  function contains(text, term) {
    return containsWith(text, compileContains(term));
  }
  function labels(track) {
    const raw = typeof track.tag === 'string' ? track.tag.split(',') : Array.isArray(track.tags) ? track.tags : null;
    if (!raw || !raw.length) return [];
    const out = [];
    for (let i = 0; i < raw.length && out.length < 30; i++) {
      const v = raw[i];
      const name = clean(typeof v === 'string' ? v : v?.name || v?.tag_name, 40);
      if (name) out.push(name);
    }
    return out;
  }
  const words = [...new Set(dictionary.flatMap((row) => row.slice(1)))].sort((a, b) => b.length - a.length);
  // Two compiled scans rather than hundreds of regex passes per title on low-end phones.
  const matchers = [
    new RegExp(`(^|[^a-z0-9])(${words.filter((v) => /[a-z]/i.test(v)).map(escaped).join('|')})(?=$|[^a-z0-9])`, 'gi'),
    new RegExp(`(${words.filter((v) => !/[a-z]/i.test(v)).map(escaped).join('|')})`, 'gi'),
  ];
  const scanCache = new Map();
  function scan(text) {
    if (!text) return [];
    const hit = scanCache.get(text);
    if (hit !== undefined) return hit;
    const occupied = [], result = [], matches = [];
    for (const regex of matchers) {
      regex.lastIndex = 0;
      let match;
      while ((match = regex.exec(text))) {
        const word = match[match.length - 1], item = aliases.get(dictionaryData.normalized(word));
        const start = match.index + (match.length === 3 ? match[1].length : 0), end = start + word.length;
        matches.push({ type: item.type, name: item.name, start, end });
      }
    }
    if (matches.length > 1) matches.sort((a, b) => (b.end - b.start) - (a.end - a.start));
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      if (NEGATION_RE.test(text.slice(Math.max(0, m.start - 8), m.start))) continue;
      let overlap = false;
      for (let j = 0; j < occupied.length; j++) {
        if (m.start < occupied[j][1] && m.end > occupied[j][0]) { overlap = true; break; }
      }
      if (overlap) continue;
      occupied.push([m.start, m.end]);
      result.push({ type: m.type, name: m.name });
    }
    if (text.length <= 200) {
      if (scanCache.size >= 4000) scanCache.delete(scanCache.keys().next().value);
      scanCache.set(text, result);
    }
    return result;
  }
  const extractionCache = new Map();
  function extract(track, ignored = []) {
    const trackLabels = labels(track);
    const rawDesc = track.desc || track.description || '';
    const cacheKey = `${track.title || ''}\0${rawDesc}\0${trackLabels.join('\x1f')}\0${ignored.length ? ignored.join('\x1f') : ''}`;
    const cached = extractionCache.get(cacheKey);
    if (cached) return cached;
    const exclude = ignored.length ? new Set(ignored.map((v) => key(canonical(v)))) : null;
    const found = new Map();
    function add(name, source, confidence, type, preNorm) {
      const nk = preNorm !== undefined ? preNorm : dictionaryData.normalized(name);
      const alias = aliases.get(nk);
      const canon = alias ? alias.name : clean(name, 40);
      if (!canon) return;
      const t = type !== undefined ? type : (isNoiseKey(nk) ? 'noise' : alias ? alias.type : isFormatKey(nk) ? 'format' : 'tag');
      if (t === 'noise') return;
      const ck = alias ? dictionaryData.normalized(canon) : nk;
      if (isNoiseKey(ck)) return;
      const k = canon.toLowerCase();
      if (exclude && exclude.has(k)) return;
      const prev = found.get(k);
      if (!prev || prev.confidence < confidence) found.set(k, { name: canon, type: t, source, confidence });
    }
    for (let i = 0; i < trackLabels.length; i++) {
      const parts = trackLabels[i].split(/[,，、;；|/·]/);
      for (let j = 0; j < parts.length; j++) {
        const name = parts[j].trim();
        if (!name) continue;
        const nk = dictionaryData.normalized(name);
        const alias = aliases.get(nk);
        const type = isNoiseKey(nk) ? 'noise' : alias ? alias.type : isFormatKey(nk) ? 'format' : 'tag';
        const hits = scan(name);
        if (type !== 'tag' || !hits.length) add(name, '标签', type === 'tag' ? 0.35 : 1, type, nk);
        for (let h = 0; h < hits.length; h++) add(hits[h].name, '标签', 1, hits[h].type);
      }
    }
    const title = clean(track.title);
    if (title) {
      const titleHits = scan(title);
      for (let h = 0; h < titleHits.length; h++) add(titleHits[h].name, '标题', 0.85, titleHits[h].type);
    }
    if (rawDesc) {
      const desc = clean(rawDesc, 3000).split(/\n|[。；]/)
        .filter((line) => !PROMO.test(line)).join('\n').replace(/https?:\/\/\S+/g, '');
      const descHits = scan(desc);
      for (let h = 0; h < descHits.length; h++) {
        const v = descHits[h];
        add(v.name, '简介', v.type === 'artist' ? 0.25 : 0.4, v.type);
      }
    }
    const result = [...found.values()];
    if (extractionCache.size >= 4000) extractionCache.delete(extractionCache.keys().next().value);
    extractionCache.set(cacheKey, result);
    return result;
  }
  const semantic = (track, ignored) => extract(track, ignored).filter((v) => v.type !== 'format');
  const COMP_ZH_RE = /歌单|合集|精选集|串烧|连播|全专|整专|整张专辑|专辑完整版|完整专辑|专辑全曲|全碟/i;
  const COMP_EN_RE = /\b(playlist|compilation|medley|non[ -]?stop|full album|complete album|entire album|greatest hits|best of|dj[ -]?set|dj[ -]?mix)\b/i;
  const COMP_MIX_RE = /\bmix(?:es)?\b/i;
  const COMP_MIX_OK_RE = /\b(little mix|original mix|radio mix|extended mix|club mix|vocal mix|instrumental mix|dub mix|single mix|album mix)\b/i;
  const textIsComp = (text) => COMP_ZH_RE.test(text) || COMP_EN_RE.test(text) || (COMP_MIX_RE.test(text) && !COMP_MIX_OK_RE.test(text));
  function isCompilation(track) {
    if (!track || typeof track !== 'object') return false;
    // Look at the video's own title/tags, not an introduction mentioning an album.
    if (textIsComp(clean(track.title))) return true;
    const ls = labels(track);
    for (let i = 0; i < ls.length; i++) if (textIsComp(ls[i])) return true;
    return false;
  }
  const durationOf = (track) => track?.isSegment && Number.isFinite(track.from) && Number.isFinite(track.to)
    ? Math.max(0, track.to - track.from) : Math.max(0, Number(track?.duration) || 0);
  const withinDuration = (track, range) => Number.isFinite(durationOf(track)) && durationOf(track) > 0
    && durationOf(track) >= range.min && durationOf(track) <= range.max;
  const dayKey = (at = Date.now()) => { const d = new Date(at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const hash = (text) => { let h = 2166136261; const s = String(text); for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; };
  function songInfo(value) {
    if (!value || typeof value.title !== 'string' || !Array.isArray(value.artists)) return null;
    const list = (v) => [...new Set((Array.isArray(v) ? v : []).filter(x => typeof x === 'string').map(x => clean(x, 100)).filter(Boolean))].slice(0, 8);
    const out = { title: clean(value.title, 150), artists: list(value.artists), aliases: list(value.aliases), artistAliases: list(value.artistAliases) };
    if (!out.title || !out.artists.length) return null;
    if (['netease', 'qq'].includes(value.source) && /^[a-zA-Z0-9]+$/.test(String(value.id || ''))) {
      out.source = value.source; out.id = String(value.id).slice(0, 60);
    }
    return out;
  }
  const songText = value => clean(value, 200).toLowerCase().replace(/&amp;/g, '&')
    .replace(/[（(][^()（）]*(?:live|remaster|version|mix|现场|版)[^()（）]*[）)]/gi, '')
    .replace(/[\s\p{P}\p{S}]/gu, '');
  function songKeys(track) {
    const song = songInfo(track?.song);
    if (!song) return [];
    const names = [song.title, ...song.aliases].map(songText).filter(Boolean);
    const artists = [...song.artists, ...song.artistAliases].map(songText).filter(Boolean);
    return [...new Set([...(song.id ? [`${song.source}:${song.id}`] : []),
      ...names.flatMap(name => artists.map(artist => `song:${name}:${artist}`))])].slice(0, 40);
  }
  const finiteNonNeg = (v, fallback = 0) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : fallback; };
  function recentSongs(value, now = Date.now()) {
    const records = new Map();
    const remember = (k, at) => {
      if (typeof k !== 'string' || k.length > 420 || !/^(song|netease|qq):/.test(k)
        || !Number.isFinite(at) || at > now + DAY || now - at >= 7 * DAY) return;
      const prev = records.get(k);
      if (prev === undefined || at > prev) records.set(k, at);
    };
    if (Array.isArray(value.shownSongs)) {
      for (const v of value.shownSongs) if (v) remember(v.key, v.at);
    }
    if (Array.isArray(value.days)) {
      for (const day of value.days) {
        const at = Number(day?.generatedAt) || new Date(day?.date + 'T00:00:00').getTime();
        if (Array.isArray(day?.tracks)) for (const t of day.tracks) for (const k of songKeys(t)) remember(k, at);
      }
    }
    return [...records].map(([key, at]) => ({ key, at })).sort((a, b) => a.at - b.at || compareText(a.key, b.key));
  }
  const hasNumVal = (v) => (typeof v === 'number' || typeof v === 'string' && v.trim() !== '') && Number.isFinite(Number(v));
  function compact(t) {
    if (!t || typeof t.bvid !== 'string' || !/^BV\w{1,38}$/.test(t.bvid) || t.isLive) return null;
    const dur = Number(t.duration);
    const tid = Number(t.tid || t.typeid);
    const at = Number(t.at);
    const out = { bvid: t.bvid, title: clean(t.title), up: clean(t.up || t.owner?.name, 100),
      mid: clean(t.mid || t.owner?.mid, 40), pic: typeof t.pic === 'string' && /^https?:\/\//i.test(t.pic) ? clean(t.pic, 2048) : '',
      duration: Number.isFinite(dur) && dur > 0 ? dur : 0, tid: Number.isFinite(tid) ? tid : 0, tags: labels(t),
      desc: clean(t.desc || t.description, 1500), at: Number.isFinite(at) && at > 0 ? at : Date.now() };
    if (hasNumVal(t.cid)) out.cid = Number(t.cid);
    if (hasNumVal(t.aid)) out.aid = Number(t.aid);
    if (t.isSegment && Number.isFinite(t.from) && Number.isFinite(t.to) && t.from >= 0 && t.to > t.from) {
      out.isSegment = true; out.from = t.from; out.to = t.to;
      if (t.parentBvid != null) out.parentBvid = clean(t.parentBvid);
      if (t.parentTitle != null) out.parentTitle = clean(t.parentTitle);
      if (t.parentUp != null) out.parentUp = clean(t.parentUp);
      if (t.parentMid != null) out.parentMid = clean(t.parentMid);
    }
    const song = songInfo(t.song);
    if (song) out.song = song;
    if (t.recommendationReason) out.recommendationReason = clean(t.recommendationReason, 240);
    if (Array.isArray(t.matchedTags)) out.matchedTags = t.matchedTags.map((v) => clean(v, 40)).slice(0, 5);
    return out;
  }
  const unique = (items, getKey) => {
    const m = new Map();
    for (let i = 0; i < items.length; i++) m.set(getKey(items[i]), items[i]);
    return [...m.values()];
  };
  function recentShown(value, now = Date.now()) {
    // Separate exposure history survives replacing today's queue and switching
    // profiles. Migrate old saved queues before they are replaced, including v1.
    const shown = new Map();
    const remember = (bvid, at) => {
      if (typeof bvid !== 'string' || !/^BV\w+$/.test(bvid) || bvid.length > 40 || !Number.isFinite(at)
        || at > now + DAY || now - at >= 7 * DAY) return;
      const prev = shown.get(bvid);
      if (prev === undefined || at > prev) shown.set(bvid, at);
    };
    if (Array.isArray(value.shown)) {
      for (const v of value.shown) if (v) remember(v.bvid, v.at);
    }
    if (Array.isArray(value.days)) {
      for (const v of value.days) {
        const at = Number(v?.generatedAt) || new Date(v?.date + 'T00:00:00').getTime();
        if (Array.isArray(v?.tracks)) for (const t of v.tracks) remember(t?.bvid, at);
      }
    }
    return [...shown].map(([bvid, at]) => ({ bvid, at })).sort((a, b) => a.at - b.at || compareText(a.bvid, b.bvid));
  }
  const FIXED_DURATION = { min: 60, max: 600, at: 0 };
  const isRejectedTrack = (t) => isCompilation(t) || !withinDuration(t, FIXED_DURATION);
  function normalizeCore(value = {}, strictTracks = false) {
    // Fixed single-track eligibility; old editable ranges no longer affect selection.
    const duration = { min: 60, max: 600, at: 0 };
    const rules = (list) => {
      const m = new Map();
      if (Array.isArray(list)) {
        for (const v of list) {
          if (!v || typeof v.name !== 'string') continue;
          const name = clean(v.name, 40);
          if (!name) continue;
          m.set(name.toLowerCase(), { name, active: v.active !== false, at: finiteNonNeg(v.at) });
        }
      }
      const arr = [...m.values()];
      return arr.length > 200 ? arr.slice(-200) : arr;
    };
    const eventMap = new Map();
    if (Array.isArray(value.events)) {
      for (const v of value.events) {
        if (!v || typeof v.id !== 'string') continue;
        const tr = compact(v.track);
        if (!tr) {
          if (strictTracks) throw new Error('每日推荐同步数据无效');
          continue;
        }
        const id = clean(v.id, 100);
        if (!id) continue;
        const sec = Number(v.seconds);
        eventMap.set(id, { id, track: tr, at: finiteNonNeg(v.at),
          seconds: Number.isFinite(sec) ? Math.max(0, Math.min(14400, sec)) : 0, manual: !!v.manual, search: !!v.search });
      }
    }
    const events = [...eventMap.values()].sort((a, b) => a.at - b.at || compareText(a.id, b.id));
    const slicedEvents = events.length > 4000 ? events.slice(-4000) : events;
    const dayMap = new Map();
    if (Array.isArray(value.days)) {
      for (const v of value.days) {
        if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v.date) || typeof v.profileId !== 'string') continue;
        const profileId = clean(v.profileId, 40);
        const rawTracks = Array.isArray(v.tracks) ? v.tracks : [];
        let hasRejected = false;
        const trMap = new Map();
        for (const rawT of rawTracks) {
          const ct = compact(rawT);
          if (!ct) {
            if (strictTracks) throw new Error('每日推荐同步数据无效');
            if (isRejectedTrack(rawT)) hasRejected = true;
            continue;
          }
          if (isRejectedTrack(rawT) || isRejectedTrack(ct)) { hasRejected = true; continue; }
          trMap.set(ct.bvid, ct);
        }
        const dayTracks = [...trMap.values()].slice(0, 24);
        const roundsNum = Number(v.rounds);
        const dayObj = {
          date: v.date, profileId, profileName: clean(v.profileName, 40),
          source: v.source === SOURCE ? SOURCE : '',
          generatedAt: finiteNonNeg(v.generatedAt), updatedAt: finiteNonNeg(v.updatedAt),
          tracks: dayTracks,
          complete: !!v.complete && !hasRejected && dayTracks.length >= 15,
          rounds: hasRejected ? 0 : (Number.isFinite(roundsNum) ? Math.max(0, Math.min(100, roundsNum)) : 0),
          error: clean(v.error, 180),
          themes: (Array.isArray(v.themes) ? v.themes : []).map((x) => clean(x, 40)).slice(0, 3),
        };
        dayMap.set(`${v.date}:${profileId}`, dayObj);
      }
    }
    const days = [...dayMap.values()].sort((a, b) => compareText(a.date, b.date) || compareText(a.profileId, b.profileId));
    const slicedDays = days.length > 28 ? days.slice(-28) : days;
    const candMap = new Map();
    if (Array.isArray(value.candidates)) {
      for (const rawC of value.candidates) {
        const ct = compact(rawC);
        if (!ct) {
          if (strictTracks) throw new Error('每日推荐同步数据无效');
          continue;
        }
        candMap.set(ct.bvid, ct);
      }
    }
    const candidates = [...candMap.values()].sort((a, b) => a.at - b.at || compareText(a.bvid, b.bvid));
    const slicedCandidates = candidates.length > 600 ? candidates.slice(-600) : candidates;
    const now = Date.now();
    return { version: 1, duration, profileId: clean(value.profileId || 'auto', 40), profileAt: finiteNonNeg(value.profileAt),
      ignored: rules(value.ignored), muted: rules(value.muted), blocked: rules(value.blocked),
      events: slicedEvents, days: slicedDays,
      shown: recentShown(value, now), shownSongs: recentSongs(value, now),
      candidates: slicedCandidates };
  }
  const normalize = (value = {}) => normalizeCore(value, false);
  function validate(value) {
    if (value === undefined) return normalize();
    if (!value || value.version !== 1 || typeof value.profileId !== 'string'
      || value.duration !== undefined && (!value.duration || !Number.isFinite(value.duration.min) || !Number.isFinite(value.duration.max)
        || value.duration.min < 0 || value.duration.max <= value.duration.min || value.duration.max > 7200 || !Number.isFinite(value.duration.at))
      || ['ignored', 'muted', 'blocked', 'events', 'days', 'candidates'].some((k) => !Array.isArray(value[k]))
      || value.events.length > 4000 || value.candidates.length > 600 || value.days.length > 28
      || value.shown !== undefined && (!Array.isArray(value.shown) || value.shown.some((v) => !v || typeof v.bvid !== 'string'
        || !/^BV\w+$/.test(v.bvid) || v.bvid.length > 40 || !Number.isFinite(v.at) || v.at < 0))
      || value.shownSongs !== undefined && (!Array.isArray(value.shownSongs) || value.shownSongs.some(v => !v || typeof v.key !== 'string' || v.key.length > 420 || !/^(song|netease|qq):/.test(v.key) || !Number.isFinite(v.at) || v.at < 0))
      || ['ignored', 'muted', 'blocked'].some((k) => value[k].length > 200 || value[k].some((v) => !v || typeof v.name !== 'string' || v.name.length > 40 || !Number.isFinite(v.at)))
      || value.events.some((v) => !v || typeof v.id !== 'string' || !Number.isFinite(v.at) || !Number.isFinite(v.seconds))
      || value.days.some((v) => !v || !Array.isArray(v.tracks) || v.tracks.length > 24 || !/^\d{4}-\d{2}-\d{2}$/.test(v.date) || typeof v.profileId !== 'string' || !Number.isFinite(v.generatedAt))) throw new Error('每日推荐同步数据无效');
    return normalizeCore(value, true);
  }
  const activeRules = (rules) => rules.filter((v) => v.active).map((v) => v.name);
  function sameRule(x, y) { return x === y || (x.name === y.name && x.active === y.active && x.at === y.at); }
  function sameAtItem(x, y, idField) { return x === y || (x[idField] === y[idField] && x.at === y.at); }
  function mergeNormalized(a, b) {
    const later = (x, y, field = 'at') => {
      if (x === y) return x;
      if (x[field] !== y[field]) return x[field] > y[field] ? x : y;
      return JSON.stringify(x) > JSON.stringify(y) ? x : y;
    };
    const join = (x, y, id, combine) => {
      const m = new Map();
      for (let i = 0; i < x.length; i++) m.set(id(x[i]), x[i]);
      for (let i = 0; i < y.length; i++) {
        const v = y[i], k = id(v), prev = m.get(k);
        m.set(k, prev !== undefined ? combine(prev, v) : v);
      }
      return [...m.values()];
    };
    const joinRules = (x, y) => {
      const arr = join(x, y, (v) => v.name.toLowerCase(), (l, r) => sameRule(l, r) ? l : later(l, r));
      return arr.length > 200 ? arr.slice(-200) : arr;
    };
    const chooseProfile = a.profileAt !== b.profileAt
      ? (a.profileAt > b.profileAt ? a : b)
      : (a.profileId === b.profileId ? a : (a.profileId > b.profileId ? a : b));
    const events = join(a.events, b.events, (v) => v.id, (x, y) => {
      if (x === y) return x;
      const win = later(x, y), maxSec = Math.max(x.seconds, y.seconds);
      return win.seconds === maxSec ? win : { ...win, seconds: maxSec };
    }).sort((x, y) => x.at - y.at || compareText(x.id, y.id));
    const candidates = join(a.candidates, b.candidates, (v) => v.bvid, later)
      .sort((x, y) => x.at - y.at || compareText(x.bvid, y.bvid));
    const days = join(a.days, b.days, (v) => `${v.date}:${v.profileId}`, (x, y) => {
      if (x === y) return x;
      if (x.generatedAt !== y.generatedAt) return later(x, y, 'generatedAt');
      return later(x, y, 'updatedAt');
    }).sort((x, y) => compareText(x.date, y.date) || compareText(x.profileId, y.profileId));
    const now = Date.now();
    const rawShown = join(a.shown, b.shown, (v) => v.bvid, (l, r) => sameAtItem(l, r, 'bvid') ? l : later(l, r));
    const rawShownSongs = join(a.shownSongs, b.shownSongs, (v) => v.key, (l, r) => sameAtItem(l, r, 'key') ? l : later(l, r));
    const slicedDays = days.length > 28 ? days.slice(-28) : days;
    return {
      version: 1,
      duration: { min: 60, max: 600, at: 0 },
      profileId: chooseProfile.profileId,
      profileAt: chooseProfile.profileAt,
      ignored: joinRules(a.ignored, b.ignored),
      muted: joinRules(a.muted, b.muted),
      blocked: joinRules(a.blocked, b.blocked),
      events: events.length > 4000 ? events.slice(-4000) : events,
      days: slicedDays,
      shown: recentShown({ shown: rawShown, days: slicedDays }, now),
      shownSongs: recentSongs({ shownSongs: rawShownSongs, days: slicedDays }, now),
      candidates: candidates.length > 600 ? candidates.slice(-600) : candidates,
    };
  }
  function merge(left, right) {
    return mergeNormalized(normalize(left), normalize(right));
  }
  function observe(state, items) {
    if (!Array.isArray(items) || !items.length) return state;
    const candMap = new Map();
    if (Array.isArray(state.candidates)) for (const c of state.candidates) candMap.set(c.bvid, c);
    let added = false;
    for (const item of items) {
      const ct = compact(item);
      if (ct) { candMap.set(ct.bvid, ct); added = true; }
    }
    if (!added) return state;
    const candidates = [...candMap.values()].sort((a, b) => a.at - b.at || compareText(a.bvid, b.bvid));
    return { ...state, candidates: candidates.length > 600 ? candidates.slice(-600) : candidates };
  }
  function rule(state, field, name, active = true) {
    if (!['ignored', 'muted', 'blocked'].includes(field) || !clean(name, 40)) throw new Error('请选择有效标签或视频');
    name = field === 'blocked' ? clean(name, 40) : canonical(name);
    return normalize({ ...state, [field]: [...state[field].filter((v) => key(v.name) !== key(name)), { name, active, at: Date.now() }] });
  }
  function feedback(state, event) {
    const tr = compact(event?.track);
    const id = typeof event?.id === 'string' ? clean(event.id, 100) : '';
    if (!tr || !id) return state;
    const old = state.events.find((v) => v.id === id);
    const rawSec = Number(event.seconds);
    const nextSec = Math.max(old?.seconds || 0, Number.isFinite(rawSec) ? Math.max(0, Math.min(14400, rawSec)) : 0);
    const nextEvent = { id, track: tr, at: finiteNonNeg(event.at), seconds: nextSec, manual: !!event.manual, search: !!event.search };
    const eventMap = new Map();
    for (const ev of state.events) eventMap.set(ev.id, ev);
    eventMap.set(id, nextEvent);
    const events = [...eventMap.values()].sort((a, b) => a.at - b.at || compareText(a.id, b.id));
    const candMap = new Map();
    for (const c of state.candidates) candMap.set(c.bvid, c);
    candMap.set(tr.bvid, tr);
    const candidates = [...candMap.values()].sort((a, b) => a.at - b.at || compareText(a.bvid, b.bvid));
    return {
      ...state,
      candidates: candidates.length > 600 ? candidates.slice(-600) : candidates,
      events: events.length > 4000 ? events.slice(-4000) : events,
    };
  }
  function qualified(event) {
    const duration = event.track.isSegment ? event.track.to - event.track.from : event.track.duration;
    return event.seconds >= (duration > 0 ? Math.min(240, duration * 0.9, Math.max(8, duration * 0.6)) : 60);
  }
  function taste(evidence, daily, now = Date.now()) {
    const ignored = activeRules(daily.ignored), muted = new Set(activeRules(daily.muted).map((v) => key(canonical(v))));
    const records = new Map();
    for (let i = 0; i < evidence.length; i++) {
      const v = evidence[i];
      records.set(v.bvid, {
        track: { bvid: v.bvid, mid: v.owner, title: v.title, desc: v.desc, tags: v.tags },
        weight: v.source === 'likes' ? 5 : v.source === 'playlists' ? 3 : v.source === 'listens' ? 1 : 0,
        at: v.at,
      });
    }
    const dailyPlays = new Map();
    for (let i = 0; i < daily.events.length; i++) {
      const event = daily.events[i];
      if (!qualified(event)) continue;
      const id = `${dayKey(event.at)}:${event.track.bvid}`, count = dailyPlays.get(id) || 0;
      dailyPlays.set(id, count + 1);
      const record = records.get(event.track.bvid) || { track: event.track, weight: 0, at: event.at };
      if (count < 2) record.weight += 1 + (event.search ? 2 : event.manual && count ? 2 : 0);
      record.at = Math.max(record.at, event.at);
      record.track = {
        ...record.track, ...event.track,
        title: event.track.title || record.track.title,
        desc: event.track.desc || record.track.desc,
        tags: record.track.tags?.length ? record.track.tags : event.track.tags,
      };
      records.set(event.track.bvid, record);
    }
    const valid = [];
    for (const v of records.values()) if (v.weight > 0) valid.push(v);
    const owners = new Map(), df = new Map(), long = new Map(), recent = new Map();
    const useCandidates = daily.candidates.length >= 30;
    const validTerms = new Array(valid.length);
    for (let i = 0; i < valid.length; i++) {
      const owner = valid[i].track.mid || valid[i].track.bvid;
      owners.set(owner, (owners.get(owner) || 0) + 1);
      const terms = semantic(valid[i].track, ignored);
      validTerms[i] = terms;
      if (!useCandidates) {
        for (let j = 0; j < terms.length; j++) {
          const tk = key(terms[j].name);
          df.set(tk, (df.get(tk) || 0) + 1);
        }
      }
    }
    const corpusLen = useCandidates ? daily.candidates.length : valid.length;
    if (useCandidates) {
      for (let i = 0; i < daily.candidates.length; i++) {
        const terms = semantic(daily.candidates[i], ignored);
        for (let j = 0; j < terms.length; j++) {
          const tk = key(terms[j].name);
          df.set(tk, (df.get(tk) || 0) + 1);
        }
      }
    }
    for (let i = 0; i < valid.length; i++) {
      const v = valid[i], terms = validTerms[i];
      if (!terms.length) continue;
      const age = Math.max(0, (now - v.at) / DAY);
      const baseW = Math.min(v.weight, 12) / Math.sqrt(terms.length) / Math.sqrt(owners.get(v.track.mid || v.track.bvid));
      const longDecay = Math.max(0.25, 0.5 ** (age / 90));
      const recentDecay = age <= 14 ? 0.5 ** (age / 7) : 0;
      for (let j = 0; j < terms.length; j++) {
        const t = terms[j], tk = key(t.name);
        const idf = Math.min(2, Math.max(0.5, Math.log(1 + corpusLen / (1 + (df.get(tk) || 0)))));
        const score = baseW * t.confidence * idf * (muted.has(tk) ? 0.15 : 1);
        const prevL = long.get(tk);
        if (prevL) prevL.weight += score * longDecay;
        else long.set(tk, { name: t.name, weight: score * longDecay });
        if (recentDecay) {
          const prevR = recent.get(tk);
          if (prevR) prevR.weight += score * recentDecay;
          else recent.set(tk, { name: t.name, weight: score * recentDecay });
        }
      }
    }
    const scaled = (map) => {
      let max = 1;
      for (const entry of map.values()) if (entry.weight > max) max = entry.weight;
      return [...map.values()].map(({ name, weight }) => ({ name, weight: weight / max * 100 }))
        .sort((a, b) => b.weight - a.weight || compareText(a.name, b.name)).slice(0, 30);
    };
    const l = scaled(long), r = scaled(recent), merged = new Map();
    for (const v of l) merged.set(key(v.name), { name: v.name, weight: v.weight * 0.6 });
    for (const v of r) {
      const k = key(v.name), prev = merged.get(k);
      if (prev) prev.weight += v.weight * 0.4;
      else merged.set(k, { name: v.name, weight: v.weight * 0.4 });
    }
    return { long: l, recent: r, tags: scaled(merged).slice(0, 20).map((v) => ({ ...v, weight: Math.max(1, Math.round(v.weight)) })) };
  }
  function select(candidates, state, interest, selected = [], limit = 24, strict = null) {
    const ignored = activeRules(state.ignored), blocked = new Set(activeRules(state.blocked));
    const now = Date.now();
    const previous = new Set(recentShown(state, now).map((v) => v.bvid));
    const played = new Set(state.events.filter((v) => qualified(v) && now - v.at < 7 * DAY).map((v) => v.track.bvid));
    const today = dayKey(now);
    const interests = strict?.tags || interest?.tags || [];
    const prepList = (list) => (list || []).map((v) => ({
      ...v, canonKey: key(canonical(v.name)), cat: category(v.name), regex: compileContains(v.name),
    }));
    const prepInterests = prepList(interests);
    const prepLong = strict ? null : prepList(interest?.long);
    const prepRecent = strict ? null : prepList(interest?.recent);
    const denom = Math.max(100, interests.slice(0, 3).reduce((sum, v) => sum + v.weight, 0));
    const relevance = (list) => list.reduce((sum, v) => sum + v.weight, 0) / denom;
    const matchPrepped = (tTitleClean, termKeySet, labelKeySet, list) => {
      const hits = [];
      for (let i = 0; i < list.length; i++) {
        const v = list[i];
        if (termKeySet.has(v.canonKey) || (labelKeySet && labelKeySet.has(v.canonKey)) || containsWith(tTitleClean, v.regex)) {
          hits.push(v);
        }
      }
      return hits;
    };
    const toTermInfo = (t) => {
      const terms = semantic(t, ignored);
      const nameSet = new Set();
      const keySet = new Set();
      for (let i = 0; i < terms.length; i++) {
        nameSet.add(terms[i].name);
        keySet.add(key(terms[i].name));
      }
      return { terms, nameSet, keySet };
    };
    const used = new Set(), usedTitles = new Set(), out = [];
    const counts = new Map(), primaryCounts = new Map(), unknownCounts = new Map();
    const selectedTermSets = [];
    const recordSelected = (t, termNameSet, hits) => {
      out.push(t);
      used.add(t.bvid);
      if (t.title) usedTitles.add(key(t.title));
      if (t.mid) counts.set(t.mid, (counts.get(t.mid) || 0) + 1);
      selectedTermSets.push(termNameSet);
      if (hits.length) {
        const pk = key(hits[0].name);
        primaryCounts.set(pk, (primaryCounts.get(pk) || 0) + 1);
      }
      if (!strict) {
        for (let i = 0; i < hits.length; i++) {
          if (hits[i].cat === 'tag') {
            const uk = key(hits[i].name);
            unknownCounts.set(uk, (unknownCounts.get(uk) || 0) + 1);
          }
        }
      }
    };
    for (let i = 0; i < selected.length; i++) {
      const t = selected[i];
      const info = toTermInfo(t);
      const labelKeySet = strict ? new Set(labels(t).map((name) => key(canonical(name)))) : null;
      const hits = matchPrepped(clean(t.title), info.keySet, labelKeySet, prepInterests);
      recordSelected(t, info.nameSet, hits);
    }
    const jaccard = (aSet, bSet) => {
      let inter = 0;
      const [small, big] = aSet.size <= bSet.size ? [aSet, bSet] : [bSet, aSet];
      for (const name of small) if (big.has(name)) inter++;
      const union = aSet.size + bSet.size - inter;
      return union > 0 ? inter / union : 0;
    };
    const pool = [];
    const seenCand = new Set();
    const compacted = [];
    for (let i = 0; i < candidates.length; i++) {
      const c = compact(candidates[i]);
      if (c) compacted.push(c);
    }
    const deduped = unique(compacted, (v) => v.bvid);
    for (let i = 0; i < deduped.length; i++) {
      const t = deduped[i];
      if (!MUSIC.has(t.tid) || isCompilation(t) || !withinDuration(t, state.duration)
        || blocked.has(t.bvid) || used.has(t.bvid) || previous.has(t.bvid) || seenCand.has(t.bvid)) continue;
      seenCand.add(t.bvid);
      const info = toTermInfo(t);
      const tTitleClean = clean(t.title);
      const labelKeySet = strict ? new Set(labels(t).map((name) => key(canonical(name)))) : null;
      const hits = matchPrepped(tTitleClean, info.keySet, labelKeySet, prepInterests);
      if ((strict || interests.length) && !hits.length) continue;
      const base = strict
        ? relevance(hits)
        : 0.6 * relevance(matchPrepped(tTitleClean, info.keySet, null, prepLong))
          + 0.3 * relevance(matchPrepped(tTitleClean, info.keySet, null, prepRecent));
      let maxOverlap = 0;
      for (let j = 0; j < selectedTermSets.length; j++) {
        const ov = jaccard(info.nameSet, selectedTermSets[j]);
        if (ov > maxOverlap) maxOverlap = ov;
      }
      pool.push({
        t, nameSet: info.nameSet, hits,
        primaryKey: hits.length ? key(hits[0].name) : null,
        unknownKeys: strict ? null : hits.filter((v) => v.cat === 'tag').map((v) => key(v.name)),
        titleKey: t.title ? key(t.title) : '',
        base: base + (played.has(t.bvid) ? -0.2 : 0.1),
        tie: (hash(today + t.bvid) % 1000) / 100000,
        maxOverlap,
      });
    }
    const primaryCap = Math.ceil(limit / Math.min(3, Math.max(1, interests.length)));
    const unknownCap = Math.ceil(limit / 6);
    while (pool.length && out.length < limit) {
      const lastMid = out.length ? out[out.length - 1].mid : '';
      let bestIdx = -1, bestScore = -Infinity;
      let write = 0;
      for (let i = 0; i < pool.length; i++) {
        const item = pool[i];
        if ((item.t.mid && (counts.get(item.t.mid) || 0) >= 2)
          || (interests.length >= 2 && item.primaryKey && (primaryCounts.get(item.primaryKey) || 0) >= primaryCap)) continue;
        if (!strict && item.unknownKeys && item.unknownKeys.length) {
          let blockedUnknown = false;
          for (let j = 0; j < item.unknownKeys.length; j++) {
            if ((unknownCounts.get(item.unknownKeys[j]) || 0) >= unknownCap) { blockedUnknown = true; break; }
          }
          if (blockedUnknown) continue;
        }
        pool[write] = item;
        const repetition = item.primaryKey ? (primaryCounts.get(item.primaryKey) || 0) : 0;
        const sc = item.base / (1 + repetition * 0.4) - 0.25 * item.maxOverlap
          - (item.t.mid && lastMid === item.t.mid ? 0.2 : 0) + item.tie;
        if (sc > bestScore) { bestScore = sc; bestIdx = write; }
        write++;
      }
      pool.length = write;
      if (bestIdx < 0) break;
      const chosen = pool[bestIdx];
      pool.splice(bestIdx, 1);
      // Exact normalized titles catch duplicate uploads; do not guess unknown song identities.
      if (chosen.titleKey && usedTitles.has(chosen.titleKey)) continue;
      const picked = { ...chosen.t, matchedTags: chosen.hits.slice(0, 3).map((v) => v.name),
        recommendationReason: chosen.hits.length ? `与你的兴趣匹配 · ${chosen.hits.slice(0, 2).map((v) => v.name).join(' / ')}` : '音乐发现 · 建立你的收听画像' };
      recordSelected(picked, chosen.nameSet, chosen.hits);
      // Incrementally update maxOverlap for remaining pool items against only the newly added track.
      for (let i = 0; i < pool.length; i++) {
        const ov = jaccard(pool[i].nameSet, chosen.nameSet);
        if (ov > pool[i].maxOverlap) pool[i].maxOverlap = ov;
      }
    }
    return out;
  }
  function selectSongs(items, state, selected = [], limit = 24, artistLimit = 2) {
    const now = Date.now();
    const videos = new Set([...recentShown(state, now).map(v => v.bvid), ...activeRules(state.blocked), ...selected.map(v => v.bvid)]);
    const identities = new Set([...recentSongs(state, now).map(v => v.key), ...selected.flatMap(songKeys)]);
    const artists = new Map();
    selected.forEach(t => { const k = songText(t.song?.artists?.[0]); if(k) artists.set(k,(artists.get(k)||0)+1); });
    const out = [...selected];
    for (const item of items) {
      const t = compact(item), keys = songKeys(t);
      if (!t || !keys.length || videos.has(t.bvid) || keys.some(k => identities.has(k)) || !withinDuration(t,state.duration)) continue;
      const artist = songText(t.song.artists[0]);
      if ((artists.get(artist)||0) >= artistLimit) continue;
      out.push(t); videos.add(t.bvid); keys.forEach(k=>identities.add(k)); artists.set(artist,(artists.get(artist)||0)+1);
      if(out.length >= limit) break;
    }
    return out;
  }
  function current(state, at = Date.now()) { return state.days.find((v) => v.date === dayKey(at) && v.profileId === state.profileId); }
  function tracker(record) {
    let session = null, last = null, saved = 0;
    const flush = () => { if (session && session.seconds > saved) { saved = session.seconds; Promise.resolve(record({ ...session })).catch(() => {}); } };
    return {
      start(track, { manual = false, search = false } = {}) { flush(); const t = compact(track); session = t ? { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`, track: t, at: Date.now(), seconds: 0, manual, search } : null; last = null; saved = 0; },
      tick(position, playing) {
        const now = Date.now();
        if (session && playing && last?.playing) {
          const wall = (now - last.at) / 1000, delta = position - last.position;
          if (wall > 0 && wall < 10 && delta > 0 && delta <= wall * 1.5 + 0.5) session.seconds += Math.min(wall, delta);
          if (session.seconds - saved >= 30 || qualified(session) && saved === 0) flush();
        }
        last = { position, playing, at: now };
      }, flush,
    };
  }
  return { extract, semantic, canonical, category, compact, normalize, validate, merge, mergeNormalized, observe, rule, feedback, qualified,
    songInfo, songKeys, songText, recentSongs, recentShown, selectSongs, taste, select, current, dayKey, hash, activeRules, tracker, isCompilation, durationOf, withinDuration, SOURCE };
});
