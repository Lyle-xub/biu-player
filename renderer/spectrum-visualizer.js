/* The spectrum remains 112 independently smoothed bars, painted into one small
 * surface rather than promoting 112 DOM nodes to compositor layers. */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BiuSpectrum = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  function create(canvas, { bars = 112 } = {}) {
    const host = canvas.ownerDocument?.defaultView || root;
    const context = canvas.getContext('2d');
    const sprite = canvas.ownerDocument.createElement('canvas');
    const ink = sprite.getContext('2d');
    let width = 0, height = 0, ratio = 0, gap = 0, barWidth = 0, levels, signals, stopped = false;

    function paint() {
      if (!context || !ink || !width || !height || !levels || stopped) return;
      context.clearRect(0, 0, width, height);
      const stride = barWidth + gap;
      for (let i = 0; i < bars; i++) {
        // Match the DOM renderer's scaleY(.xxx) and opacity(.xx), including its
        // scaled vertical corner radius and full-height gradient texture.
        const rawLevel = levels[i] || 0;
        const scale = Math.round((rawLevel > .018 ? rawLevel : .018) * 1000) / 1000;
        const sig = signals?.[i] || 0;
        const alpha = .34 + (sig < 1 ? sig : 1) * .66;
        context.globalAlpha = Math.round(alpha * 100) / 100;
        const h = height * scale;
        context.drawImage(sprite, i * stride, height - h, barWidth, h);
      }
      context.globalAlpha = 1;
    }

    function resize() {
      if (stopped || !context || !ink) return;
      const box = canvas.parentElement;
      if (!box) return;
      const nextWidth = box.clientWidth, nextHeight = box.clientHeight;
      const nextRatio = Number(host.devicePixelRatio) || 1;
      const nextGap = Number.parseFloat(host.getComputedStyle(box).columnGap) || 0;
      if (nextWidth === width && nextHeight === height && nextRatio === ratio && nextGap === gap) return;
      width = nextWidth; height = nextHeight; ratio = nextRatio; gap = nextGap;
      if (!width || !height) return;
      barWidth = Math.max(1, (width - gap * (bars - 1)) / bars);
      canvas.width = Math.max(1, Math.round(width * ratio));
      canvas.height = Math.max(1, Math.round(height * ratio));
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      sprite.width = Math.max(1, Math.ceil(barWidth * ratio));
      sprite.height = canvas.height;
      // Make sprite bounds exactly match CSS pixel bounds before scaling it
      // down, so fractional flex widths keep the original transparent edge.
      ink.setTransform(sprite.width / barWidth, 0, 0, sprite.height / height, 0, 0);
      const radius = Math.min(2, barWidth / 2, height / 2);
      ink.beginPath();
      ink.moveTo(0, height); ink.lineTo(0, radius);
      ink.quadraticCurveTo(0, 0, radius, 0);
      ink.lineTo(barWidth - radius, 0); ink.quadraticCurveTo(barWidth, 0, barWidth, radius);
      ink.lineTo(barWidth, height); ink.closePath();
      const gradient = ink.createLinearGradient(0, height, 0, 0);
      gradient.addColorStop(0, 'rgba(255,255,255,.92)');
      gradient.addColorStop(.58, 'rgba(255,255,255,.36)');
      gradient.addColorStop(1, 'rgba(255,255,255,0)');
      ink.fillStyle = gradient; ink.fill();
      paint();
    }
    const observer = host.ResizeObserver ? new host.ResizeObserver(resize) : null;
    observer?.observe(canvas);
    host.addEventListener?.('resize', resize, { passive: true });
    resize();
    return {
      draw(nextLevels, nextSignals) {
        levels = nextLevels; signals = nextSignals;
        // No geometry/computed-style reads on steady playback frames.
        if (!width || !height || (Number(host.devicePixelRatio) || 1) !== ratio) { resize(); return; }
        paint();
      },
      destroy() {
        stopped = true; observer?.disconnect();
        host.removeEventListener?.('resize', resize);
      },
    };
  }
  return { create };
});
