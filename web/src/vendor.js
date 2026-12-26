import BiuSpectrum from '../../renderer/spectrum-visualizer.js';
window.BiuSpectrum = BiuSpectrum;
import BiuVideoDownload from '../../renderer/video-download.js';
window.BiuVideoDownload = BiuVideoDownload;
import BiuCoverEditor from '../../renderer/playlist-cover-editor.js';
window.BiuCoverEditor = BiuCoverEditor;
/* 共享模块装载：把旧版经典脚本挂到 window，供 ES 模块化的 controller 解析全局标识符。
 * - renderer/api.js：末尾已追加 window.api / window.coverSVG
 * - renderer/playback-session.js：UMD 在 Vite 下会走 CJS 分支（module.exports = factory()），
 *   故显式 import 工厂结果再挂 window
 * - renderer/split-decode.js：IIFE，自行挂 window.splitDecodeAacStream
 * - Hls：由 web/index.html 的 <script src="./vendor/hls.min.js"> 经典脚本提供
 */
import '../../renderer/api.js';
import '../../renderer/hot-comment-motion.js';
import '../../renderer/player-sheet-motion.js';
import CoverPaletteWorker from '../../renderer/cover-palette-worker.js?worker';
window.BiuPlayerSheetMotion.createPaletteWorker = () => new CoverPaletteWorker();
import BiuPlaybackSession from '../../renderer/playback-session.js';
import BiuPlaybackRecovery from '../../renderer/playback-recovery.js';
import BiuLibrarySync from '../../renderer/library-sync.js';
import BiuSubtitles from '../../renderer/subtitles.js';
import '../../renderer/split-decode.js';
import BiuDaily from '../../renderer/daily-recommendation.js';
import '../../renderer/daily-desktop.js';
import BiuRecommendation from '../../renderer/recommendation-profile.js';
import BiuProfilePresentation from '../../renderer/profile-presentation.js';
import '../../renderer/recommendation-editor.js';
import '../../renderer/recommendation-desktop.js';
import '../../renderer/recommendation-feed.js';
window.BiuDaily = BiuDaily;
window.BiuRecommendation = BiuRecommendation;
window.BiuProfilePresentation = BiuProfilePresentation;

window.BiuPlaybackSession = BiuPlaybackSession;
window.BiuPlaybackRecovery = BiuPlaybackRecovery;
window.BiuLibrarySync = BiuLibrarySync;
window.BiuSubtitles = BiuSubtitles;

export const api = window.api;
export const coverSVG = window.coverSVG;
