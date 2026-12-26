/* Biu Player · 主进程 */
const { app, BrowserWindow, ipcMain, net, session, protocol, dialog, nativeImage, clipboard, safeStorage, Tray, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { create: createAuthSession, decode: decodeAuth, NAV: AUTH_NAV } = require('./renderer/auth-session');
const { saveVideo } = require('./video-download');
const { createLanSync, createSyncLibraryReader } = require('./lan-sync');
const { createDesktopSyncCompute } = require('./renderer/desktop-sync-worker');
const { createVideoCloudSync } = require('./video-cloud-sync');
const { createVideoRuntime } = require('./cloud-video-runtime');
const { createBiliVideoApi } = require('./cloud-video-bili');

// 桌面 Chrome UA + B 站页面 Referer（CDN 无 Referer 会 403）
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';
// 需要统一补 Referer/UA 的 B 站 CDN 域名
const CDN_HOSTS = ['bilivideo.com', 'bilivideo.cn', 'hdslb.com', 'acgvideo.com', 'akamaized.net'];
const CDN_URL_PATTERNS = CDN_HOSTS.flatMap((d) => [`*://${d}/*`, `*://*.${d}/*`]);
const BILI_COOKIE_HOST = /(^|\.)(bilibili\.com|bilivideo\.(com|cn)|hdslb\.com|acgvideo\.com)$/i;
const BILI_AUTH_HOST = /(^|\.)bilibili\.com$/i;
const DOWNLOAD_HOST = /(^|\.)(bilivideo\.(com|cn)|acgvideo\.com|akamaized\.net)$/i;

function parseHttpsUrl(raw) {
  const parsed = new URL(String(raw || ''));
  if (parsed.protocol !== 'https:') throw new Error('仅允许 HTTPS 请求');
  return parsed;
}

function pcmToFloat32(pcm) {
  if (!pcm) return new Float32Array(0);
  if (ArrayBuffer.isView(pcm)) {
    const len = Math.floor(pcm.byteLength / 4);
    if (pcm.byteOffset % 4 === 0) return new Float32Array(pcm.buffer, pcm.byteOffset, len);
    const copy = new Uint8Array(len * 4);
    copy.set(new Uint8Array(pcm.buffer, pcm.byteOffset, len * 4));
    return new Float32Array(copy.buffer);
  }
  return new Float32Array(pcm, 0, Math.floor(pcm.byteLength / 4));
}

// 媒体通过应用内安全代理流式读取，浏览器侧无需直接跨域访问带签名的 CDN URL。
protocol.registerSchemesAsPrivileged([{
  scheme: 'biu-media',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
}]);

let mainWin = null;
let cloudTray = null, keepCloudRunning = false, quitting = false;
let lyricWin = null; // 桌面歌词悬浮窗
let loginWin = null; // B 站官方验证码登录窗
let buvid3 = ''; // 匿名访客标识：搜索 / playurl / view 接口风控需要
let buvid4 = '';
// One local writer per userData directory, including repeated launches from Finder/CLI.
const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) app.quit();
app.on('second-instance', () => { if(app.isReady())showMainWindow(); });
app.on('before-quit', () => { quitting = true; });

function showMainWindow() {
  if(!mainWin || mainWin.isDestroyed())createWindow();
  if(mainWin.isMinimized())mainWin.restore();
  mainWin.show();mainWin.focus();
}
function updateCloudBackground(status) {
  if(quitting)return;
  keepCloudRunning=!!(status.signedIn && status.enabled || status.busy);
  if(keepCloudRunning && !cloudTray) {
    const icon=nativeImage.createFromPath(path.join(__dirname,'renderer/assets/icon.png')).resize({width:18,height:18});
    cloudTray=new Tray(icon);
    // macOS can leave the native status-item tooltip visible after the pointer
    // moves away. The context menu already identifies the app and its actions.
    if(process.platform!=='darwin')cloudTray.setToolTip('Biu Player · 云同步后台运行');
    cloudTray.setContextMenu(Menu.buildFromTemplate([
      {label:'打开 Biu Player',click:showMainWindow},
      {type:'separator'},
      {label:'完全退出',click:()=>app.quit()},
    ]));
    cloudTray.on('click',showMainWindow);
  } else if(!keepCloudRunning && cloudTray) {
    cloudTray.destroy();cloudTray=null;
    if(!mainWin && BrowserWindow.getAllWindows().length===0)app.quit();
  }
}

/* ---------- WBI 签名（参考 wood3n/biu：/x/player/wbi/playurl 等接口需要） ---------- */
const MIXIN_TAB = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16,
  24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63,
  57, 62, 11, 36, 20, 34, 44, 52];
let wbiKeys = null;
let wbiKeysAt = 0;
let wbiKeysPending = null;

async function getWbiKeys() {
  if (wbiKeys && Date.now() - wbiKeysAt < 12 * 3600 * 1000) return wbiKeys;
  if (wbiKeysPending) return wbiKeysPending;
  wbiKeysPending = (async () => {
    const res = await fetchWithFallback('https://api.bilibili.com/x/web-interface/nav', {
      headers: { 'User-Agent': UA, Referer: REFERER },
    });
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

// 对 URL 查询串做 WBI 签名，返回带 wts + w_rid 的新查询串
async function signWbi(query) {
  const keys = await getWbiKeys();
  const params = new URLSearchParams(query);
  params.set('wts', Math.floor(Date.now() / 1000));
  const entries = [...params.entries()]
    .map(([k, v]) => [k, String(v).replace(/[!'()*]/g, '')])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const q = entries.map(([key, value]) => encodeURIComponent(key) + '=' + encodeURIComponent(value)).join('&');
  const wrid = crypto.createHash('md5').update(q + keys.mixin).digest('hex');
  return q + '&w_rid=' + wrid;
}

// 通过 spi 接口获取并持久化 buvid3/buvid4 到 Electron cookie jar：
// net.fetch 在 credentials:'include' 且 jar 非空时会用 jar 覆盖手动 Cookie 头，
// 不落进 jar 会导致 LIVE_BUVID / SESSDATA 存在时 buvid3 丢失并触发 /view 全量 412。
let buvidPending = null;
let buvidFailedAt = 0;
async function persistBuvid(b3, b4) {
  if (!b3) return;
  const exp = Math.floor(Date.now() / 1000) + 365 * 86400;
  const persist = [
    session.defaultSession.cookies.set({
      url: 'https://www.bilibili.com/', name: 'buvid3', value: b3,
      domain: '.bilibili.com', path: '/', expirationDate: exp,
    }).catch(() => {}),
  ];
  if (b4) {
    persist.push(session.defaultSession.cookies.set({
      url: 'https://www.bilibili.com/', name: 'buvid4', value: b4,
      domain: '.bilibili.com', path: '/', expirationDate: exp,
    }).catch(() => {}));
  }
  await Promise.all(persist);
  biliCookieMapCache = null;
}

async function ensureBuvid() {
  if (buvid3) {
    await persistBuvid(buvid3, buvid4);
    return buvid3;
  }
  if (Date.now() - buvidFailedAt < 60_000) return '';
  if (buvidPending) return buvidPending;
  buvidPending = (async () => {
    try {
      const res = await fetchWithFallback('https://api.bilibili.com/x/frontend/finger/spi', {
        headers: { 'User-Agent': UA, Referer: REFERER },
      });
      const data = JSON.parse(await res.text());
      buvid3 = (data.data && data.data.b_3) || '';
      buvid4 = (data.data && data.data.b_4) || '';
      if (!buvid3) {
        buvidFailedAt = Date.now();
      } else {
        await persistBuvid(buvid3, buvid4);
      }
    } catch (e) {
      buvidFailedAt = Date.now();
      console.error('获取 buvid3 失败:', e);
    }
    return buvid3;
  })().finally(() => { buvidPending = null; });
  return buvidPending;
}

/* ---------- Shazam：shazamio-core WASM 指纹签名 ---------- */
// 懒加载 shazamio-core（wasm-bindgen Node 构建，require 即同步就绪）
let shazamioMod = null;
function getShazamio() {
  if (!shazamioMod) shazamioMod = require(path.join(__dirname, 'node_modules/shazamio-core/node/shazamio-core.js'));
  return shazamioMod;
}
// pcmF32: ArrayBuffer（Float32 单声道 @16000Hz）→ Shazam 匹配结果或 null
async function shazamRecognize(pcmF32) {
  const sz = getShazamio();
  const f32 = pcmToFloat32(pcmF32);
  const sig = sz.DecodedSignature.new(f32, 16000, 1);
  try {
    const url = 'https://amp.shazam.com/discovery/v5/en-US/GB/iphone/-/tag/'
      + crypto.randomUUID().toUpperCase() + '/' + crypto.randomUUID().toUpperCase()
      + '?sync=true&webv3=true&sampling=true&connected=&shazamapiversion=v3&sharehub=true&hubv5minorversion=v5.1&hidelb=true&video=v3';
    const res = await fetchWithFallback(url, {
      method: 'POST',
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
    // 专辑/年份在 sections[0].metadata 里；封面取 images.coverart
    let album = null;
    let year = null;
    const sections = track.sections || [];
    for (const sec of sections) {
      (sec.metadata || []).forEach((m) => {
        if (m.title === 'Album') album = m.text;
        if (m.title === 'Released') year = m.text;
      });
    }
    return {
      title: track.title,
      artist: track.subtitle || '',
      album,
      year,
      genre: (track.genres && track.genres.primary) || null,
      pic: (track.images && track.images.coverart) || null,
    };
  } finally { sig.free(); }
}

/* ---------- 登录态 / Cookie ---------- */
let biliCookieMapCache = null;
async function getBiliCookiesMap() {
  if (!biliCookieMapCache) {
    const saved = await session.defaultSession.cookies.get({ url: 'https://www.bilibili.com/' });
    const map = new Map();
    for (let i = 0; i < saved.length; i++) map.set(saved[i].name, saved[i].value);
    biliCookieMapCache = map;
  }
  return biliCookieMapCache;
}
async function cookieHeader(extraCookie = '') {
  const cached = await getBiliCookiesMap();
  const values = new Map(cached);
  const bv = values.get('buvid3') || await ensureBuvid();
  if (bv && !values.has('buvid3')) values.set('buvid3', bv);
  if (buvid4 && !values.has('buvid4')) values.set('buvid4', buvid4);
  if (extraCookie) {
    String(extraCookie).split(';').forEach((part) => {
      const pos = part.indexOf('=');
      if (pos > 0) values.set(part.slice(0, pos).trim(), part.slice(pos + 1).trim());
    });
  }
  let out = '';
  for (const [key, value] of values) out += (out ? '; ' : '') + `${key}=${value}`;
  return out;
}

// 带直连兜底的请求：Electron net.fetch 走 Chromium 网络栈，会应用系统代理，
// 代理规则/TLS 拦截对个别域名（如 interface.music.163.com）可能直接重置连接（net::ERR_FAILED）。
// 网络层失败时用 Node 内置 undici fetch 直连重试（默认不走系统代理；Cookie 等头部是显式传递的，行为一致）。
const fetchWithFallback = require('./renderer/network-request').create({
  primary: (url, opts) => net.fetch(url, opts),
  direct: (url, opts) => fetch(url, opts),
});
// 媒体 CDN 主链路超时 3.5s 后快速切直连（5.5s），总预算 ≤ 9s 与渲染层首帧等待对齐。
const mediaFetchWithFallback = require('./renderer/network-request').create({
  primary: (url, opts) => net.fetch(url, opts),
  direct: (url, opts) => fetch(url, opts),
  primaryTimeout: 3500,
  directTimeout: 5500,
});

async function biliFetch(url, opts = {}) {
  const parsed = parseHttpsUrl(url);
  let finalUrl = parsed.href;
  if (opts.wbi) {
    finalUrl = parsed.origin + parsed.pathname + '?' + (await signWbi(parsed.search.slice(1)));
  }
  const isBiliHost = BILI_COOKIE_HOST.test(parsed.hostname);
  const cookie = isBiliHost ? await cookieHeader(opts.cookie) : String(opts.cookie || '');
  let timer = null;
  let signal = opts.signal;
  if (!signal) {
    const controller = new AbortController();
    timer = setTimeout(() => controller.abort(new Error('请求超时')), opts.timeoutMs || 15000);
    timer.unref?.();
    signal = controller.signal;
  }
  try {
    const res = await (opts.noFallback ? net.fetch : fetchWithFallback)(finalUrl, {
      signal,
      method: opts.method || 'GET',
      credentials: isBiliHost && !opts.cookie ? 'include' : 'omit',
      referrerPolicy: 'unsafe-url',
      headers: {
        'User-Agent': UA,
        Referer: opts.referer || REFERER,
        ...(cookie ? { Cookie: cookie } : {}),
        ...(opts.headers || {}),
      },
      ...(opts.body ? { body: opts.body } : {}),
    });
    if (timer) {
      const origText = res.text.bind(res);
      const origBuf = res.arrayBuffer.bind(res);
      const origJson = res.json.bind(res);
      res.text = () => origText().finally(() => clearTimeout(timer));
      res.arrayBuffer = () => origBuf().finally(() => clearTimeout(timer));
      res.json = () => origJson().finally(() => clearTimeout(timer));
    }
    return res;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

const authSession = createAuthSession({ verify: async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await biliFetch(AUTH_NAV, { signal: controller.signal });
    return decodeAuth(res.status, await res.text());
  } finally { clearTimeout(timer); }
} });
authSession.subscribe(auth => notifyAuthChanged(auth));
function getAuthStatus(options = { force: true }) { return authSession.check(options); }
function observeAuthResponse(url, response, revision) {
  authSession.observe(url, response, revision, !!authSession.state?.isLogin);
  return response;
}

function notifyAuthChanged(auth) {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('auth:changed', auth);
}

function openOfficialLogin() {
  if (loginWin && !loginWin.isDestroyed()) {
    loginWin.focus();
    return;
  }
  const parentWin = mainWin && !mainWin.isDestroyed() ? mainWin : undefined;
  loginWin = new BrowserWindow({
    width: 1040,
    height: 760,
    minWidth: 900,
    minHeight: 680,
    parent: parentWin,
    modal: !!parentWin,
    show: false,
    title: 'Bilibili 验证码登录',
    backgroundColor: '#ffffff',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  const win = loginWin;
  let checking = false;
  let recheck = false;
  const check = async () => {
    if (!loginWin || loginWin !== win || win.isDestroyed()) return;
    if (checking) { recheck = true; return; }
    checking = true;
    try {
      const auth = await getAuthStatus();
      if (auth.isLogin && loginWin === win && !win.isDestroyed()) win.close();
    } finally {
      checking = false;
      if (recheck && loginWin === win && !win.isDestroyed()) {
        recheck = false;
        void check();
      }
    }
  };
  const cookieChanged = (_event, cookie, _cause, removed) => {
    if (!removed && BILI_AUTH_HOST.test(cookie.domain || '')
      && (cookie.name === 'SESSDATA' || cookie.name === 'DedeUserID')) {
      if (cookie.name === 'SESSDATA') authSession.reset();
      void check();
    }
  };
  const loginCheckTimer = setInterval(check, 2000);
  session.defaultSession.cookies.on('changed', cookieChanged);
  win.webContents.on('page-title-updated', (event) => {
    event.preventDefault();
    if (!win.isDestroyed()) win.setTitle('Bilibili 验证码登录');
  });
  win.webContents.on('did-finish-load', check);
  win.on('closed', () => {
    clearInterval(loginCheckTimer);
    session.defaultSession.cookies.removeListener('changed', cookieChanged);
    if (loginWin === win) loginWin = null;
  });
  win.once('ready-to-show', () => { if (!win.isDestroyed()) win.show(); });
  win.loadURL('https://passport.bilibili.com/login');
}

function createWindow() {
  mainWin = new BrowserWindow({
    // 启动即最小尺寸
    width: 1120,
    height: 720,
    minWidth: 1120,
    minHeight: 720,
    show: false,
    frame: false, // 使用应用内右上角窗口控制，彻底隐藏系统红绿灯
    roundedCorners: true,
    icon: path.join(__dirname, 'renderer/assets/icon.png'),
    backgroundColor: '#141610',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  let revealed = false;
  const revealWindow = () => {
    if (revealed || !mainWin || mainWin.isDestroyed()) return;
    revealed = true;
    mainWin.show();
  };
  const revealFallback = setTimeout(revealWindow, 1500);
  mainWin.once('ready-to-show', () => { clearTimeout(revealFallback); revealWindow(); });
  // 发布包默认使用当前 React 界面；源码未构建时回退旧界面，BIU_WEB_UI=0 可显式选择旧版。
  const useWebUi = process.env.BIU_WEB_UI !== '0'
    && fs.existsSync(path.join(__dirname, 'web-dist/index.html'));
  mainWin.loadFile(path.join(__dirname, useWebUi ? 'web-dist/index.html' : 'renderer/index.html'));
  mainWin.on('closed', () => {
    clearTimeout(revealFallback);
    mainWin = null;
    if (lyricWin && !lyricWin.isDestroyed()) lyricWin.close();
    if (loginWin && !loginWin.isDestroyed()) loginWin.close();
  });
}

app.whenReady().then(() => {
  if (!primaryInstance) return;
  session.defaultSession.cookies.on('changed', (_event, cookie) => {
    if (BILI_AUTH_HOST.test(cookie?.domain || '')) biliCookieMapCache = null;
  });
  // 渲染层右上角三个圆形按钮 → 窗口控制
  ipcMain.on('win:min', () => { if (mainWin && !mainWin.isDestroyed()) mainWin.minimize(); });
  ipcMain.on('win:max', () => {
    if (!mainWin || mainWin.isDestroyed()) return;
    if (mainWin.isMaximized()) mainWin.unmaximize();
    else mainWin.maximize();
  });
  ipcMain.on('win:close', () => { if (mainWin && !mainWin.isDestroyed()) mainWin.close(); });
  // 开发态 Dock 图标（打包后由 app bundle 提供）
  if (process.platform === 'darwin' && !app.isPackaged) {
    // Dock 按整张画布缩放；为满幅图标补上约 10% 的透明边距，与系统图标视觉大小一致。
    // 只处理开发态 Dock，不改变应用内和启动动画所用的原图。
    const canvasSize = 1024;
    const artworkSize = 820;
    const inset = (canvasSize - artworkSize) / 2;
    const artwork = nativeImage.createFromPath(path.join(__dirname, 'renderer/assets/icon.png'))
      .resize({ width: artworkSize, height: artworkSize, quality: 'best' });
    const pixels = artwork.toBitmap({ scaleFactor: 1 });
    const canvas = Buffer.alloc(canvasSize * canvasSize * 4);
    for (let row = 0; row < artworkSize; row++) {
      pixels.copy(canvas, ((row + inset) * canvasSize + inset) * 4,
        row * artworkSize * 4, (row + 1) * artworkSize * 4);
    }
    app.dock.setIcon(nativeImage.createFromBitmap(canvas, {
      width: canvasSize, height: canvasSize, scaleFactor: 1,
    }));
  }
  protocol.handle('biu-media', async (request) => {
    const parsed = new URL(request.url);
    const target = parsed.searchParams.get('url') || '';
    let targetUrl;
    try { targetUrl = parseHttpsUrl(target); } catch { return new Response('Invalid media URL', { status: 400 }); }
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'Range',
      } });
    }
    let connectTimer;
    const controller = new AbortController();
    const onRequestAbort = () => controller.abort();
    request.signal?.addEventListener('abort', onRequestAbort, { once: true });
    try {
      const isBiliHost = BILI_COOKIE_HOST.test(targetUrl.hostname);
      const cookie = isBiliHost ? await cookieHeader() : '';
      const range = request.headers.get('range');
      connectTimer = setTimeout(() => controller.abort(), 12000);
      const isHead = request.method === 'HEAD';
      const remote = await mediaFetchWithFallback(targetUrl.href, {
        method: isHead ? 'HEAD' : 'GET',
        credentials: isBiliHost ? 'include' : 'omit',
        referrerPolicy: 'unsafe-url',
        signal: controller.signal,
        headers: {
          'User-Agent': UA,
          Referer: REFERER,
          ...(cookie ? { Cookie: cookie } : {}),
          ...(range ? { Range: range } : {}),
        },
      });
      clearTimeout(connectTimer);
      connectTimer = null;
      const headers = new Headers(remote.headers);
      headers.delete('content-encoding');
      headers.delete('set-cookie');
      headers.set('Access-Control-Allow-Origin', '*');
      headers.set('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Length, Content-Range');
      const noBody = isHead || remote.status === 204 || remote.status === 205 || remote.status === 304 || remote.status >= 400;
      if (noBody || !remote.body) {
        if (remote.body) remote.body.cancel().catch(() => {});
        request.signal?.removeEventListener('abort', onRequestAbort);
        return new Response(null, { status: remote.status, statusText: remote.statusText, headers });
      }
      // 渲染层按需拉取（pull 背压），避免大文件预读撑爆内存；
      // 取消/切歌时立刻中断上游下载，防止遗弃连接占满 CDN 配额。
      let bodyReader = null;
      const cleanup = () => {
        request.signal?.removeEventListener('abort', onRequestAbort);
        controller.abort();
        try {
          if (bodyReader) bodyReader.cancel().catch(() => {});
          else remote.body.cancel().catch(() => {});
        } catch {}
      };
      const body = new ReadableStream({
        async pull(out) {
          try {
            if (!bodyReader) bodyReader = remote.body.getReader();
            const { done, value } = await bodyReader.read();
            if (done) {
              request.signal?.removeEventListener('abort', onRequestAbort);
              out.close();
              return;
            }
            out.enqueue(value);
          } catch (streamError) {
            cleanup();
            try { out.error(streamError); } catch {}
          }
        },
        cancel: cleanup,
      });
      return new Response(body, { status: remote.status, statusText: remote.statusText, headers });
    } catch (error) {
      request.signal?.removeEventListener('abort', onRequestAbort);
      console.error('媒体代理失败:', error);
      return new Response('Media proxy failed', { status: 502 });
    } finally {
      clearTimeout(connectTimer);
    }
  });

  // 关键：给发往 B 站 CDN 的请求统一加 Referer / UA，否则音/图 403
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: CDN_URL_PATTERNS }, (details, callback) => {
    const headers = details.requestHeaders || {};
    for (const key of Object.keys(headers)) {
      const lower = key.toLowerCase();
      if (lower === 'referer' || lower === 'user-agent') delete headers[key];
    }
    headers['Referer'] = REFERER;
    headers['User-Agent'] = UA;
    callback({ requestHeaders: headers });
  });

  // Web Audio 分析器需要可读的跨域媒体响应；仅为 B 站 CDN 补 CORS 响应头。
  session.defaultSession.webRequest.onHeadersReceived({ urls: CDN_URL_PATTERNS }, (details, callback) => {
    const headers = { ...(details.responseHeaders || {}) };
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'access-control-allow-origin') delete headers[key];
    }
    headers['Access-Control-Allow-Origin'] = ['*'];
    callback({ responseHeaders: headers });
  });

  // 通用 GET：带 UA + Referer + Electron 持久化 Cookie，返回文本由渲染层自行解析
  // opts.wbi = true 时对查询串做 WBI 签名（playurl / 字幕等接口风控需要）
  ipcMain.handle('bili:get', async (_e, url, opts = {}) => {
    try {
      const revision = authSession.revision;
      const res = await biliFetch(url, opts);
      return observeAuthResponse(url, { status: res.status, body: opts.responseType === 'bytes'
        ? new Uint8Array(await res.arrayBuffer()) : await res.text() }, revision);
    } catch (e) {
      return { status: -1, body: String(e) };
    }
  });

  // Shazam 识曲：渲染层传入 16kHz 单声道 Float32 PCM，主进程出签名并请求匹配
  ipcMain.handle('shazam:recognize', async (_e, payload) => {
    try {
      return await shazamRecognize(payload.pcm);
    } catch (e) {
      console.error('Shazam 识曲失败:', e);
      return null;
    }
  });

  /* ---------- 本地数据仓：likes / 自建歌单 / 历史 ----------
     之前存在 Chromium localStorage，渲染进程被强杀导致 leveldb 损坏时
     Chromium 会整库删除重建，数据全丢。改为 userData 下独立 JSON：
     写临时文件再原子替换 + .bak 冗余，崩溃也不会留半个文件。 */
  const computeSync = createDesktopSyncCompute();
  const { createStoreWriter, readJsonStore } = require('./desktop-store');
  const storeFile = path.join(app.getPath('userData'), 'biu-store.json');
  const playbackFile = path.join(app.getPath('userData'), 'biu-playback.json');
  const playbackKey = 'biu-playback-session';
  let biuStoreCache, playbackCache;
  const readBiuStore = () => biuStoreCache ??= readJsonStore(storeFile, {});
  const readPlayback = () => {
    // Leave the legacy value available until the first dedicated file is saved.
    if (playbackCache === undefined) {
      playbackCache = readJsonStore(playbackFile, null) ?? readBiuStore()[playbackKey] ?? null;
    }
    return playbackCache;
  };
  const reportStoreError = error => console.warn('本地数据保存失败:', error.code || error.message);
  // A recommendation or listening update rewrites the library, including all
  // playlist artwork. Keep its JSON and UTF-8 conversion off the IPC thread.
  // Explicit transactions and the final quit flush still commit synchronously.
  const storeWriter = createStoreWriter(storeFile, readBiuStore, {
    onError: reportStoreError,
    encodeAsync: value => computeSync('encodeStore', value).catch(() => Buffer.from(JSON.stringify(value))),
  });
  const playbackWriter = createStoreWriter(playbackFile, readPlayback, { onError: reportStoreError });
  const flushBiuStore = () => storeWriter.flush();
  const scheduleBiuStoreWrite = () => storeWriter.changed();
  const flushPendingStores = () => {
    storeWriter.flushPending();
    playbackWriter.flushPending();
  };
  app.on('will-quit', flushPendingStores);
  ipcMain.on('playback:save', (event, snapshot) => {
    playbackCache = snapshot;
    event.returnValue = playbackWriter.flush();
  });
  ipcMain.handle('store:get', (_e, key) => {
    const v = key === playbackKey ? readPlayback() : readBiuStore()[String(key)];
    return v === undefined ? null : v;
  });
  ipcMain.on('store:set', (_e, key, val) => {
    if (key === playbackKey) {
      playbackCache = val;
      playbackWriter.changed();
    } else {
      readBiuStore()[String(key)] = val;
      scheduleBiuStoreWrite();
    }
  });

  const updates = require('./app-updates').createAppUpdates({
    app, updater: require('electron-updater').autoUpdater,
    prepare: () => require('./app-updates').ensureUpdateConfiguration({ app, updater: require('electron-updater').autoUpdater }),
    read: () => readBiuStore()['biu-app-updates'],
    write: value => {
      const store = readBiuStore();
      const prev = store['biu-app-updates'];
      store['biu-app-updates'] = value;
      if (!flushBiuStore()) {
        if (prev === undefined) delete store['biu-app-updates'];
        else store['biu-app-updates'] = prev;
        throw new Error('更新设置保存失败');
      }
    },
    notify: value => { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('app-update:status', value); },
    beforeInstall: () => { quitting = true; flushPendingStores(); },
  });
  for (const action of ['status', 'check', 'download', 'configure', 'install', 'activity']) {
    ipcMain.handle(`app-update:${action}`, (event, value) => {
      if (event.sender !== mainWin?.webContents) throw new Error('更新请求来源无效');
      return action === 'check' ? updates.check(true) : updates[action](value);
    });
  }

  const savedSync = readBiuStore();
  if (!savedSync['biu-lan-device']) {
    savedSync['biu-lan-device'] = crypto.randomUUID();
    scheduleBiuStoreWrite();
  }
  let lanScope = '';
  let lanEnabled = savedSync['biu-lan-auto'] !== false;
  const readSyncLibrary = createSyncLibraryReader(readBiuStore);
  const writeSyncLibrary = (scope, library, base) => {
      library = require('./renderer/library-sync').normalize(library, { discovery: false });
      const suffix = scope ? `@${scope}` : '';
      const before = readBiuStore();
      biuStoreCache = { ...before, [`biu-likes${suffix}`]: library.likes,
        [`biu-library${suffix}`]: library.library || [], [`biu-playlists${suffix}`]: library.playlists };
      if (library.recommendation) biuStoreCache[`biu-recommendation-profiles${suffix}`] = library.recommendation;
      if (!flushBiuStore()) { biuStoreCache = before; throw new Error('电脑保存失败，请检查磁盘空间后重试'); }
      if(mainWin && !mainWin.isDestroyed())mainWin.webContents.send('lan-sync:library', { scope, library, base });
    };
  const lanSync = createLanSync({
    deviceId: savedSync['biu-lan-device'],
    compute: computeSync, stableLibrary: true,
    readLibrary: readSyncLibrary,
    writeLibrary: writeSyncLibrary,
    cloudKeyStatus: scope => videoCloud.lanKeyStatus(scope),
    exchangeCloudKey: (value, scope, isActive) => videoCloud.exchangeLanRecovery(value, scope, isActive),
    onStatus: (status) => {
      if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('lan-sync:status', status);
    },
  });
  const cloudSource = app.isPackaged ? path.join(process.resourcesPath, 'cloud-video') : path.join(__dirname, 'cloud-video');
  const cloudRuntime = createVideoRuntime({
    source: cloudSource, runtime: app.isPackaged ? path.join(cloudSource, 'runtime') : path.join(__dirname, 'dist/cloud-runtime'),
    stringify: request => computeSync('stringify', request),
  });
  const cloudApi = createBiliVideoApi({
    request: (url, options) => biliFetch(url, { ...options, noFallback: options?.method && options.method !== 'GET' }),
    uploadFetch: (url, options) => net.fetch(url, { ...options, headers: { ...options.headers, 'User-Agent': UA, Referer: REFERER } }),
    csrf: async () => (await getBiliCookiesMap()).get('bili_jct') || '',
    coverFile: path.join(cloudSource, 'cover.png'),
  });
  const videoCloud = createVideoCloudSync({
    syncDiscovery: false, compute: computeSync, stableLibrary: true,
    directory: path.join(app.getPath('userData'), 'video-cloud'), api: cloudApi, runtime: cloudRuntime,
    auth: getAuthStatus, readLibrary: readSyncLibrary, writeLibrary: writeSyncLibrary,
    protect: text => { if (!safeStorage.isEncryptionAvailable()) throw new Error('系统密钥保护不可用'); return safeStorage.encryptString(text).toString('base64'); },
    unprotect: text => safeStorage.decryptString(Buffer.from(text, 'base64')),
    onStatus: status => { updateCloudBackground(status);if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('video-cloud:status', status); },
  });
  ipcMain.handle('video-cloud:status', () => videoCloud.status());
  ipcMain.handle('video-cloud:preview', () => videoCloud.loadPreview());
  ipcMain.handle('video-cloud:configure', (_event, patch) => videoCloud.configure({ enabled: patch?.enabled, ...(patch?.intervalHours === undefined ? {} : { intervalHours: patch.intervalHours }) }));
  ipcMain.handle('video-cloud:run', (_event, readOnly = false) => videoCloud.run(readOnly === true, readOnly !== true).then(() => videoCloud.status()));
  ipcMain.handle('video-cloud:export', async () => {
    const recovery = videoCloud.exportRecovery();
    const parent = mainWin && !mainWin.isDestroyed() ? mainWin : undefined;
    const result = await dialog.showSaveDialog(parent, { title: '保存视频云同步恢复密钥', defaultPath: 'Biu-云同步恢复密钥.json', filters: [{name:'恢复密钥',extensions:['json']}] });
    if (!result.canceled && result.filePath) await fs.promises.writeFile(result.filePath, JSON.stringify(recovery), { mode: 0o600 });
    return { canceled: result.canceled };
  });
  ipcMain.handle('video-cloud:import', async () => {
    const parent = mainWin && !mainWin.isDestroyed() ? mainWin : undefined;
    const result = await dialog.showOpenDialog(parent, { title: '导入其他设备的云同步恢复密钥', properties:['openFile'], filters:[{name:'恢复密钥',extensions:['json']}] });
    if (result.canceled || !result.filePaths?.[0]) return videoCloud.status();
    const file = result.filePaths[0];
    if ((await fs.promises.stat(file)).size > 8192) throw new Error('恢复密钥文件过大');
    return videoCloud.importRecovery(JSON.parse(await fs.promises.readFile(file, 'utf8')));
  });
  app.on('before-quit', () => videoCloud.stop());
  ipcMain.handle('lan-sync:configure', (_e, scope = '', enabled) => {
    const normalizedScope = scope == null ? '' : String(scope);
    if (!/^\d{0,20}$/.test(normalizedScope)) throw new Error('同步账号无效');
    lanScope = normalizedScope;
    videoCloud.setAccount(lanScope).catch(() => {});
    if (typeof enabled === 'boolean') {
      const before = readBiuStore()['biu-lan-auto'];
      readBiuStore()['biu-lan-auto'] = enabled;
      if (!flushBiuStore()) { readBiuStore()['biu-lan-auto'] = before; throw new Error('同步设置保存失败，请检查磁盘空间'); }
      lanEnabled = enabled;
    }
    return lanSync.configure(lanScope, lanEnabled);
  });
  ipcMain.handle('lan-sync:status', () => lanSync.status());
  ipcMain.handle('lan-sync:stop', () => { lanScope = ''; lanSync.stop(); videoCloud.setAccount('').catch(() => {}); });
  // Re-advertise after an interface change or a transient discovery failure.
  const lanRetry = setInterval(() => {
    if (!lanScope || !lanEnabled) return;
    lanSync.configure(lanScope, lanEnabled).catch(() => {});
  }, 15000);
  lanRetry.unref();
  app.on('before-quit', () => { clearInterval(lanRetry); lanSync.stop(); });
  lanSync.configure('', lanEnabled);

  // 网易云听歌识曲：vendored afp WASM 指纹 → interface.music.163.com 匹配
  // payload: { pcm: ArrayBuffer（Float32 单声道 @48000Hz）, from, len }（from/len 单位：秒）
  ipcMain.handle('ncm:recognize', async (_e, payload) => {
    try {
      // 渲染层已从原始 44.1/48k 音频截取 clip 并重采样为真实 48kHz Float32，
      // 构造 AudioBuffer 形态（sampleRate + getChannelData）喂给 Encode
      const pcm = pcmToFloat32(payload?.pcm);
      const audio48k = { sampleRate: 48000, getChannelData: () => pcm };
      const encoded = await require(path.join(__dirname, 'vendor/ncm/sandbox.bundle.cjs'))
        .Encode(audio48k, payload.from, payload.len, 0);
      // 直接 fetchWithFallback（不走 biliFetch，避免带 B 站 cookie；代理重置时自动直连重试）
      const res = await fetchWithFallback('https://interface.music.163.com/api/music/audio/match', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'origin': 'chrome-extension://pgphbbekcgpfaekhcbjamjjkegcclhhd',
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/102.0.0.0 Safari/537.36',
        },
        body: new URLSearchParams({
          sessionId: '441df692-afea-4a54-8aff-f5f20fd34f12',
          algorithmCode: 'shazam_v2',
          duration: String(payload.len),
          rawdata: encoded,
          times: '2',
          decrypt: '1',
        }).toString(),
      });
      const json = JSON.parse(await res.text());
      const result = (json && json.data && json.data.result) || [];
      // 每项真实歌曲信息包在 .song 里（外层带 startTime 等匹配信息）
      return result.map((item) => {
        const song = item.song || item;
        return {
          id: song.id,
          title: song.name,
          artist: (song.artists || []).map((a) => a.name).join('/'),
          album: song.album && song.album.name,
        };
      }).filter((s) => s.id && s.title);
    } catch (e) {
      console.error('网易云识曲失败:', e);
      return null;
    }
  });

  // 通用 POST：form 编码，自动从 session Cookie 补 bili_jct 作为 csrf（收藏等写接口需要）
  ipcMain.handle('bili:post', async (_e, url, body = {}) => {
    const revision = authSession.revision;
    try {
      const parsed = parseHttpsUrl(url);
      const params = new URLSearchParams();
      Object.entries(body || {}).forEach(([key, value]) => {
        if (value !== undefined && value !== null) params.set(key, String(value));
      });
      if (BILI_AUTH_HOST.test(parsed.hostname)) {
        const csrf = (await getBiliCookiesMap()).get('bili_jct') || '';
        if (csrf && !params.has('csrf')) params.set('csrf', csrf);
      }
      const res = await biliFetch(parsed.href, {
        method: 'POST',
        noFallback: true,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      });
      return observeAuthResponse(parsed.href, { status: res.status, body: await res.text() }, revision);
    } catch (e) {
      return { status: -1, body: String(e) };
    }
  });

  // 扫码登录：主进程请求与轮询，Cookie 只保存在 Electron session 中。
  ipcMain.handle('auth:status', (_event, options) => getAuthStatus(options));
  ipcMain.handle('auth:qr-start', async () => {
    try {
      const res = await biliFetch('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', {
        referer: 'https://passport.bilibili.com/login',
      });
      const json = JSON.parse(await res.text());
      if (json.code !== 0 || !json.data) throw new Error(json.message || '无法生成二维码');
      return {
        ok: true,
        key: json.data.qrcode_key,
        image: await QRCode.toDataURL(json.data.url, {
          width: 320, margin: 1,
          color: { dark: '#171810', light: '#ffffff' },
        }),
      };
    } catch (e) {
      return { ok: false, message: String(e.message || e) };
    }
  });
  ipcMain.handle('auth:qr-poll', async (_e, key) => {
    try {
      const url = 'https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=' + encodeURIComponent(key);
      const res = await biliFetch(url, { referer: 'https://passport.bilibili.com/login', noFallback: true });
      const json = JSON.parse(await res.text());
      if (json.code !== 0 || !json.data) throw new Error(json.message || '二维码轮询失败');
      const result = { ok: true, code: json.data.code, message: json.data.message || '' };
      if (json.data.code === 0) {
        biliCookieMapCache = null;
        authSession.reset();
        result.auth = await getAuthStatus();
      }
      return result;
    } catch (e) {
      return { ok: false, message: String(e.message || e) };
    }
  });
  ipcMain.on('auth:open-login', () => openOfficialLogin());

  /* ---- 短信验证码登录（参考 wood3n/biu，全流程内置，不跳外部页面）----
     流程：captcha 取极验参数 → 渲染层加载 gt.js 完成滑块 → sms/send 发短信 → login/sms 登录。
     全程走 biliFetch（credentials: include），Set-Cookie 直接落 Electron session。 */
  const passportPost = async (url, params) => {
    const res = await biliFetch(url, {
      method: 'POST',
      noFallback: true,
      referer: 'https://passport.bilibili.com/login',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
    });
    return JSON.parse(await res.text());
  };
  // 取极验验证码参数（gt/challenge/token）
  ipcMain.handle('auth:sms-captcha', async () => {
    try {
      const res = await biliFetch('https://passport.bilibili.com/x/passport-login/captcha?source=main_web',
        { referer: 'https://passport.bilibili.com/login' });
      const json = JSON.parse(await res.text());
      if (json.code !== 0 || !json.data || !json.data.geetest) throw new Error(json.message || '获取验证参数失败');
      return { ok: true, token: json.data.token, gt: json.data.geetest.gt, challenge: json.data.geetest.challenge };
    } catch (e) { return { ok: false, message: String(e.message || e) }; }
  });
  // 极验通过后发送短信验证码
  ipcMain.handle('auth:sms-send', async (_e, p) => {
    try {
      const json = await passportPost('https://passport.bilibili.com/x/passport-login/web/sms/send', {
        cid: p.cid || 86, tel: p.tel, source: 'main_web',
        token: p.token, challenge: p.challenge, validate: p.validate, seccode: p.seccode,
      });
      return { ok: json.code === 0, message: json.message || '', captchaKey: json.data && json.data.captcha_key };
    } catch (e) { return { ok: false, message: String(e.message || e) }; }
  });
  // 提交短信验证码完成登录
  ipcMain.handle('auth:sms-login', async (_e, p) => {
    try {
      const json = await passportPost('https://passport.bilibili.com/x/passport-login/web/login/sms', {
        cid: p.cid || 86, tel: p.tel, code: p.code, source: 'main_web',
        captcha_key: p.captchaKey, keep: true,
      });
      if (json.code !== 0) return { ok: false, message: json.message || '登录失败' };
      authSession.reset();
      const auth = await getAuthStatus();
      return { ok: true, auth };
    } catch (e) { return { ok: false, message: String(e.message || e) }; }
  });
  ipcMain.handle('auth:logout', async () => {
    const authNames = new Set(['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid']);
    const cookies = await session.defaultSession.cookies.get({ domain: 'bilibili.com' });
    await Promise.all(cookies.filter((cookie) => authNames.has(cookie.name)).map((cookie) =>
      session.defaultSession.cookies.remove('https://' + cookie.domain.replace(/^\./, '') + cookie.path, cookie.name)
    ));
    biliCookieMapCache = null;
    const auth = { isLogin: false };
    authSession.reset(auth);
    return auth;
  });

  // 图片转 dataURL：渲染层 canvas 取色用，避免跨域污染（带 32 项 LRU 缓存）
  const imageCache = new Map();
  ipcMain.handle('bili:image', async (_e, url) => {
    let controller = null, timer = null;
    try {
      const parsed = parseHttpsUrl(url);
      const cached = imageCache.get(parsed.href);
      if (cached) {
        imageCache.delete(parsed.href);
        imageCache.set(parsed.href, cached);
        return cached;
      }
      controller = new AbortController();
      timer = setTimeout(() => controller.abort(), 10000);
      const res = await fetchWithFallback(parsed.href, {
        headers: { 'User-Agent': UA, Referer: REFERER },
        credentials: 'omit',
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const cl = Number(res.headers.get('content-length') || 0);
      if (cl > 10 * 1024 * 1024) { try { res.body?.cancel?.().catch?.(() => {}); } catch {} return null; }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > 10 * 1024 * 1024) return null;
      const mime = (res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
      const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
      imageCache.set(parsed.href, dataUrl);
      if (imageCache.size > 32) imageCache.delete(imageCache.keys().next().value);
      return dataUrl;
    } catch (e) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  });

  const sharePngBuffer = (dataUrl) => {
    if (typeof dataUrl !== 'string' || !/^data:image\/png;base64,/.test(dataUrl) || dataUrl.length > 20_000_000) {
      throw new Error('分享卡片数据无效');
    }
    const buf = Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64');
    const image = nativeImage.createFromBuffer(buf);
    if (image.isEmpty()) throw new Error('分享卡片生成失败');
    return { buf, image };
  };
  ipcMain.handle('share-card:copy', (_event, dataUrl) => {
    clipboard.writeImage(sharePngBuffer(dataUrl).image);
    return { ok: true };
  });
  ipcMain.handle('share-link:copy', (_event, value) => {
    const link = String(value || '');
    if (!/^https:\/\/www\.bilibili\.com\/video\/[A-Za-z0-9]+/.test(link)) throw new Error('分享链接无效');
    clipboard.writeText(link);
    return { ok: true };
  });
  ipcMain.handle('share-card:save', async (_event, { dataUrl, filename }) => {
    const { buf } = sharePngBuffer(dataUrl);
    const parent = mainWin && !mainWin.isDestroyed() ? mainWin : undefined;
    const result = await dialog.showSaveDialog(parent, {
      defaultPath: String(filename || 'Biu-Player-分享卡片.png').replace(/[\\/:*?"<>|]/g, '-'),
      filters: [{ name: 'PNG 图片', extensions: ['png'] }],
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };
    await fs.promises.writeFile(result.filePath, buf);
    return { ok: true, path: result.filePath };
  });

  ipcMain.handle('download:start', async (_e, { url, audioUrl, filename }) => {
    try {
      for (const addr of audioUrl ? [url, audioUrl] : [url]) {
        const parsed = parseHttpsUrl(addr);
        if (!DOWNLOAD_HOST.test(parsed.hostname)) throw new Error('无效的视频地址');
      }
      const safeName = String(filename || 'biu-download.mp4').replace(/[\\/:*?"<>|]/g, '-');
      const parent = mainWin && !mainWin.isDestroyed() ? mainWin : undefined;
      const { canceled, filePath } = await dialog.showSaveDialog(parent, { defaultPath: safeName });
      if (canceled || !filePath) return { ok: false, canceled: true };
      const runtime = app.isPackaged ? path.join(process.resourcesPath, 'cloud-video/runtime') : path.join(__dirname, 'dist/cloud-runtime');
      return await saveVideo({ url, audioUrl, filePath, fetch: (...args) => net.fetch(...args),
        headers: { 'User-Agent': UA, Referer: REFERER },
        ffmpeg: path.join(runtime, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'),
        onProgress: progress => { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('download:progress', progress); },
      });
    } catch (error) {
      return { ok: false, message: String(error.message || error) };
    }
  });

  // ---------- 桌面歌词悬浮窗 ----------
  let lastLyricPayload = null;
  ipcMain.on('lyric:toggle', (_e, on) => {
    if (on && (!lyricWin || lyricWin.isDestroyed())) {
      const win = new BrowserWindow({
        width: 880, height: 112,
        frame: false, transparent: true, hasShadow: false,
        alwaysOnTop: true, skipTaskbar: true, resizable: true,
        minimizable: false, maximizable: false, fullscreenable: false,
        webPreferences: { preload: path.join(__dirname, 'lyric-preload.js') },
      });
      lyricWin = win;
      win.setAlwaysOnTop(true, 'screen-saver');
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      win.webContents.on('did-finish-load', () => {
        if (lastLyricPayload && lyricWin === win && !win.isDestroyed()) {
          win.webContents.send('lyric:line', lastLyricPayload);
        }
      });
      win.loadFile(path.join(__dirname, 'lyric.html'));
      win.on('closed', () => {
        if (lyricWin === win) lyricWin = null;
        if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('lyric:closed');
      });
    } else if (!on && lyricWin) {
      const win = lyricWin;
      lyricWin = null;
      if (!win.isDestroyed()) win.close();
    }
  });
  // 主窗 → 歌词窗：同步当前歌词行
  ipcMain.on('lyric:line', (_e, payload) => {
    if (payload && !payload.tick) lastLyricPayload = payload;
    else if (payload && lastLyricPayload) lastLyricPayload = { ...lastLyricPayload, time: payload.time, playing: payload.playing };
    if (lyricWin && !lyricWin.isDestroyed() && !lyricWin.webContents.isLoading()) {
      lyricWin.webContents.send('lyric:line', payload);
    }
  });

  createWindow();

  app.on('activate', () => {
    showMainWindow();
  });
});

app.on('window-all-closed', () => {
  if (lyricWin) { if (!lyricWin.isDestroyed?.()) lyricWin.close(); lyricWin = null; }
  if(!keepCloudRunning)app.quit();
});
