import * as bili from '../api/bili';
import { attachLyricInterludes } from './lyricMotion';
import { segmentRange } from './track';

// B 站字幕常用音符包裹正文；播放器与系统歌词共用同一清洗和匹配路径。
export const cleanLyricText = (text) => String(text || '')
  .replace(/^[\s♪♫♬♩♭♮♯]+|[\s♪♫♬♩♭♮♯]+$/gu, '')
  .trim();

const LYRIC_CACHE_MAX = 32;
const lyricCache = new Map();
const lyricInflight = new Map();

function lyricCacheKey(track, setting) {
  const ref = track.lyricRef && setting?.match !== null
    ? `${track.lyricRef.lrcSource || track.lyricRef.source || ''}:${track.lyricRef.songmid || track.lyricRef.id || ''}`
    : (setting?.match === null ? 'nomatch' : '');
  const range = segmentRange(track);
  return `${track.bvid || ''}:${track.cid || 0}:${range ? `${range.from}-${range.to}` : ''}:${track.title || ''}:${track.up || ''}:${track.duration || 0}:${ref}`;
}

async function fetchTrackLyricsUncached(track, setting) {
  let lines = null;
  if (track.lyricRef && setting?.match !== null) {
    lines = await bili.lyricForMatch(track.lyricRef);
  }
  if (!lines) lines = await bili.searchLyric(track.title, track.up, track.duration || 0);
  if (!lines && track.bvid && track.cid) {
    lines = await bili.subtitles(track.bvid, track.cid).catch(() => null);
    const range = segmentRange(track);
    if (range && lines) {
      lines = lines
        .filter((line) => line.to > range.from && line.from < range.to)
        .map((line) => ({
          ...line,
          from: Math.max(0, line.from - range.from),
          to: Math.min(range.to, line.to) - range.from,
        }));
    }
  }
  const cleaned = (lines || [])
    .map((line) => ({ ...line, text: cleanLyricText(line.text) }))
    .filter((line) => line.interlude || line.text);
  return cleaned.length ? attachLyricInterludes(cleaned) : [];
}

export async function loadTrackLyrics(track, setting) {
  if (!track || track.isLive) return [];
  if (setting?.lines) {
    const cleaned = setting.lines
      .map((line) => ({ ...line, text: cleanLyricText(line.text) }))
      .filter((line) => line.interlude || line.text);
    return cleaned.length ? attachLyricInterludes(cleaned) : [];
  }
  const key = lyricCacheKey(track, setting);
  if (lyricCache.has(key)) {
    const cached = lyricCache.get(key);
    lyricCache.delete(key);
    lyricCache.set(key, cached);
    return cached;
  }
  if (lyricInflight.has(key)) return lyricInflight.get(key);
  const task = fetchTrackLyricsUncached(track, setting).then((result) => {
    if (result.length) {
      lyricCache.set(key, result);
      if (lyricCache.size > LYRIC_CACHE_MAX) lyricCache.delete(lyricCache.keys().next().value);
    }
    return result;
  }).finally(() => {
    if (lyricInflight.get(key) === task) lyricInflight.delete(key);
  });
  lyricInflight.set(key, task);
  return task;
}
