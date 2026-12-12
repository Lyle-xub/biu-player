const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

function createVideoRuntime({ source, runtime = path.join(source, 'runtime'), stringify = JSON.stringify }) {
  const windows = process.platform === 'win32';
  const python = path.join(runtime, windows ? 'python/python.exe' : 'python/bin/python3');
  const ffmpeg = path.join(runtime, windows ? 'ffmpeg.exe' : 'ffmpeg');
  const native = path.join(runtime, windows ? 'wirehair.dll' : 'libwirehair.dylib');
  const certificate = path.join(runtime, windows ? 'python/Lib/site-packages/certifi/cacert.pem' : 'python/lib/python3.12/site-packages/certifi/cacert.pem');
  const env = { ...process.env, BIU_WIREHAIR: native, BIU_FFMPEG: ffmpeg, SSL_CERT_FILE: certificate };
  // Ignore host Python settings and user-installed modules; never install at runtime.
  const pythonArgs = ['-E', '-s', '-B', '-X', 'utf8'];
  let preparing;
  function killTree(child) {
    if (windows) {
      if (child.pid) {
        try {
          const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          killer.on('error', () => { try { child.kill('SIGKILL'); } catch {} });
          return;
        } catch {}
      }
      try { child.kill('SIGKILL'); } catch {}
      return;
    }
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
  }
  function command(bin, args, signal, input, onLine = () => {}, extraEnv = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('同步已停止'));
      const child = spawn(bin, args, { cwd: source, env: { ...env, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'], detached: !windows, windowsHide: true });
      const decoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null;
      let buffer = '', abortReason = '', settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      };
      const cancel = (reason = '') => {
        if (reason && !abortReason) abortReason = reason;
        killTree(child);
      };
      const onAbort = () => cancel('abort');
      let deadline;
      const progress = () => { clearTimeout(deadline); deadline = setTimeout(() => cancel('timeout'), 10*60*1000); deadline.unref?.(); };
      progress();
      signal?.addEventListener('abort', onAbort, { once: true });
      const dispatchLine = (line) => {
        try { onLine(line); } catch (err) { cancel('callback'); fail(err); }
      };
      child.stdout.on('data', chunk => {
        if (settled) return;
        progress();
        buffer += typeof chunk === 'string' ? chunk : (decoder ? decoder.decode(chunk, { stream: true }) : chunk.toString());
        let at;
        while ((at = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, at);
          buffer = buffer.slice(at + 1);
          dispatchLine(line);
          if (settled) return;
        }
        if (buffer.length > 1024 * 1024) cancel('limit');
      });
      child.stderr.on('data', () => {});
      child.stdin.on('error', () => {});
      child.once('error', () => fail(new Error('无法启动内置同步组件，请重新安装完整版本')));
      child.once('close', code => {
        clearTimeout(deadline);
        signal?.removeEventListener('abort', onAbort);
        if (settled) return;
        if (code === 0) {
          if (decoder) buffer += decoder.decode();
          if (buffer) dispatchLine(buffer);
          if (!settled) { settled = true; resolve(); }
          return;
        }
        const message = signal?.aborted || abortReason === 'abort'
          ? '同步已停止'
          : abortReason === 'timeout'
            ? '同步组件长时间无响应，请稍后重试'
            : abortReason === 'limit'
              ? '同步组件输出超出限制'
              : '内置同步组件执行失败，请检查磁盘空间或重新安装完整版本';
        fail(new Error(message));
      });
      child.stdin.end(input || '');
    });
  }
  async function ensure(signal) {
    if (signal?.aborted) throw new Error('同步已停止');
    if (!preparing) {
      preparing = (async () => {
        if (![python, ffmpeg, native, certificate].every(p => fs.existsSync(p))) throw new Error('缺少内置同步组件，请安装完整版本；源码运行请先执行 npm run build:cloud');
        await Promise.all([
          command(ffmpeg, ['-version'], null),
          command(python, [...pythonArgs, '-c', 'import ctypes,os,cryptography,numpy,PIL,reedsolo,certifi; assert ctypes.CDLL(os.environ["BIU_WIREHAIR"]).wirehair_init_(2)==0'], null),
        ]);
      })().catch(error => { preparing = null; throw error; });
    }
    if (!signal) return preparing;
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(new Error('同步已停止'));
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
      preparing.then(
        val => { signal.removeEventListener('abort', onAbort); resolve(val); },
        err => { signal.removeEventListener('abort', onAbort); reject(err); },
      );
    });
  }
  async function run(request, signal, onEvent) {
    await ensure(signal, onEvent);
    let result, failure;
    try { await command(python, [...pythonArgs, path.join(source, 'worker.py')], signal, await stringify(request), line => {
      let event; try { event = JSON.parse(line); } catch { return; }
      if (event.type === 'result') result = event;
      else if (event.type === 'error') failure = event.message;
      else onEvent(event);
    }, { BIU_WIREHAIR: native }); } catch(e) { throw new Error(failure || e.message); }
    if (!result) throw new Error(failure || '同步组件没有返回完整结果');
    return result;
  }
  return { run, ensure };
}
module.exports = { createVideoRuntime };
