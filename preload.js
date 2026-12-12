/* Biu Player · preload：向渲染层暴露受控桥 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bili', {
  // GET 请求 B 站接口：返回 { status, body }，body 为文本
  get: (url, opts) => ipcRenderer.invoke('bili:get', url, opts),
  // POST 请求 B 站接口：form 编码对象，主进程自动补 csrf
  post: (url, body) => ipcRenderer.invoke('bili:post', url, body),
  // 图片 → dataURL（封面取色用）
  image: (url) => ipcRenderer.invoke('bili:image', url),
  shareCardCopy: (dataUrl) => ipcRenderer.invoke('share-card:copy', dataUrl),
  shareCardSave: (payload) => ipcRenderer.invoke('share-card:save', payload),
  shareLinkCopy: (value) => ipcRenderer.invoke('share-link:copy', value),
  // Shazam 识曲：{ pcm: ArrayBuffer(Float32 mono @16000Hz) } → { title, artist, album, year, genre, pic } | null
  shazamRecognize: (payload) => ipcRenderer.invoke('shazam:recognize', payload),
  // 网易云识曲：{ pcm: ArrayBuffer(Float32 mono @48000Hz), from, len } → 匹配数组
  ncmRecognize: (payload) => ipcRenderer.invoke('ncm:recognize', payload),
  // 下载整文件视频：{ url, filename } → { ok, path? , canceled? , message? }；进度经 onDownloadProgress
  downloadStart: (payload) => ipcRenderer.invoke('download:start', payload),
  onDownloadProgress: (cb) => {
    const listener = (_event, p) => cb(p);
    ipcRenderer.on('download:progress', listener);
    return () => ipcRenderer.removeListener('download:progress', listener);
  },
  // B 站登录（Cookie 仅保存在 Electron session）
  authStatus: (options) => ipcRenderer.invoke('auth:status', options),
  authQrStart: () => ipcRenderer.invoke('auth:qr-start'),
  authQrPoll: (key) => ipcRenderer.invoke('auth:qr-poll', key),
  authOpenLogin: () => ipcRenderer.send('auth:open-login'),
  // 短信验证码登录（内置极验滑块）：取验证参数 / 发短信 / 提交验证码登录
  authSmsCaptcha: () => ipcRenderer.invoke('auth:sms-captcha'),
  authSmsSend: (payload) => ipcRenderer.invoke('auth:sms-send', payload),
  authSmsLogin: (payload) => ipcRenderer.invoke('auth:sms-login', payload),
  authLogout: () => ipcRenderer.invoke('auth:logout'),
  onAuthChanged: (cb) => {
    const listener = (_event, auth) => cb(auth);
    ipcRenderer.on('auth:changed', listener);
    return () => ipcRenderer.removeListener('auth:changed', listener);
  },
  // 本地数据仓（likes / 自建歌单 / 历史）：主进程 JSON 文件，带原子写入与 .bak
  storeGet: (key) => ipcRenderer.invoke('store:get', key),
  storeSet: (key, val) => ipcRenderer.send('store:set', key, val),
  updateStatus: () => ipcRenderer.invoke('app-update:status'),
  updateCheck: () => ipcRenderer.invoke('app-update:check'),
  updateDownload: () => ipcRenderer.invoke('app-update:download'),
  updateInstall: () => ipcRenderer.invoke('app-update:install'),
  updateConfigure: patch => ipcRenderer.invoke('app-update:configure', patch),
  updateActivity: delta => ipcRenderer.invoke('app-update:activity', delta),
  onUpdateStatus: cb => {
    const listener = (_event, status) => cb(status);
    ipcRenderer.on('app-update:status', listener);
    return () => ipcRenderer.removeListener('app-update:status', listener);
  },
  videoCloudStatus: () => ipcRenderer.invoke('video-cloud:status'),
  videoCloudPreview: () => ipcRenderer.invoke('video-cloud:preview'),
  videoCloudConfigure: (patch) => ipcRenderer.invoke('video-cloud:configure', patch),
  videoCloudRun: (readOnly = false) => ipcRenderer.invoke('video-cloud:run', readOnly),
  videoCloudExport: () => ipcRenderer.invoke('video-cloud:export'),
  videoCloudImport: () => ipcRenderer.invoke('video-cloud:import'),
  onVideoCloudStatus: (cb) => {
    const listener = (_e, status) => cb(status);
    ipcRenderer.on('video-cloud:status', listener);
    return () => ipcRenderer.removeListener('video-cloud:status', listener);
  },
  lanSyncConfigure: (scope, enabled) => ipcRenderer.invoke('lan-sync:configure', scope, enabled),
  lanSyncStatus: () => ipcRenderer.invoke('lan-sync:status'),
  lanSyncStop: () => ipcRenderer.invoke('lan-sync:stop'),
  onLanSyncStatus: (cb) => {
    const listener = (_e, status) => cb(status);
    ipcRenderer.on('lan-sync:status', listener);
    return () => ipcRenderer.removeListener('lan-sync:status', listener);
  },
  onLanSyncLibrary: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('lan-sync:library', listener);
    return () => ipcRenderer.removeListener('lan-sync:library', listener);
  },
  // 仅退出前使用同步确认，确保最后一个播放快照已落盘再销毁渲染进程。
  playbackSave: (snapshot) => ipcRenderer.sendSync('playback:save', snapshot),
  // 窗口控制
  winMin: () => ipcRenderer.send('win:min'),
  winMax: () => ipcRenderer.send('win:max'),
  winClose: () => ipcRenderer.send('win:close'),
  // 桌面歌词
  lyricToggle: (on) => ipcRenderer.send('lyric:toggle', on),
  lyricLine: (payload) => ipcRenderer.send('lyric:line', payload),
  onLyricClosed: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('lyric:closed', listener);
    return () => ipcRenderer.removeListener('lyric:closed', listener);
  },
});
