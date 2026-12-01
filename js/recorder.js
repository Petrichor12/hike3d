// Records the map as a video: every rendered map frame is copied into a 2D canvas, overlays (title, stats,
// elevation profile, hiker, photos, attribution) are drawn on top, and the canvas stream goes to MediaRecorder.

export const recordingSupported = () => typeof MediaRecorder !== 'undefined' && !!HTMLCanvasElement.prototype.captureStream;

function pickMime() {
  const candidates = ['video/mp4;codecs=avc1.640028', 'video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  return candidates.find((t) => MediaRecorder.isTypeSupported(t)) || '';
}

export class MapRecorder {
  /** drawOverlay(ctx, width, height, cssToPx) is called after each map frame is copied. */
  constructor(map, drawOverlay) {
    this.map = map;
    this.drawOverlay = drawOverlay;
    this.recording = false;
    this._onRender = () => this._frame();
  }

  start({ maxLongSide = 1920, fps = 30 } = {}) {
    const src = this.map.getCanvas();
    const scale = Math.min(1, maxLongSide / Math.max(src.width, src.height));
    const even = (v) => Math.max(2, 2 * Math.round(v / 2)); // H.264 needs even dimensions
    this.canvas = Object.assign(document.createElement('canvas'), { width: even(src.width * scale), height: even(src.height * scale) });
    this.ctx = this.canvas.getContext('2d');
    this.cssToPx = this.canvas.width / this.map.getContainer().clientWidth;
    this.mime = pickMime();
    const stream = this.canvas.captureStream(fps);
    const pixels = this.canvas.width * this.canvas.height;
    this.rec = new MediaRecorder(stream, { mimeType: this.mime || undefined, videoBitsPerSecond: pixels > 1.5e6 ? 12e6 : 6e6 });
    this.chunks = [];
    this.rec.ondataavailable = (e) => { if (e.data?.size) this.chunks.push(e.data); };
    this.rec.start(1000);
    this.recording = true;
    this.startedAt = performance.now();
    this.map.on('render', this._onRender);
    // Keep frames flowing even when the camera is still (e.g. a photo is showing), so overlays animate.
    const keepAlive = () => {
      if (!this.recording) return;
      this.map.triggerRepaint();
      this._raf = requestAnimationFrame(keepAlive);
    };
    this._raf = requestAnimationFrame(keepAlive);
    this._frame();
    return { width: this.canvas.width, height: this.canvas.height, mime: this.mime };
  }

  get elapsed() { return this.recording ? (performance.now() - this.startedAt) / 1000 : 0; }

  _frame() {
    if (!this.recording) return;
    const { ctx, canvas } = this;
    // Haze colour under the map: video has no transparency, and unloaded far terrain would otherwise be black.
    ctx.fillStyle = '#dfe7ec';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    // Inside the 'render' event the WebGL drawing buffer still holds this frame, so drawImage gets it.
    ctx.drawImage(this.map.getCanvas(), 0, 0, canvas.width, canvas.height);
    try {
      this.drawOverlay(ctx, canvas.width, canvas.height, this.cssToPx);
    } catch (e) {
      console.error('Overlay draw failed', e);
    }
  }

  _cleanup() {
    this.recording = false;
    cancelAnimationFrame(this._raf);
    this.map.off('render', this._onRender);
  }

  /** Finish and return the video as a Blob. */
  stop() {
    return new Promise((resolve, reject) => {
      if (!this.rec) return reject(new Error('not recording'));
      this._frame();
      this._cleanup();
      this.rec.onstop = () => resolve(new Blob(this.chunks, { type: (this.mime || 'video/webm').split(';')[0] }));
      this.rec.onerror = (e) => reject(e.error || e);
      this.rec.stop();
    });
  }

  cancel() {
    this._cleanup();
    if (this.rec && this.rec.state !== 'inactive') this.rec.stop();
    this.chunks = [];
  }
}
