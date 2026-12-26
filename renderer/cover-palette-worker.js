// Only the small image supplied by the existing image bridge is processed.
// The worker has no access to playback, the account, or the document.
self.onmessage = async ({ data }) => {
  let bitmap;
  try {
    if (typeof data !== 'string' || !data.startsWith('data:image/')) throw new Error('Invalid thumbnail');
    const blob = await (await fetch(data)).blob();
    bitmap = await createImageBitmap(blob, { resizeWidth: 24, resizeHeight: 24, resizeQuality: 'low' });
    const canvas = new OffscreenCanvas(24, 24);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(bitmap, 0, 0, 24, 24);
    const pixels = context.getImageData(0, 0, 24, 24).data;
    self.postMessage(pixels, [pixels.buffer]);
  } catch {
    // Older browsers and some image formats need the image element fallback.
    self.postMessage(null);
  } finally { bitmap?.close(); }
};
