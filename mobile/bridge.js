/* Biu Player · 移动版桥接层
 * 在浏览器里实现桌面版 preload.js 暴露的 window.bili 接口，
 * 全部能力经同源 HTTP 落到 mobile/server.js（Cookie/WBI/风控都在服务端处理）。
 * 桌面专属能力（窗口控制、桌面歌词）降级为 no-op。
 */
(function () {
  'use strict';
  const authListeners = new Set();
  let lastAuth = '';
  const publishAuth = (value) => {
    if (value && typeof value.isLogin === 'boolean') {
      const serialized = JSON.stringify(value);
      if (serialized !== lastAuth) {
        lastAuth = serialized;
        for (const listener of authListeners) { try { listener(value); } catch {} }
      }
    }
    return value;
  };
  const json = (r) => r.json().then(value => { if (value?.auth) publishAuth(value.auth); return value; });
  const postJson = (url, payload, extra) => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    ...(extra || {}),
  }).then(json);
  const storeQueues = new Map();
  const enqueueStoreSet = (key, val) => {
    const prev = storeQueues.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(() => postJson('/store/set', { key, val }).catch(() => {}));
    storeQueues.set(key, next);
    next.finally(() => { if (storeQueues.get(key) === next) storeQueues.delete(key); });
  };

  window.bili = {
    /* ---- B 站接口 ---- */
    get: (url, opts) => postJson('/api/req', { method: 'get', url, opts }).catch((e) => ({ status: -1, body: String(e) })),
    post: (url, body) => postJson('/api/req', { method: 'post', url, body }).catch((e) => ({ status: -1, body: String(e) })),
    // 封面 → dataURL（api.image 的约定；失败返回 null）
    image: async (url) => {
      try {
        const r = await fetch('/api/image?url=' + encodeURIComponent(url));
        if (!r.ok) return null;
        const s = await r.text();
        return s || null;
      } catch (e) { return null; }
    },
    shareLinkCopy: async (value) => {
      const link = String(value || '');
      if (!/^https:\/\/www\.bilibili\.com\/video\/[A-Za-z0-9]+/.test(link)) throw new Error('分享链接无效');
      await navigator.clipboard.writeText(link);
      return { ok: true };
    },
    shareCardCopy: async (dataUrl) => {
      const blob = await (await fetch(dataUrl)).blob();
      await navigator.clipboard.write([new ClipboardItem({ [blob.type || 'image/png']: blob })]);
      return { ok: true };
    },
    shareCardSave: async ({ dataUrl, filename }) => {
      const a = document.createElement('a');
      a.href = dataUrl;
      a.download = String(filename || 'Biu-Player-分享卡片.png').replace(/[\\/:*?"<>|]/g, '-');
      document.body.appendChild(a);
      a.click();
      a.remove();
      return { ok: true };
    },
    // api.js 的媒体地址包装钩子：移动版走同源 /media 代理
    mediaProxy: (u) => '/media?url=' + encodeURIComponent(u),

    /* ---- 本地数据仓 ---- */
    storeGet: (key) => fetch('/store/get?key=' + encodeURIComponent(key)).then(json).catch(() => null),
    storeSet: (key, val) => { enqueueStoreSet(key, val); },
    playbackSave: (snap) => {
      const body = JSON.stringify({ key: 'biu-playback-session', val: snap });
      try {
        if (navigator.sendBeacon && navigator.sendBeacon('/store/set', new Blob([body], { type: 'application/json' }))) return true;
      } catch {}
      fetch('/store/set', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
      return true;
    },

    /* ---- 扫码登录 ---- */
    authStatus: (options) => fetch('/auth/status?force=' + (options?.force === false ? '0' : '1')).then(json).then(publishAuth),
    authQrStart: () => fetch('/auth/qr-start').then(json),
    authQrPoll: (key) => fetch('/auth/qr-poll?key=' + encodeURIComponent(key)).then(json),
    authLogout: () => fetch('/auth/logout', { method: 'POST' }).then(json).then(publishAuth),
    // 短信验证码登录（与桌面端同一流程）
    authSmsCaptcha: () => fetch('/auth/sms-captcha').then(json),
    authSmsSend: (payload) => postJson('/auth/sms-send', payload),
    authSmsLogin: (payload) => postJson('/auth/sms-login', payload),
    // 桌面版会开官方登录窗；移动版开新标签页（扫码登录是主路径）
    authOpenLogin: () => window.open('https://passport.bilibili.com/login', '_blank'),
    onAuthChanged: (listener) => { authListeners.add(listener); return () => authListeners.delete(listener); },

    /* ---- MixSplitR 识曲：PCM（Float32 ArrayBuffer）原样上传 ---- */
    ncmRecognize: async ({ pcm, from, len }) => {
      try {
        const r = await fetch(`/api/ncm-recognize?from=${encodeURIComponent(from)}&len=${encodeURIComponent(len)}`, { method: 'POST', body: pcm });
        if (!r.ok) return null;
        return await r.json();
      } catch (e) { return null; }
    },
    shazamRecognize: async ({ pcm }) => {
      try {
        const r = await fetch('/api/shazam-recognize', { method: 'POST', body: pcm });
        if (!r.ok) return null;
        return await r.json();
      } catch (e) { return null; }
    },

    /* ---- 下载：走 /media 代理 + Content-Disposition，交给浏览器下载 ---- */
    downloadStart: async ({ url, audioUrl, filename }) => {
      try {
        const name = filename || 'biu-download.mp4';
        const a = document.createElement('a');
        if (audioUrl) {
          const response = await fetch('/api/download', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url, audioUrl, filename: name }) });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) return { ok: false, message: result.message || '视频合并失败' };
          a.href = '/api/download?ticket=' + encodeURIComponent(result.ticket);
        } else a.href = '/media?url=' + encodeURIComponent(url) + '&dl=' + encodeURIComponent(name);
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        return { ok: true, started: true };
      } catch (error) {
        return { ok: false, message: String(error?.message || error || '下载失败') };
      }
    },
    onDownloadProgress: () => () => {},

    /* ---- 桌面专属：窗口控制 / 桌面歌词，全部 no-op ---- */
    winMin: () => {},
    winMax: () => {},
    winClose: () => window.close(),
    lyricLine: () => {},
    lyricToggle: () => {},
    onLyricClosed: () => () => {},
  };
})();
