/* Biu Player · 移动版服务器
 * 用手机浏览器访问桌面端的同一套渲染层：本服务器替代 Electron 主进程，
 * 提供 window.bili 桥所需的全部后端能力——
 *   静态托管 renderer/（自动注入 bridge.js + mobile.css + viewport meta）
 *   /api/req     B 站接口代理（UA/Referer/Cookie 罐/WBI 签名/csrf）
 *   /media       音视频流代理（Range 透传、CORS、断流即取消上游）
 *   /api/image   封面图 → dataURL（取色用，防 canvas 跨域污染）
 *   /store/*     本地数据仓（likes/歌单/历史/设置，原子写 + .bak）
 *   /auth/*      扫码登录（二维码生成/轮询/登出，Cookie 落服务端罐）
 *   /api/ncm-recognize / /api/shazam-recognize  MixSplitR 识曲（复用桌面版 vendored WASM）
 * 零新增依赖：qrcode / shazamio-core / vendor/ncm 均复用项目现有 node_modules 与 vendor。
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { saveVideo } = require('../video-download');
const { createStoreWriter, readJsonStore } = require('../desktop-store');
const downloads = new Map();
let preparingDownloads = 0;
const MOBILE_ASSETS = new Set(['bridge.js', 'mobile.css']);
const BILI_AUTH_HOST = /(^|\.)bilibili\.com$/i;
const DOWNLOAD_HOST = /(^|\.)(bilivideo\.(com|cn)|acgvideo\.com)$/i;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function parseHttpsUrl(raw) {
  const parsed = new URL(String(raw || ''));
  if (parsed.protocol !== 'https:') throw new Error('bad url');
  return parsed;
}

function pcmToFloat32(pcmBuf) {
  const len = Math.floor(pcmBuf.byteLength / 4);
  if (pcmBuf.byteOffset % 4 === 0) return new Float32Array(pcmBuf.buffer, pcmBuf.byteOffset, len);
  const copy = new Uint8Array(len * 4);
  copy.set(new Uint8Array(pcmBuf.buffer, pcmBuf.byteOffset, len * 4));
  return new Float32Array(copy.buffer);
}

const ROOT = path.join(__dirname, '..');
const RENDERER = path.join(ROOT, 'renderer');
const DATA_DIR = path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const PORT = process.env.BIU_PORT ? +process.env.BIU_PORT : 7777;
const HOST = process.env.BIU_HOST || '0.0.0.0'; // 局域网可访问

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';

/* ---------- Cookie 罐：按 name 存，bilibili 系域名共享；写临时文件再原子替换 ---------- */
const jarFile = path.join(DATA_DIR, 'cookies.json');
const jar = readJsonStore(jarFile, {});
const jarWriter = createStoreWriter(jarFile, () => jar, {
  onError: (e) => console.warn('Cookie 保存失败:', e.code || e.message),
});
const saveJar = () => jarWriter.changed();
const COOKIE_HOSTS = /(^|\.)(bilibili\.com|bilivideo\.(com|cn)|hdslb\.com|acgvideo\.com)$/i;
const cookieHeaderFor = (host) => {
  if (!COOKIE_HOSTS.test(host)) return '';
  let out = '';
  for (const [k, v] of Object.entries(jar)) out += (out ? '; ' : '') + `${k}=${v}`;
  return out;
};
function captureCookies(res, host) {
  if (!BILI_AUTH_HOST.test(host)) return;
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  let changed = false;
  for (const sc of list) {
    const pair = sc.split(';')[0];
    const eq = pair.indexOf('=');
    if (eq < 1) continue;
    const name = pair.slice(0, eq).trim();
    if (!name || FORBIDDEN_KEYS.has(name)) continue;
    const value = pair.slice(eq + 1).trim();
    const dm = sc.match(/;\s*domain=\.?([^;\s]+)/i);
    const domain = dm ? dm[1] : host;
    if (!BILI_AUTH_HOST.test(domain)) continue;
    const maxAge = sc.match(/;\s*max-age=([^;\s]+)/i);
    const exp = sc.match(/;\s*expires=([^;]+)/i);
    const expired = value === ''
      || (maxAge && Number(maxAge[1]) <= 0)
      || (exp && !Number.isNaN(Date.parse(exp[1])) && Date.parse(exp[1]) <= Date.now());
    if (expired) {
      if (Object.hasOwn(jar, name)) { delete jar[name]; changed = true; }
    } else if (jar[name] !== value) {
      jar[name] = value;
      changed = true;
    }
  }
  if (changed) saveJar();
}

/* ---------- WBI 签名（与 main.js 同源） ---------- */
const MIXIN_TAB = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16,
  24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63,
  57, 62, 11, 36, 20, 34, 44, 52];
let wbiKeys = null, wbiKeysAt = 0, wbiKeysPending = null;
async function getWbiKeys() {
  if (wbiKeys && Date.now() - wbiKeysAt < 12 * 3600 * 1000) return wbiKeys;
  if (wbiKeysPending) return wbiKeysPending;
  wbiKeysPending = (async () => {
    const res = await biliFetch('https://api.bilibili.com/x/web-interface/nav');
    const data = JSON.parse(await res.text());
    const wbi = data.data && data.data.wbi_img;
    if (!wbi) throw new Error('无法获取 WBI 密钥');
    const keyOf = (u) => u.split('/').pop().split('.')[0];
    const img = keyOf(wbi.img_url);
    const sub = keyOf(wbi.sub_url);
    const raw = img + sub;
    const mixin = MIXIN_TAB.map((i) => raw[i]).join('').slice(0, 32);
    wbiKeys = { img, sub, mixin };
    wbiKeysAt = Date.now();
    return wbiKeys;
  })().finally(() => { wbiKeysPending = null; });
  return wbiKeysPending;
}
async function signWbi(query) {
  const keys = await getWbiKeys();
  const params = new URLSearchParams(query);
  params.set('wts', Math.floor(Date.now() / 1000));
  const entries = [...params.entries()]
    .map(([k, v]) => [k, String(v).replace(/[!'()*]/g, '')])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const q = entries.map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
  return q + '&w_rid=' + crypto.createHash('md5').update(q + keys.mixin).digest('hex');
}

/* ---------- buvid3 匿名访客标识（搜索/playurl 风控） ---------- */
let buvidPending = null, buvidFailedAt = 0;
async function ensureBuvid() {
  if (jar.buvid3) return jar.buvid3;
  if (Date.now() - buvidFailedAt < 60_000) return '';
  if (buvidPending) return buvidPending;
  buvidPending = (async () => {
    try {
      const res = await biliFetch('https://api.bilibili.com/x/frontend/finger/spi', { skipBuvid: true });
      const data = JSON.parse(await res.text());
      if (data.data && data.data.b_3) { jar.buvid3 = data.data.b_3; saveJar(); }
      else buvidFailedAt = Date.now();
    } catch (e) {
      buvidFailedAt = Date.now();
      console.error('获取 buvid3 失败:', e.message);
    }
    return jar.buvid3 || '';
  })().finally(() => { buvidPending = null; });
  return buvidPending;
}

/* ---------- 统一请求：UA/Referer/Cookie，opts.wbi 时签名 ---------- */
async function biliFetch(url, opts = {}) {
  const u = parseHttpsUrl(url);
  if (!opts.skipBuvid && COOKIE_HOSTS.test(u.hostname) && !jar.buvid3) await ensureBuvid();
  let finalUrl = u.href;
  if (opts.wbi) {
    const signed = await signWbi(u.search.slice(1));
    finalUrl = u.origin + u.pathname + '?' + signed;
  }
  const cookie = cookieHeaderFor(u.hostname);
  const headers = {
    'User-Agent': UA,
    'Referer': opts.referer || REFERER,
    ...(cookie ? { Cookie: cookie } : {}),
    ...(opts.headers || {}),
  };
  const revision = authSession.revision;
  const signal = opts.signal || AbortSignal.timeout(opts.timeoutMs || 15000);
  const res = await fetch(finalUrl, { method: opts.method || 'GET', headers, body: opts.body, redirect: 'follow', signal });
  if (revision === authSession.revision) captureCookies(res, u.hostname);
  return res;
}

const { create: createAuthSession, decode: decodeAuth, NAV: AUTH_NAV } = require('../renderer/auth-session');
const authSession = createAuthSession({ verify: async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await biliFetch(AUTH_NAV, { signal: controller.signal });
    return decodeAuth(res.status, await res.text());
  } finally { clearTimeout(timer); }
} });
function getAuthStatus(options = { force: true }) { return authSession.check(options); }

/* ---------- 本地数据仓（与 main.js biu-store 同构：原子写 + .bak） ---------- */
const storeFile = path.join(DATA_DIR, 'store.json');
let storeCache = null;
const readStore = () => storeCache ??= readJsonStore(storeFile, {});
const storeWriter = createStoreWriter(storeFile, readStore, {
  onError: (e) => console.warn('本地数据保存失败:', e.code || e.message),
});
const scheduleStoreWrite = () => storeWriter.changed();
const flushAllStores = () => { storeWriter.flushPending(); jarWriter.flushPending(); };
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => { flushAllStores(); process.exit(0); });
}

/* ---------- MixSplitR 识曲（复用桌面版 vendored 模块，缺模块时 501 优雅降级） ---------- */
function tryRequire(p) { try { return require(p); } catch (e) { return null; } }
const ncmSandbox = () => tryRequire(path.join(ROOT, 'vendor/ncm/sandbox.bundle.cjs'));
const shazamio = () => tryRequire(path.join(ROOT, 'node_modules/shazamio-core/node/shazamio-core.js'));

async function ncmRecognize(pcmBuf, from, len) {
  const sandbox = ncmSandbox();
  if (!sandbox) return null;
  const pcm = pcmToFloat32(pcmBuf);
  const audio48k = { sampleRate: 48000, getChannelData: () => pcm };
  const encoded = await sandbox.Encode(audio48k, from, len, 0);
  const res = await fetch('https://interface.music.163.com/api/music/audio/match', {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: {
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'origin': 'chrome-extension://pgphbbekcgpfaekhcbjamjjkegcclhhd',
      'User-Agent': UA,
    },
    body: new URLSearchParams({
      sessionId: '441df692-afea-4a54-8aff-f5f20fd34f12',
      algorithmCode: 'shazam_v2',
      duration: String(len),
      rawdata: encoded,
      times: '2',
      decrypt: '1',
    }).toString(),
  });
  const json = JSON.parse(await res.text());
  const result = (json && json.data && json.data.result) || [];
  return result.map((item) => {
    const song = item.song || item;
    return {
      id: song.id,
      title: song.name,
      artist: (song.artists || []).map((a) => a.name).join('/'),
      album: song.album && song.album.name,
    };
  }).filter((s) => s.id && s.title);
}

async function shazamRecognize(pcmBuf) {
  const sz = shazamio();
  if (!sz) return null;
  const f32 = pcmToFloat32(pcmBuf);
  const sig = sz.DecodedSignature.new(f32, 16000, 1);
  try {
    const url = 'https://amp.shazam.com/discovery/v5/en-US/GB/iphone/-/tag/'
      + crypto.randomUUID().toUpperCase() + '/' + crypto.randomUUID().toUpperCase()
      + '?sync=true&webv3=true&sampling=true&connected=&shazamapiversion=v3&sharehub=true&hubv5minorversion=v5.1&hidelb=true&video=v3';
    const res = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(15000),
      headers: {
        'Content-Type': 'application/json',
        'Accept-Language': 'en-US',
        'User-Agent': 'Dalvik/2.1.0 (Linux; U; Android 5.0.2; VS980 4G Build/LRX22G)',
      },
      body: JSON.stringify({
        timezone: 'Asia/Shanghai',
        signature: { uri: sig.uri, samplems: sig.samplems },
        timestamp: Date.now(),
        context: {},
        geolocation: {},
      }),
    });
    const json = JSON.parse(await res.text());
    const track = json && json.track;
    if (!track || !track.title) return null;
    let album = null, year = null;
    for (const sec of (track.sections || [])) {
      for (const m of (sec.metadata || [])) {
        if (m.title === 'Album') album = m.text;
        if (m.title === 'Released') year = m.text;
      }
    }
    return {
      title: track.title, artist: track.subtitle || '',
      album, year, genre: (track.genres && track.genres.primary) || null,
      pic: (track.images && track.images.coverart) || null,
    };
  } finally { if (sig.free) sig.free(); }
}

/* ---------- 静态文件 ---------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ico': 'image/x-icon',
};
function serveFile(req, res, file) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      if (!res.headersSent && !res.destroyed) { res.writeHead(404); res.end('Not found'); }
      return;
    }
    const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'public, max-age=300' });
      res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      ETag: etag,
      'Cache-Control': 'public, max-age=300',
    });
    if (req.method === 'HEAD') { res.end(); return; }
    const stream = fs.createReadStream(file);
    stream.on('error', () => { if (!res.destroyed) res.destroy(); });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  });
}

// index.html 注入：viewport meta + bridge.js（须在 api.js 之前）+ mobile.css
// React 构建版（web-dist/ 存在时优先）：bridge.js 插到 module 脚本前（module 延迟执行，bridge 先跑），
// viewport 与 mobile.css 已分别内建于 web/index.html 与打包 CSS，无需再注入。
let indexCache = null;
const WEBDIST = path.join(ROOT, 'web-dist');
const STATIC_ROOT = fs.existsSync(path.join(WEBDIST, 'index.html')) ? WEBDIST : RENDERER;
function mobileIndex() {
  if (indexCache) return indexCache;
  let html = fs.readFileSync(path.join(STATIC_ROOT, 'index.html'), 'utf8');
  if (STATIC_ROOT === WEBDIST) {
    html = html.replace('<script type="module"',
      '<script src="/__mobile/bridge.js"></script>\n<script type="module"');
  } else {
    html = html.replace('<meta charset="UTF-8">',
      '<meta charset="UTF-8">\n<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">');
    html = html.replace('<link rel="stylesheet" href="styles.css">',
      '<link rel="stylesheet" href="styles.css">\n<link rel="stylesheet" href="/__mobile/mobile.css">');
    html = html.replace('<script src="api.js"></script>',
      '<script src="/__mobile/bridge.js"></script>\n<script src="api.js"></script>');
  }
  indexCache = html;
  return html;
}

const MAX_BODY_BYTES = 64 * 1024 * 1024;
const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = [];
  let length = 0, settled = false;
  const fail = (err) => { if (!settled) { settled = true; reject(err); } };
  req.on('data', (c) => {
    if (settled) return;
    length += c.length;
    if (length > MAX_BODY_BYTES) { fail(new Error('body too large')); req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks, length)); } });
  req.on('error', fail);
  req.on('close', () => { if (!settled && !req.complete) fail(new Error('request aborted')); });
});
const sendJson = (res, obj, code = 200) => {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
};
const imageCache = new Map();

/* ---------- 路由 ---------- */
const server = http.createServer(async (req, res) => {
  let u, p = '';
  try {
    u = new URL(req.url, 'http://x');
    p = u.pathname;
  } catch {
    res.writeHead(400); res.end('bad request'); return;
  }
  try {
    if (p === '/' || p === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(mobileIndex());
      return;
    }
    if (p.startsWith('/__mobile/')) {
      const name = p.slice('/__mobile/'.length);
      if (!MOBILE_ASSETS.has(name)) { res.writeHead(403); res.end(); return; }
      serveFile(req, res, path.join(__dirname, name));
      return;
    }

    if (p === '/api/download' && req.method === 'POST') {
      if (preparingDownloads >= 2) { sendJson(res, { message: '请等待当前下载准备完成' }, 429); return; }
      preparingDownloads++;
      let dir;
      try {
        const payload = JSON.parse((await readBody(req)).toString('utf8'));
        for (const address of payload.audioUrl ? [payload.url, payload.audioUrl] : [payload.url]) {
          const target = parseHttpsUrl(address);
          if (!DOWNLOAD_HOST.test(target.hostname)) throw new Error('无效的视频地址');
        }
        dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'biu-export-'));
        const filePath = path.join(dir, 'video.mp4');
        await saveVideo({ ...payload, filePath, fetch, headers: { 'User-Agent': UA, Referer: REFERER },
          ffmpeg: path.join(ROOT, 'dist/cloud-runtime', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg') });
        if (downloads.size >= 16) {
          const [oldTicket, oldItem] = downloads.entries().next().value;
          downloads.delete(oldTicket);
          clearTimeout(oldItem.timer);
          fs.promises.rm(oldItem.dir, { recursive: true, force: true }).catch(() => {});
        }
        const ticket = crypto.randomUUID();
        const timer = setTimeout(() => { downloads.delete(ticket); fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}); }, 10 * 60 * 1000);
        timer.unref();
        const safeName = String(payload.filename || 'video.mp4').replace(/[\\/:*?"<>|]/g, '-');
        downloads.set(ticket, { dir, filePath, filename: safeName, timer });
        sendJson(res, { ticket });
      } catch (error) {
        if (dir) await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
        sendJson(res, { message: error.message }, 500);
      } finally { preparingDownloads--; }
      return;
    }
    if (p === '/api/download' && req.method === 'GET') {
      const ticket = u.searchParams.get('ticket'), item = downloads.get(ticket);
      if (!item) { res.writeHead(404); res.end(); return; }
      downloads.delete(ticket); clearTimeout(item.timer);
      let cleaned = false;
      const clean = () => {
        if (cleaned) return;
        cleaned = true;
        fs.promises.rm(item.dir, { recursive: true, force: true }).catch(() => {});
      };
      try {
        const st = await fs.promises.stat(item.filePath);
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': st.size,
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(item.filename)}` });
        const stream = fs.createReadStream(item.filePath);
        res.on('close', () => { stream.destroy(); clean(); });
        stream.on('error', () => { clean(); res.destroy(); });
        stream.pipe(res);
      } catch {
        clean();
        if (!res.headersSent) { res.writeHead(404); res.end(); }
      }
      return;
    }

    // B 站接口代理（get/post 合一）
    if (p === '/api/req' && req.method === 'POST') {
      const payload = JSON.parse((await readBody(req)).toString('utf8'));
      let targetUrl;
      try { targetUrl = parseHttpsUrl(payload.url); } catch { sendJson(res, { status: 400, body: 'bad url' }); return; }
      const revision = authSession.revision, authenticated = !!authSession.state?.isLogin;
      try {
        let r;
        if (payload.method === 'post') {
          const params = new URLSearchParams();
          Object.entries(payload.body || {}).forEach(([k, v]) => {
            if (v !== undefined && v !== null) params.set(k, String(v));
          });
          if (BILI_AUTH_HOST.test(targetUrl.hostname) && jar.bili_jct && !params.has('csrf')) params.set('csrf', jar.bili_jct);
          r = await biliFetch(targetUrl.href, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: params.toString(),
          });
        } else {
          r = await biliFetch(targetUrl.href, payload.opts || {});
        }
        const response = { status: r.status, body: payload.opts?.responseType === 'bytes'
          ? Array.from(new Uint8Array(await r.arrayBuffer())) : await r.text() };
        authSession.observe(targetUrl.href, response, revision, authenticated);
        sendJson(res, { ...response, auth: authSession.state });
      } catch (e) { sendJson(res, { status: -1, body: String(e) }); }
      return;
    }

    // 封面图 → dataURL（带 32 项 LRU 缓存 + 10MB 上限）
    if (p === '/api/image') {
      const target = u.searchParams.get('url') || '';
      try {
        const targetUrl = parseHttpsUrl(target);
        const cached = imageCache.get(targetUrl.href);
        if (cached) {
          imageCache.delete(targetUrl.href);
          imageCache.set(targetUrl.href, cached);
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end(cached);
          return;
        }
        const r = await biliFetch(targetUrl.href, { timeoutMs: 10000 });
        if (!r.ok) { res.writeHead(200); res.end(''); return; }
        const cl = Number(r.headers.get('content-length') || 0);
        if (cl > 10 * 1024 * 1024) { try { r.body?.cancel?.().catch?.(() => {}); } catch {} res.writeHead(200); res.end(''); return; }
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.byteLength > 10 * 1024 * 1024) { res.writeHead(200); res.end(''); return; }
        const mime = (r.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
        const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
        imageCache.set(targetUrl.href, dataUrl);
        if (imageCache.size > 32) imageCache.delete(imageCache.keys().next().value);
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(dataUrl);
      } catch (e) { res.writeHead(200); res.end(''); }
      return;
    }

    // 音视频流代理：Range 透传 + CORS；客户端断开即取消上游，避免 CDN 连接配额被占满
    if (p === '/media') {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Allow-Headers': 'Range',
        });
        res.end();
        return;
      }
      const target = u.searchParams.get('url') || '';
      let targetUrl;
      try { targetUrl = parseHttpsUrl(target); } catch { res.writeHead(400); res.end('bad url'); return; }
      const ck = cookieHeaderFor(targetUrl.hostname);
      const headers = {
        'User-Agent': UA, 'Referer': REFERER,
        ...(ck ? { Cookie: ck } : {}),
      };
      if (req.headers.range) headers.Range = req.headers.range;
      const controller = new AbortController();
      const abort = () => controller.abort();
      req.on('close', abort);
      res.on('close', abort);
      const timer = setTimeout(abort, 8000);
      try {
        const isHead = req.method === 'HEAD';
        const remote = await fetch(targetUrl.href, { method: isHead ? 'HEAD' : 'GET', headers, signal: controller.signal });
        clearTimeout(timer);
        const out = {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Length, Content-Range',
        };
        ['content-type', 'content-length', 'content-range', 'accept-ranges'].forEach((h) => {
          const v = remote.headers.get(h);
          if (v) out[h] = v;
        });
        const dl = u.searchParams.get('dl');
        if (dl) out['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(dl)}`;
        res.writeHead(remote.status, out);
        if (isHead || !remote.body || remote.status === 204 || remote.status === 205 || remote.status === 304) {
          if (remote.body) remote.body.cancel().catch(() => {});
          res.end();
          return;
        }
        await pipeline(Readable.fromWeb(remote.body), res);
      } catch (e) {
        clearTimeout(timer);
        if (!res.headersSent && !res.destroyed) { res.writeHead(502); res.end(); }
        else if (!res.destroyed && !res.writableEnded) res.end();
      } finally {
        req.removeListener('close', abort);
        res.removeListener('close', abort);
      }
      return;
    }

    // 数据仓
    if (p === '/store/get') {
      const k = u.searchParams.get('key') || '';
      if (FORBIDDEN_KEYS.has(k)) { sendJson(res, null); return; }
      const v = readStore()[k];
      sendJson(res, v === undefined ? null : v);
      return;
    }
    if (p === '/store/set' && req.method === 'POST') {
      const { key, val } = JSON.parse((await readBody(req)).toString('utf8'));
      const k = String(key ?? '');
      if (!k || FORBIDDEN_KEYS.has(k)) { sendJson(res, { ok: false, error: 'invalid key' }, 400); return; }
      readStore()[k] = val;
      scheduleStoreWrite();
      sendJson(res, { ok: true });
      return;
    }

    // 扫码登录
    if (p === '/auth/status') { sendJson(res, await getAuthStatus({ force: u.searchParams.get('force') !== '0' })); return; }
    if (p === '/auth/qr-start') {
      try {
        const r = await biliFetch('https://passport.bilibili.com/x/passport-login/web/qrcode/generate',
          { referer: 'https://passport.bilibili.com/login' });
        const json = JSON.parse(await r.text());
        if (json.code !== 0 || !json.data) throw new Error(json.message || '无法生成二维码');
        const QRCode = require('qrcode');
        sendJson(res, {
          ok: true,
          key: json.data.qrcode_key,
          image: await QRCode.toDataURL(json.data.url, { width: 320, margin: 1, color: { dark: '#171810', light: '#ffffff' } }),
        });
      } catch (e) { sendJson(res, { ok: false, message: String(e.message || e) }); }
      return;
    }
    if (p === '/auth/qr-poll') {
      try {
        const r = await biliFetch('https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key='
          + encodeURIComponent(u.searchParams.get('key') || ''), { referer: 'https://passport.bilibili.com/login' });
        const json = JSON.parse(await r.text());
        if (json.code !== 0 || !json.data) throw new Error(json.message || '二维码轮询失败');
        const result = { ok: true, code: json.data.code, message: json.data.message || '' };
        if (json.data.code === 0) { authSession.reset(); result.auth = await getAuthStatus(); }
        sendJson(res, result);
      } catch (e) { sendJson(res, { ok: false, message: String(e.message || e) }); }
      return;
    }
    if (p === '/auth/logout' && req.method === 'POST') {
      ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid'].forEach((k) => delete jar[k]);
      saveJar();
      authSession.reset({ isLogin: false });
      sendJson(res, { isLogin: false });
      return;
    }

    // 短信验证码登录（与桌面端同一流程：极验参数 → 发短信 → 验证码登录）
    if (p === '/auth/sms-captcha') {
      try {
        const r = await biliFetch('https://passport.bilibili.com/x/passport-login/captcha?source=main_web',
          { referer: 'https://passport.bilibili.com/login' });
        const json = JSON.parse(await r.text());
        if (json.code !== 0 || !json.data || !json.data.geetest) throw new Error(json.message || '获取验证参数失败');
        sendJson(res, { ok: true, token: json.data.token, gt: json.data.geetest.gt, challenge: json.data.geetest.challenge });
      } catch (e) { sendJson(res, { ok: false, message: String(e.message || e) }); }
      return;
    }
    if ((p === '/auth/sms-send' || p === '/auth/sms-login') && req.method === 'POST') {
      try {
        const payload = JSON.parse((await readBody(req)).toString('utf8'));
        const params = p === '/auth/sms-send'
          ? { cid: payload.cid || 86, tel: payload.tel, source: 'main_web',
              token: payload.token, challenge: payload.challenge, validate: payload.validate, seccode: payload.seccode }
          : { cid: payload.cid || 86, tel: payload.tel, code: payload.code, source: 'main_web',
              captcha_key: payload.captchaKey, keep: true };
        const r = await biliFetch('https://passport.bilibili.com/x/passport-login/web'
          + (p === '/auth/sms-send' ? '/sms/send' : '/login/sms'), {
          method: 'POST',
          referer: 'https://passport.bilibili.com/login',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams(params).toString(),
        });
        const json = JSON.parse(await r.text());
        if (p === '/auth/sms-send') {
          sendJson(res, { ok: json.code === 0, message: json.message || '', captchaKey: json.data && json.data.captcha_key });
        } else if (json.code !== 0) {
          sendJson(res, { ok: false, message: json.message || '登录失败' });
        } else {
          authSession.reset();
          sendJson(res, { ok: true, auth: await getAuthStatus() });
        }
      } catch (e) { sendJson(res, { ok: false, message: String(e.message || e) }); }
      return;
    }

    // MixSplitR 识曲：原始 PCM（Float32 小端）放 body，区间走 query
    if (p === '/api/ncm-recognize' && req.method === 'POST') {
      try {
        const pcm = await readBody(req);
        const list = await ncmRecognize(pcm, +(u.searchParams.get('from') || 0), +(u.searchParams.get('len') || 0));
        sendJson(res, list || []);
      } catch (e) { sendJson(res, []); }
      return;
    }
    if (p === '/api/shazam-recognize' && req.method === 'POST') {
      try {
        const pcm = await readBody(req);
        sendJson(res, await shazamRecognize(pcm));
      } catch (e) { sendJson(res, null); }
      return;
    }

    // 其余按静态文件处理（React 构建版优先，否则旧版 renderer/）
    let decodedPath;
    try { decodedPath = decodeURIComponent(p); } catch { res.writeHead(400); res.end(); return; }
    const f = path.normalize(path.join(STATIC_ROOT, decodedPath));
    if (f !== STATIC_ROOT && !f.startsWith(STATIC_ROOT + path.sep)) { res.writeHead(403); res.end(); return; }
    serveFile(req, res, f);
  } catch (e) {
    console.error(p, e);
    if (!res.headersSent) sendJson(res, { error: String(e.message || e) }, 500);
    else if (!res.destroyed && !res.writableEnded) res.end();
  }
});

server.listen(PORT, HOST, () => {
  void ensureBuvid();
  const ips = Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && (i.family === 'IPv4' || i.family === 4) && !i.internal).map((i) => i.address);
  console.log(`Biu Player 移动版已启动：`);
  console.log(`  本机:   http://localhost:${PORT}`);
  ips.forEach((ip) => console.log(`  局域网: http://${ip}:${PORT}  ← 手机浏览器打开这个`));
});
