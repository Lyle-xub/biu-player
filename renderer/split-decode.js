/* Biu Player · 分切流式解码（MixSplitR 分析用）
 * 背景：整轨 decodeAudioData 会把长视频一次性解码成 Float32 多声道
 * （2 小时 48k 立体声 ≈ 2.4GB），渲染进程 OOM 直接黑屏。
 * 这里改为「解封装 MP4/fMP4 → WebCodecs AudioDecoder 逐帧解码 → 边解码边
 * 混单声道/重采样」，内存占用只与输出 PCM 成正比，任意时长都不会爆。
 *
 * 暴露 window.splitDecodeAacStream(u8, opts)：
 *   u8:   完整音频文件字节（B 站 DASH 音频为 AAC，普通 MP4 或 fMP4 封装）
 *   opts: { duration 标称时长(秒), keepSrc 是否保留原始采样率单声道, onProgress(0..1) }
 * 返回 { pcm, rate, srcPcm, srcRate, duration }：
 *   pcm  = Int16Array @24000Hz 单声道（包络检测 + 识曲兜底源）
 *   srcPcm/srcRate = Int16Array @原始采样率 单声道（识曲 clip 源；keepSrc=false 时为 null）
 * 解析/解码失败会抛错，由调用方回退到旧解码路径。
 */
(function () {
'use strict';

/* ---------- MP4 box 遍历 ---------- */
function* walkBoxes(u8, start, end) {
  let p = start;
  while (p + 8 <= end) {
    let size = (u8[p] * 0x1000000) + ((u8[p + 1] << 16) | (u8[p + 2] << 8) | u8[p + 3]);
    const type = String.fromCharCode(u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7]);
    let head = p + 8;
    if (size === 1) {
      if (p + 16 > end) return;
      size = 0;
      for (let i = 0; i < 8; i++) size = size * 256 + u8[p + 8 + i];
      if (!Number.isSafeInteger(size)) return;
      head = p + 16;
    } else if (size === 0) size = end - p;
    if (size < head - p || p + size > end) return; // 越界即截断
    yield { type, head, end: p + size, start: p };
    p += size;
  }
}
const findBox = (u8, start, end, type) => {
  for (const b of walkBoxes(u8, start, end)) if (b.type === type) return b;
  return null;
};
const u32 = (u8, p) => ((u8[p] << 24) | (u8[p + 1] << 16) | (u8[p + 2] << 8) | u8[p + 3]) >>> 0;
const i32 = (u8, p) => (u8[p] << 24) | (u8[p + 1] << 16) | (u8[p + 2] << 8) | u8[p + 3];
const u64 = (u8, p) => u32(u8, p) * 0x100000000 + u32(u8, p + 4);
const u16 = (u8, p) => (u8[p] << 8) | u8[p + 1];

/* ---------- esds → AudioSpecificConfig ---------- */
function readTlv(u8, p, end) {
  if (p >= end) return null;
  const tag = u8[p++];
  let len = 0;
  for (let i = 0; i < 4 && p < end; i++) {
    const b = u8[p++];
    len = (len << 7) | (b & 0x7f);
    if (!(b & 0x80)) break;
  }
  return { tag, content: p, end: Math.min(p + len, end) };
}
function parseEsds(u8, start, end) {
  let p = start + 4; // 跳过 version/flags
  const es = readTlv(u8, p, end);
  if (!es || es.tag !== 0x03) throw new Error('esds 缺少 ES_Descriptor');
  p = es.content + 2; // ES_ID
  const flags = u8[p++];
  if (flags & 0x80) p += 2;
  if (flags & 0x40) p += 1 + u8[p];
  if (flags & 0x20) p += 2;
  const dc = readTlv(u8, p, es.end);
  if (!dc || dc.tag !== 0x04) throw new Error('esds 缺少 DecoderConfigDescriptor');
  const oti = u8[dc.content]; // objectTypeIndication（AAC = 0x40）
  const ds = readTlv(u8, dc.content + 13, dc.end);
  if (!ds || ds.tag !== 0x05) throw new Error('esds 缺少 DecoderSpecificInfo');
  return { oti, asc: u8.slice(ds.content, ds.end) };
}

/* ---------- moov：解码参数（ASC / 采样率 / 声道 / timescale / trex 默认值） ---------- */
function parseMoov(u8, moov) {
  const trak = [...walkBoxes(u8, moov.head, moov.end)].find((box) => {
    if (box.type !== 'trak') return false;
    const mdia = findBox(u8, box.head, box.end, 'mdia');
    const handler = mdia && findBox(u8, mdia.head, mdia.end, 'hdlr');
    return handler && handler.head + 12 <= handler.end
      && String.fromCharCode(u8[handler.head + 8], u8[handler.head + 9], u8[handler.head + 10], u8[handler.head + 11]) === 'soun';
  });
  if (!trak) throw new Error('moov 缺少 trak');
  const tkhd = findBox(u8, trak.head, trak.end, 'tkhd');
  const trackId = tkhd && tkhd.head + (u8[tkhd.head] === 1 ? 24 : 16) <= tkhd.end
    ? u32(u8, tkhd.head + (u8[tkhd.head] === 1 ? 20 : 12)) : null;
  const mdia = findBox(u8, trak.head, trak.end, 'mdia');
  const mdhd = mdia && findBox(u8, mdia.head, mdia.end, 'mdhd');
  if (!mdhd || mdhd.head + (u8[mdhd.head] === 1 ? 24 : 16) > mdhd.end) throw new Error('缺少 mdhd');
  const timescale = u8[mdhd.head] === 1 ? u32(u8, mdhd.head + 20) : u32(u8, mdhd.head + 12);
  if (!timescale) throw new Error('无效 timescale');
  const minf = findBox(u8, mdia.head, mdia.end, 'minf');
  const stbl = minf && findBox(u8, minf.head, minf.end, 'stbl');
  const stsd = stbl && findBox(u8, stbl.head, stbl.end, 'stsd');
  if (!stsd || stsd.head + 16 > stsd.end) throw new Error('缺少 stsd');
  // 第一个 sample entry（mp4a），兼容 QuickTime sound entry v0/v1/v2
  const p = stsd.head + 8; // version/flags + entry_count
  const entrySize = u32(u8, p);
  const entryEnd = Math.min(p + entrySize, stsd.end);
  if (entrySize < 36 || p + 36 > entryEnd) throw new Error('stsd 损坏');
  const entryType = String.fromCharCode(u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7]);
  if (entryType !== 'mp4a' && entryType !== 'enca') throw new Error('不是 AAC 音轨（' + entryType + '）');
  const qtVersion = u16(u8, p + 16);
  const channels = u16(u8, p + 24) || 2;
  const sampleRate = (u32(u8, p + 32) >>> 16) || timescale;
  const childStart = p + (qtVersion === 1 ? 52 : qtVersion === 2 ? 72 : 36);
  let asc = null, oti = 0x40;
  for (const b of walkBoxes(u8, childStart, entryEnd)) {
    if (b.type === 'esds') { const r = parseEsds(u8, b.head, b.end); asc = r.asc; oti = r.oti; break; }
  }
  if (!asc || !asc.length) throw new Error('缺少 esds 解码参数');
  // fMP4 的 mvex/trex 默认采样时长与大小
  let trexDefDur = 0, trexDefSize = 0;
  const mvex = findBox(u8, moov.head, moov.end, 'mvex');
  if (mvex) {
    for (const b of walkBoxes(u8, mvex.head, mvex.end)) {
      if (b.type !== 'trex' || b.head + 24 > b.end) continue;
      if (trackId === null || u32(u8, b.head + 4) === trackId) {
        trexDefDur = u32(u8, b.head + 12);
        trexDefSize = u32(u8, b.head + 16);
        break;
      }
    }
  }
  return { timescale, sampleRate, channels, asc, oti, stbl, trackId, trexDefDur, trexDefSize };
}

/* ---------- 普通 MP4 样本表（stts/stsc/stsz/stco） ---------- */
function parseSampleTable(u8, stbl) {
  const bStts = findBox(u8, stbl.head, stbl.end, 'stts');
  const bStsc = findBox(u8, stbl.head, stbl.end, 'stsc');
  const bStsz = findBox(u8, stbl.head, stbl.end, 'stsz');
  const bStco = findBox(u8, stbl.head, stbl.end, 'stco') || findBox(u8, stbl.head, stbl.end, 'co64');
  if (!bStts || !bStsc || !bStsz || !bStco) return null;
  if (bStsz.head + 12 > bStsz.end || bStts.head + 8 > bStts.end || bStsc.head + 8 > bStsc.end || bStco.head + 8 > bStco.end) return null;
  const sampleCount = u32(u8, bStsz.head + 8);
  if (!sampleCount) return null;
  // 每样本时长（stts 展开）
  const durs = new Uint32Array(sampleCount);
  {
    const n = u32(u8, bStts.head + 4);
    let p = bStts.head + 8, idx = 0;
    for (let i = 0; i < n && idx < sampleCount && p + 8 <= bStts.end; i++, p += 8) {
      const cnt = u32(u8, p), delta = u32(u8, p + 4);
      durs.fill(delta, idx, Math.min(idx + cnt, sampleCount));
      idx += cnt;
    }
  }
  // 每样本字节数
  const sizes = new Uint32Array(sampleCount);
  {
    const fixed = u32(u8, bStsz.head + 4);
    if (fixed) sizes.fill(fixed);
    else {
      if (bStsz.head + 12 + sampleCount * 4 > bStsz.end) return null;
      for (let i = 0; i < sampleCount; i++) sizes[i] = u32(u8, bStsz.head + 12 + i * 4);
    }
  }
  // chunk 偏移
  const isCo64 = bStco.type === 'co64';
  const chunkCount = u32(u8, bStco.head + 4);
  if (bStco.head + 8 + chunkCount * (isCo64 ? 8 : 4) > bStco.end) return null;
  const chunkOff = new Array(chunkCount);
  for (let i = 0; i < chunkCount; i++)
    chunkOff[i] = isCo64 ? u64(u8, bStco.head + 8 + i * 8) : u32(u8, bStco.head + 8 + i * 4);
  // stsc：chunk → samplesPerChunk
  const stscN = u32(u8, bStsc.head + 4);
  const stsc = [];
  for (let i = 0, p = bStsc.head + 8; i < stscN && p + 12 <= bStsc.end; i++, p += 12)
    stsc.push({ first: u32(u8, p) - 1, spc: u32(u8, p + 4) });
  if (!stsc.length) return null;
  // 拼样本
  const samples = new Array(sampleCount);
  let si = 0, ts = 0, ei = 0;
  for (let c = 0; c < chunkCount && si < sampleCount; c++) {
    while (ei + 1 < stsc.length && stsc[ei + 1].first <= c) ei++;
    let off = chunkOff[c];
    for (let k = 0; k < stsc[ei].spc && si < sampleCount; k++, si++) {
      if (off + sizes[si] > u8.length) return null;
      samples[si] = { off, size: sizes[si], ts };
      ts += durs[si];
      off += sizes[si];
    }
  }
  return si === sampleCount ? samples : null;
}

/* ---------- fMP4：moof(traf: tfhd/tfdt/trun) + mdat ---------- */
function parseFragment(u8, moof, samples, info, state) {
  const traf = [...walkBoxes(u8, moof.head, moof.end)].find((box) => {
    if (box.type !== 'traf') return false;
    const header = findBox(u8, box.head, box.end, 'tfhd');
    return header && header.head + 8 <= header.end && (info.trackId === null || u32(u8, header.head + 4) === info.trackId);
  });
  if (!traf) return;
  const tfhd = findBox(u8, traf.head, traf.end, 'tfhd');
  const tfdt = findBox(u8, traf.head, traf.end, 'tfdt');
  if (!tfhd || tfhd.head + 8 > tfhd.end) return;
  const tf = u32(u8, tfhd.head) & 0xffffff;
  let p = tfhd.head + 8; // version/flags + track_ID
  let baseOff = moof.start;
  let defDur = info.trexDefDur || 0;
  let defSize = info.trexDefSize || 0;
  const hasBaseOff = !!(tf & 0x1);
  if (hasBaseOff) { baseOff = u64(u8, p); p += 8; }
  if (tf & 0x2) p += 4;
  if (tf & 0x8) { defDur = u32(u8, p); p += 4; }
  if (tf & 0x10) { defSize = u32(u8, p); p += 4; }
  if (tf & 0x20) p += 4;
  if (!hasBaseOff || (tf & 0x020000)) baseOff = moof.start;
  let dts = state.dts;
  if (tfdt && tfdt.head + (u8[tfdt.head] === 1 ? 12 : 8) <= tfdt.end) {
    dts = u8[tfdt.head] === 1 ? u64(u8, tfdt.head + 4) : u32(u8, tfdt.head + 4);
  }
  let cursorOff = baseOff;
  for (const trun of walkBoxes(u8, traf.head, traf.end)) {
    if (trun.type !== 'trun' || trun.head + 8 > trun.end) continue;
    const fl = u32(u8, trun.head) & 0xffffff;
    let q = trun.head + 4;
    const count = u32(u8, q); q += 4;
    let off = cursorOff;
    if (fl & 0x1) { off = baseOff + i32(u8, q); q += 4; }
    if (fl & 0x4) q += 4; // first_sample_flags
    for (let i = 0; i < count; i++) {
      const dur = (fl & 0x100) ? u32(u8, q) : defDur; if (fl & 0x100) q += 4;
      const size = (fl & 0x200) ? u32(u8, q) : defSize; if (fl & 0x200) q += 4;
      if (fl & 0x400) q += 4;
      if (fl & 0x800) q += 4;
      if (size > 0 && off >= 0 && off + size <= u8.length) samples.push({ off, size, ts: dts });
      dts += dur;
      off += size;
    }
    cursorOff = off;
  }
  state.dts = dts;
}

function demuxAac(u8) {
  const moov = findBox(u8, 0, u8.length, 'moov');
  if (!moov) throw new Error('不是有效的 MP4/M4A 文件');
  const info = parseMoov(u8, moov);
  let samples = parseSampleTable(u8, info.stbl);
  if (!samples) {
    // fMP4：顺序收集所有 moof 里的样本
    samples = [];
    const state = { dts: 0 };
    for (const b of walkBoxes(u8, 0, u8.length)) if (b.type === 'moof') parseFragment(u8, b, samples, info, state);
    if (!samples.length) throw new Error('未找到音频样本');
  }
  return { ...info, samples };
}

function ensureInt16Cap(buf, needed) {
  if (needed <= buf.length) return buf;
  const next = new Int16Array(Math.max(needed, Math.ceil(buf.length * 1.5)));
  next.set(buf);
  return next;
}

/* ---------- WebCodecs 流式解码 + 混单声道 + 双路输出 ---------- */
async function splitDecodeAacStream(u8, opts = {}) {
  if (typeof AudioDecoder !== 'function') throw new Error('当前环境不支持 WebCodecs');
  const { timescale, sampleRate, channels, asc, oti, samples } = demuxAac(u8);
  const rate = 24000;
  const spanSec = samples.length > 1 ? Math.max(0, (samples[samples.length - 1].ts - samples[0].ts) / timescale) : 0;
  const durEst = Math.max(opts.duration || 0, spanSec, 1);
  const keepSrc = !!opts.keepSrc;
  // 预分配输出（按估算时长 + 2s 余量），HE-AAC / 帧超长时自动扩容
  let pcm = new Int16Array(Math.ceil((durEst + 2) * rate));
  let srcPcm = keepSrc ? new Int16Array(Math.ceil((durEst + 2) * sampleRate)) : null;
  let actualRate = sampleRate;
  let ratio = actualRate / rate;
  let rateLocked = false;

  let srcWritten = 0;   // srcPcm 已写采样数（全局源位置）
  let out24 = 0;        // 24k 输出已写采样数
  let tail = 0;         // 上一帧最后一个单声道采样（跨帧插值用）
  let hasTail = false;
  let decodeErr = null;

  let mixBuf = new Float32Array(8192);
  let planeBuf = new Float32Array(8192);
  const decoder = new AudioDecoder({
    output: (frame) => {
      try {
        const n = frame.numberOfFrames;
        if (!n) { frame.close(); return; }
        if (!rateLocked && frame.sampleRate > 0) {
          rateLocked = true;
          actualRate = frame.sampleRate;
          ratio = actualRate / rate;
          if (srcPcm && actualRate > sampleRate) {
            srcPcm = ensureInt16Cap(srcPcm, Math.ceil((durEst + 2) * actualRate));
          }
        }
        if (mixBuf.length < n) mixBuf = new Float32Array(n);
        const chCount = frame.numberOfChannels || 1;
        const invCh = 1 / chCount;
        // 复用 planeBuf 逐声道累加混单声道，避免每帧重复分配 TypedArray
        for (let c = 0; c < chCount; c++) {
          const size = frame.allocationSize({ planeIndex: c, format: 'f32-planar' });
          const floats = size >>> 2;
          if (planeBuf.length < floats) planeBuf = new Float32Array(floats);
          const view = planeBuf.length === floats ? planeBuf : planeBuf.subarray(0, floats);
          frame.copyTo(view, { planeIndex: c, format: 'f32-planar' });
          if (c === 0) {
            for (let i = 0; i < n; i++) mixBuf[i] = view[i] * invCh;
          } else {
            for (let i = 0; i < n; i++) mixBuf[i] += view[i] * invCh;
          }
        }
        // 原始采样率单声道 int16（识曲 clip 源）
        if (srcPcm) {
          srcPcm = ensureInt16Cap(srcPcm, srcWritten + n);
          for (let i = 0; i < n; i++) {
            const v = mixBuf[i];
            srcPcm[srcWritten + i] = (v > 1 ? 1 : v < -1 ? -1 : v) * 32767;
          }
        }
        // 线性插值重采样到 24kHz
        const g0 = srcWritten;
        const limit = g0 + n;
        const estOut = Math.ceil(limit / ratio) + 4;
        if (estOut > pcm.length) pcm = ensureInt16Cap(pcm, estOut);
        for (;;) {
          const pos = out24 * ratio;
          const i0 = Math.floor(pos);
          if (i0 + 1 >= limit) break; // 需要下一帧
          const v0 = i0 < g0 ? (hasTail ? tail : mixBuf[0]) : mixBuf[i0 - g0];
          const v1 = mixBuf[i0 + 1 - g0];
          const s = v0 + (v1 - v0) * (pos - i0);
          pcm[out24++] = (s > 1 ? 1 : s < -1 ? -1 : s) * 32767;
        }
        tail = mixBuf[n - 1];
        hasTail = true;
        srcWritten += n;
        frame.close();
      } catch (e) { decodeErr = decodeErr || e; frame.close(); }
    },
    error: (e) => { decodeErr = e; },
  });
  const aot = asc[0] >> 3; // AudioSpecificConfig 前 5bit 为 audioObjectType
  try {
    decoder.configure({
      codec: oti === 0x40 ? `mp4a.40.${aot || 2}` : 'mp4a.40.2',
      sampleRate,
      numberOfChannels: channels,
      description: asc,
    });

    // 分批喂样本 + 按 decodeQueueSize 背压，回报 decode 进度
    const total = samples.length;
    const BATCH = 512;
    for (let i = 0; i < total; i += BATCH) {
      const end = Math.min(i + BATCH, total);
      for (let j = i; j < end; j++) {
        if (decodeErr) break;
        const s = samples[j];
        decoder.decode(new EncodedAudioChunk({
          type: 'key',
          timestamp: Math.round((s.ts * 1e6) / timescale),
          duration: 0,
          data: u8.subarray(s.off, s.off + s.size),
        }));
        if (decoder.decodeQueueSize >= 64) {
          await new Promise((r) => setTimeout(r, 0));
        }
      }
      if (opts.onProgress) opts.onProgress(Math.min(1, end / total));
      if (decodeErr) break;
      await new Promise((r) => setTimeout(r, 0)); // 让出主线程，保持 UI 响应
    }
    if (!decodeErr) await decoder.flush().catch((e) => { decodeErr = decodeErr || e; });
  } finally {
    if (decoder.state !== 'closed') decoder.close();
  }
  if (decodeErr) throw decodeErr;
  if (!srcWritten) throw new Error('未解码出任何音频帧');

  const duration = srcWritten / actualRate;
  return {
    pcm: out24 >= pcm.length ? pcm : pcm.subarray(0, out24),
    rate,
    srcPcm: srcPcm ? (srcWritten >= srcPcm.length ? srcPcm : srcPcm.subarray(0, srcWritten)) : null,
    srcRate: actualRate,
    duration,
  };
}

window.splitDecodeAacStream = splitDecodeAacStream;
// Mobile analysis consumes short decoded frames instead of retaining hours of PCM.
// The same demuxer also lets recognition decode only the selected 25-second clip.
window.splitDecodeAacFrames = async function (u8, { from = 0, to = Infinity, onFrame, onProgress } = {}) {
  const info = demuxAac(u8);
  const samples = info.samples.filter((sample) => sample.ts / info.timescale >= Math.max(0, from - 0.1)
    && sample.ts / info.timescale < to);
  if (!samples.length) throw new Error('分段超出音频范围');
  const config = { codec: `mp4a.40.${info.asc[0] >> 3 || 2}`, sampleRate: info.sampleRate,
    numberOfChannels: info.channels, description: info.asc };
  const supported = typeof AudioDecoder === 'function'
    && await AudioDecoder.isConfigSupported(config).then((r) => r.supported).catch(() => false);
  if (supported) {
    let failure;
    let planeBuf = new Float32Array(2048);
    const decoder = new AudioDecoder({
      output(frame) {
        try {
          const n = frame.numberOfFrames;
          if (!n) return;
          const mono = new Float32Array(n);
          const chCount = frame.numberOfChannels || 1;
          const invCh = 1 / chCount;
          for (let ch = 0; ch < chCount; ch++) {
            const size = frame.allocationSize({ planeIndex: ch, format: 'f32-planar' });
            const floats = size >>> 2;
            if (planeBuf.length < floats) planeBuf = new Float32Array(floats);
            const view = planeBuf.length === floats ? planeBuf : planeBuf.subarray(0, floats);
            frame.copyTo(view, { planeIndex: ch, format: 'f32-planar' });
            if (ch === 0) {
              for (let i = 0; i < n; i++) mono[i] = view[i] * invCh;
            } else {
              for (let i = 0; i < n; i++) mono[i] += view[i] * invCh;
            }
          }
          onFrame(mono, frame.sampleRate, frame.timestamp / 1e6);
        } catch (error) { failure = failure || error; }
        finally { frame.close(); }
      },
      error(error) { failure = error; },
    });
    try {
      decoder.configure(config);
      for (let i = 0; i < samples.length; i++) {
        if (failure) throw failure;
        const sample = samples[i];
        decoder.decode(new EncodedAudioChunk({
          type: 'key', timestamp: Math.round(sample.ts * 1e6 / info.timescale),
          data: u8.subarray(sample.off, sample.off + sample.size),
        }));
        if (decoder.decodeQueueSize >= 64) {
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        if ((i & 127) === 127) {
          onProgress?.(Math.min(1, (i + 1) / samples.length));
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      }
      await decoder.flush();
      if (failure) throw failure;
      onProgress?.(1);
    } finally { if (decoder.state !== 'closed') decoder.close(); }
    return;
  }
  // Older WebViews lack WebCodecs. Feed Web Audio small self-contained ADTS clips,
  // never the complete long recording (which would allocate gigabytes of Float32).
  const AC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!AC) throw new Error('当前系统不支持音频解码，请更新 Android System WebView 或系统版本');
  if (info.asc.length < 2) throw new Error('当前系统不支持此 AAC 格式');
  const frequencyIndex = ((info.asc[0] & 7) << 1) | (info.asc[1] >> 7);
  const profile = (info.asc[0] >> 3) - 1;
  const channels = (info.asc[1] >> 3) & 15;
  if (profile < 0 || profile > 3 || frequencyIndex > 12 || channels < 1 || channels > 7) throw new Error('当前系统不支持此 AAC 格式');
  const context = new AC(1, 1, info.sampleRate);
  for (let i = 0; i < samples.length; i += 400) {
    const batch = samples.slice(i, i + 400);
    const adts = new Uint8Array(batch.reduce((n, s) => n + s.size + 7, 0));
    let offset = 0;
    for (const sample of batch) {
      const size = sample.size + 7;
      if (size > 8191) throw new Error('AAC 帧过大');
      adts.set([255, 241, (profile << 6) | (frequencyIndex << 2) | (channels >> 2),
        ((channels & 3) << 6) | (size >> 11), (size >> 3) & 255, ((size & 7) << 5) | 31, 252], offset);
      adts.set(u8.subarray(sample.off, sample.off + sample.size), offset + 7);
      offset += size;
    }
    const audio = await context.decodeAudioData(adts.buffer);
    const mono = new Float32Array(audio.length);
    for (let ch = 0; ch < audio.numberOfChannels; ch++) {
      const plane = audio.getChannelData(ch);
      for (let j = 0; j < mono.length; j++) mono[j] += plane[j] / audio.numberOfChannels;
    }
    onFrame(mono, audio.sampleRate, batch[0].ts / info.timescale);
    onProgress?.(Math.min(1, (i + 400) / samples.length));
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};
})();
