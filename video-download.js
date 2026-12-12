const fs = require('node:fs');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { spawn } = require('node:child_process');

const STALL_MS = 30000;

async function saveVideo({ url, audioUrl, filePath, fetch, headers, ffmpeg, onProgress = () => {} }) {
  if (audioUrl && (!ffmpeg || !fs.existsSync(ffmpeg))) throw new Error('缺少视频合并组件，请安装完整版本');
  // Work beside the destination so committing the completed file is atomic.
  const dir = await fs.promises.mkdtemp(path.join(path.dirname(filePath), '.biu-download-'));
  const video = path.join(dir, 'video.mp4'), audio = path.join(dir, 'audio.m4a');
  const output = path.join(dir, 'output.mp4');
  const tracks = audioUrl ? [{ got: 0, total: 0 }, { got: 0, total: 0 }] : [{ got: 0, total: 0 }];
  let lastEmitAt = 0, lastEmitBytes = 0;
  const emitProgress = (force = false) => {
    let got = 0, total = 0, known = true;
    for (const item of tracks) {
      got += item.got;
      if (item.total > 0) total += item.total;
      else known = false;
    }
    const now = Date.now();
    if (!force && got - lastEmitBytes < 256 * 1024 && now - lastEmitAt < 200) return;
    lastEmitAt = now;
    lastEmitBytes = got;
    onProgress({ got, total: known ? total : 0 });
  };
  async function download(source, target, slot) {
    const controller = new AbortController();
    let timer = null;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(new Error('下载超时，请重试')), STALL_MS);
    };
    arm();
    try {
      const response = await fetch(source, { headers, signal: controller.signal });
      if (!response.ok || !response.body) {
        try { response.body?.cancel?.().catch?.(() => {}); } catch {}
        throw new Error(`下载失败：HTTP ${response.status}`);
      }
      const total = Number(response.headers.get('content-length')) || 0;
      slot.total = total;
      let got = 0;
      const progress = new Transform({ transform(chunk, _encoding, done) {
        arm();
        got += chunk.length;
        slot.got = got;
        emitProgress(false);
        done(null, chunk);
      } });
      const stream = Readable.fromWeb(response.body);
      const onAbort = () => stream.destroy(controller.signal.reason || new Error('下载超时，请重试'));
      controller.signal.addEventListener('abort', onAbort, { once: true });
      try {
        await pipeline(stream, progress, fs.createWriteStream(target));
      } finally {
        controller.signal.removeEventListener('abort', onAbort);
      }
      if (!got || (total && total !== got)) throw new Error('下载文件不完整，请重试');
      emitProgress(true);
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    if (audioUrl) {
      await Promise.all([download(url, video, tracks[0]), download(audioUrl, audio, tracks[1])]);
      await new Promise((resolve, reject) => {
        const task = spawn(ffmpeg, ['-nostdin', '-v', 'error', '-y', '-i', video, '-i', audio,
          '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', '-movflags', '+faststart', output],
        { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
        let error = '';
        task.stderr.on('data', chunk => { error = (error + chunk).slice(-2000); });
        task.on('error', reject);
        task.on('close', code => code === 0 ? resolve() : reject(new Error(`视频合并失败：${error || code}`)));
      });
    } else {
      await download(url, video, tracks[0]);
    }
    await fs.promises.rename(audioUrl ? output : video, filePath);
    return { ok: true, path: filePath };
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
module.exports = { saveVideo };
