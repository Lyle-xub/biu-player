/* 页面过渡、可复用的背景纹理与封面淡入。 */
(function (root) {
  let active = null;
  // Keep non-interactive work away from the first paint, the slide, and
  // carousel gestures. A continuous gesture must not starve persistence.
  let busyUntil = 0, wake = null;
  const pending = [];
  function hold(ms) {
    busyUntil = Math.max(busyUntil, Date.now() + ms);
  }
  function schedule() {
    if (wake !== null || !pending.length) return;
    const now = Date.now();
    const wait = active ? pending[0].deadline - now : Math.max(16, busyUntil - now);
    wake = root.setTimeout(runNext, Math.max(0, Math.min(wait, pending[0].deadline - now)));
  }
  function runNext() {
    wake = null;
    if (!pending.length) return;
    const now = Date.now();
    if ((active || busyUntil > now) && now < pending[0].deadline) return schedule();
    const { callback } = pending.shift();
    try { callback(); } finally { schedule(); }
  }
  function afterMotion(callback) {
    if (!active && !pending.length && Date.now() >= busyUntil) return callback();
    pending.push({ callback, deadline: Date.now() + 2000 });
    schedule();
  }
  function settled() {
    if (wake !== null) root.clearTimeout(wake);
    wake = null;
    schedule();
  }

  function cancel() {
    active?.finish();
  }

  function start(from, to, update, complete = () => {}) {
    if (active?.from === to && active.to === from && active.reverse) {
      active.reverse(update, complete);
      return;
    }
    cancel();
    const entering = to === 'playing';
    const sheet = document.querySelector('.view-playing');
    const underlay = document.querySelector('.view-' + (entering ? from : to));
    if (!sheet || !underlay || !sheet.animate
        || root.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      update();
      complete();
      return;
    }

    const animations = [];
    const controls = Array.from(document.querySelectorAll('.mode-seg, .home-btn, .page-down'));
    const controlInert = controls.map(control => control.inert);
    function applyRoute(commit, enteringPlayer) {
      document.body.dataset.playerSheet = enteringPlayer ? 'enter' : 'exit';
      commit();
      controls.forEach((control, index) => {
        // A visible Back/Home button can reverse an entrance immediately.
        // Mode switches should wait until the video/lyric view is settled.
        control.inert = controlInert[index] || !enteringPlayer || control.matches('.mode-seg');
      });
    }
    let generation = 0;
    function onEnd() {
      const current = ++generation;
      const done = () => {
        if (active === transition && current === generation) transition.finish();
      };
      animations[0].finished.then(done, done);
    }
    const transition = {
      from, to,
      reverse(commit, onComplete) {
        [this.from, this.to] = [this.to, this.from];
        complete = onComplete;
        applyRoute(commit, this.to === 'playing');
        for (const animation of animations) animation.reverse();
        onEnd();
      },
      finish() {
        if (active !== transition) return;
        active = null;
        underlay.classList.remove('player-sheet-underlay');
        delete document.body.dataset.playerSheet;
        controls.forEach((control, index) => { control.inert = controlInert[index]; });
        animations.forEach(animation => animation.cancel());
        complete();
        settled();
      },
    };
    applyRoute(update, entering);
    underlay.classList.add('player-sheet-underlay');
    active = transition;
    const options = { duration: 380, easing: 'cubic-bezier(.22,.8,.24,1)', fill: 'both' };
    const positions = entering ? ['0 100%', '0 0'] : ['0 0', '0 100%'];
    animations.push(sheet.animate(positions.map(translate => ({ translate })), options));
    // The controls live outside the sheet. CSS selects which are displayed;
    // querying their geometry here used to force layout in the navigation click.
    const controlPositions = entering ? ['0 100vh', '0 0'] : ['0 0', '0 100vh'];
    for (const control of controls) {
      animations.push(control.animate(controlPositions.map(translate => ({ translate })), options));
    }
    // Fade the browsing page cleanly on the GPU compositor instead of animating
    // clip-path across 20+ backdrop-filter cards (which stalls main/GPU per frame).
    const opacities = entering ? [1, 0] : [0, 1];
    animations.push(underlay.animate(opacities.map(opacity => ({ opacity })), options));
    onEnd();
  }

  function enterPage(from, to, update, complete = () => {}) {
    cancel();
    const view = document.querySelector('.view-' + to);
    update();
    if (!view?.animate || root.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      complete();
      return;
    }
    const distance = document.body.dataset.navDir === 'back' ? -16 : 16;
    view.classList.add('view-transitioning');
    // 不让整页从透明开始，也不在首帧暂停，防止先露出背景再闪出内容。
    const animation = view.animate([
      { transform: `translate3d(${distance}px, 0, 0)` }, { transform: 'translate3d(0, 0, 0)' },
    ], { duration: 230, easing: 'cubic-bezier(.22,.72,.25,1)', fill: 'both' });
    const transition = { finish() {
      view.classList.remove('view-transitioning');
      animation.cancel();
      if (active === transition) {
        active = null;
        complete();
        settled();
      }
    } };
    active = transition;
    animation.finished.then(() => transition.finish()).catch(() => {});
  }

  // The four theme gradients are blurred by 110 CSS pixels. Keep their soft
  // color field in one small bitmap instead of four viewport-sized filters.
  let palette = null;
  let backdropLayer = null;
  function paintPalette() {
    const host = document.querySelector('.backdrop');
    if (!host) return;
    if (!palette) {
      const style = root.getComputedStyle(document.documentElement);
      palette = [style.getPropertyValue('--art-1').trim(), style.getPropertyValue('--art-2').trim()];
    }
    const width = root.innerWidth, height = root.innerHeight;
    if (!width || !height) return;
    const scale = Math.min(1, 384 / Math.max(width, height));
    const canvas = backdropLayer || document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx || !('filter' in ctx)) return;
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const w = canvas.width, h = canvas.height;
    const blob = (x, y, size, cx, cy, stop, color, opacity) => {
      const radius = Math.hypot(Math.max(cx, 1-cx), Math.max(cy, 1-cy)) * size * stop;
      const gradient = ctx.createRadialGradient(x+cx*size, y+cy*size, 0, x+cx*size, y+cy*size, radius);
      gradient.addColorStop(0, color);
      ctx.fillStyle = color;
      const normalized = ctx.fillStyle;
      // Canvas otherwise interpolates toward transparent black and darkens
      // the color field; CSS's transparent radial stop retains the source hue.
      const transparent = normalized[0] === '#' ? normalized.slice(0, 7) + '00'
        : normalized.replace(/^rgba?\(([^)]+)\)$/, (_, channels) => `rgba(${channels.split(',').slice(0, 3).join(',')},0)`);
      gradient.addColorStop(1, transparent);
      ctx.fillStyle = gradient;
      ctx.globalAlpha = opacity;
      ctx.beginPath();
      ctx.arc(x+size/2, y+size/2, size/2, 0, Math.PI*2);
      ctx.fill();
    };
    ctx.filter = `blur(${110 * scale}px)`;
    blob(-.20*w, -.26*w, .78*w, .35, .35, .65, palette[0], .95);
    blob(.52*w, h-.42*w, .64*w, .60, .55, .62, palette[1], 1);
    blob(.40*w, .24*h, .40*w, .50, .50, .60, 'rgba(255,214,140,.38)', 1);
    blob(.08*w, 1.08*h-.30*w, .30*w, .50, .50, .62, 'rgba(210,190,120,.30)', 1);
    if (!backdropLayer) {
      backdropLayer = canvas;
      canvas.className = 'backdrop-texture';
      canvas.setAttribute('aria-hidden', 'true');
      host.prepend(canvas);
      host.classList.add('rasterized');
    }
  }

  function setPalette(first, second) {
    if (first && second) {
      if (palette?.[0] === first && palette[1] === second) return;
      palette = [first, second];
    }
    paintPalette();
  }

  // Only these surfaces consume the artwork theme. Changing inherited
  // properties on :root also dirties every offscreen playlist and feed card.
  const colors = new Map();
  let colorRequest = 0;
  let cancelSample;
  function sampleCover(data) {
    if (!root.Worker || !root.OffscreenCanvas) return null;
    return new Promise(resolve => {
      let worker, timer;
      const finish = pixels => {
        root.clearTimeout(timer);
        worker?.terminate();
        cancelSample = null;
        resolve(pixels);
      };
      try {
        worker = root.BiuPlayerSheetMotion.createPaletteWorker();
        cancelSample = () => finish(null);
        timer = root.setTimeout(cancelSample, 4000);
        worker.onmessage = event => finish(event.data);
        worker.onerror = event => { event.preventDefault(); finish(null); };
        worker.postMessage(data);
      } catch { finish(null); }
    });
  }

  async function colorize(url, readImage, changed) {
    const request = ++colorRequest;
    cancelSample?.();
    if (!url) return;
    const apply = ([light, middle, dark]) => {
      if (request !== colorRequest) return;
      document.body.style.backgroundColor = dark;
      for (const element of document.querySelectorAll('.backdrop, .view-playing, .progress-pill')) {
        element.style.setProperty('--art-1', light);
        element.style.setProperty('--art-2', middle);
        element.style.setProperty('--art-3', dark);
      }
      setPalette(light, middle);
      changed();
    };
    const cached = colors.get(url);
    if (cached) {
      afterMotion(() => apply(cached));
      return;
    }
    try {
      const data = await readImage(url);
      if (!data || request !== colorRequest) return;
      // The first software draw can itself be costly even with a tiny canvas.
      // Decode, resize and sample off-thread, then transfer just 2,304 bytes.
      let pixels = await sampleCover(data);
      if (request !== colorRequest) return;
      if (!pixels) {
        const image = new Image();
        image.decoding = 'async';
        image.src = data;
        await image.decode();
        await new Promise(resolve => afterMotion(resolve));
        if (request !== colorRequest) return;
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 24;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return;
        ctx.drawImage(image, 0, 0, 24, 24);
        pixels = ctx.getImageData(0, 0, 24, 24).data;
      }
      afterMotion(() => {
        if (request !== colorRequest) return;
        let r = 0, g = 0, b = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          r += pixels[i]; g += pixels[i + 1]; b += pixels[i + 2];
        }
        const shade = factor => 'rgb(' + [r, g, b].map(sum =>
          Math.min(255, sum * factor / (pixels.length / 4)) | 0).join(',') + ')';
        const result = [shade(1.35), shade(.7), shade(.18)];
        if (colors.size >= 48) colors.delete(colors.keys().next().value);
        colors.set(url, result);
        apply(result);
      });
    } catch { /* An unavailable cover keeps the previous palette. */ }
  }

  let artworkUrl;
  let artworkRequest = 0;
  let artworkImage = null;
  let currentLayer = null;
  let fade = null;
  let resizeTimer;

  function paintArtwork(layer, image) {
    // Match the cover crop in the 126%-sized drift layer. A 32 CSS-pixel
    // Gaussian carries no fine detail; rasterize it once per image/resize.
    const width = Math.max(1, root.innerWidth * 1.26);
    const height = Math.max(1, root.innerHeight * 1.26);
    const scale = Math.min(1, 512 / Math.max(width, height));
    layer.width = Math.max(1, Math.round(width * scale));
    layer.height = Math.max(1, Math.round(height * scale));
    const ctx = layer.getContext('2d');
    if (!ctx || !('filter' in ctx)) return false;
    const cover = Math.max(layer.width / image.naturalWidth, layer.height / image.naturalHeight);
    const w = image.naturalWidth * cover, h = image.naturalHeight * cover;
    ctx.filter = `blur(${32 * scale}px) saturate(1.08) brightness(.49)`;
    ctx.drawImage(image, (layer.width - w) / 2, (layer.height - h) / 2, w, h);
    return true;
  }

  function showArtwork(host, image) {
    if (fade) {
      // Let the visible blend finish when several covers decode in a burst.
      // Keep just the newest decoded request and at most two painted layers.
      fade.next = { image, request: artworkRequest };
      return;
    }
    const previous = currentLayer;
    let next = null;
    if (image) {
      next = document.createElement('canvas');
      if (!paintArtwork(next, image)) {
        next = document.createElement('div');
        next.style.backgroundImage = `url(${JSON.stringify(image.src)})`;
        next.classList.add('art-backdrop-fallback');
      }
      next.classList.add('art-backdrop-image');
      host.appendChild(next);
    }
    currentLayer = next;
    artworkImage = image;
    const animate = host.animate && document.body.dataset.view === 'playing'
      && !root.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!animate) { previous?.remove(); return; }
    const options = { duration: 600, easing: 'ease', fill: 'both' };
    const animations = [];
    if (next) animations.push(next.animate([{ opacity: 0 }, { opacity: 1 }], options));
    if (previous) animations.push(previous.animate([{ opacity: 1 }, { opacity: 0 }], options));
    if (!animations.length) return;
    const transition = { finish() {
      if (fade !== transition) return;
      fade = null;
      previous?.remove();
      for (const animation of animations) animation.cancel();
      if (transition.next?.request === artworkRequest) showArtwork(host, transition.next.image);
    } };
    fade = transition;
    animations[0].finished.then(transition.finish, transition.finish);
  }

  function setArtwork(url) {
    const host = document.getElementById('artBackdrop');
    if (!host || artworkUrl === (url || '')) return;
    artworkUrl = url || '';
    const request = ++artworkRequest;
    if (!url) { showArtwork(host, null); return; }
    const image = new Image();
    image.decoding = 'async';
    const show = () => afterMotion(() => {
      if (request === artworkRequest && image.naturalWidth && image.naturalHeight) showArtwork(host, image);
    });
    image.onload = () => image.decode ? image.decode().then(show, show) : show();
    image.onerror = () => {
      if (request === artworkRequest) { artworkUrl = undefined; showArtwork(host, null); }
    };
    image.src = url;
  }
  root.addEventListener?.('resize', () => {
    clearTimeout(resizeTimer);
    if (!artworkImage && !backdropLayer) return;
    resizeTimer = setTimeout(() => {
      if (backdropLayer) paintPalette();
      if (artworkImage && currentLayer?.getContext) paintArtwork(currentLayer, artworkImage);
    }, 140);
  });

  root.BiuPlayerSheetMotion = { start, cancel, enterPage, setArtwork, setPalette, colorize, hold, afterMotion,
    createPaletteWorker: () => new root.Worker('cover-palette-worker.js') };
})(window);
