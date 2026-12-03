// Smooth video: the flythrough is drawn one frame at a time and each frame is encoded with an exact timestamp
// (WebCodecs VideoEncoder → MP4 via mp4-muxer). Frames that take long to draw (map tiles still loading, a slow
// machine) don't make the video stutter; rendering just takes longer than the video lasts.
// Same interface as MapRecorder (start / stop / cancel / elapsed), plus frame() which the caller awaits per frame.

const MUXER_URL = 'https://cdn.jsdelivr.net/npm/mp4-muxer@5.1.3/+esm';

export const smoothRenderSupported = () => typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined';

// Tried in order: H.264 High / Main / Baseline (plays everywhere), then VP9.
const CODECS = [['avc1.640033', 'avc'], ['avc1.4d0033', 'avc'], ['avc1.42003e', 'avc'], ['vp09.00.41.08', 'vp9']];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class FrameRenderer {
  /** drawOverlay(ctx, width, height, cssToPx) is called after each map frame is copied. */
  constructor(map, drawOverlay, { fps = 30, maxLongSide = 1920, expectedSeconds = 120 } = {}) {
    this.map = map;
    this.drawOverlay = drawOverlay;
    this.fps = fps;
    this.maxLongSide = maxLongSide;
    this.expectedSeconds = expectedSeconds;
    this._tileWait = 3000; // ms a frame may wait for its map tiles
    this._slowFrames = 0;
    this.frames = 0;
    this.recording = false;
  }

  async start() {
    const src = this.map.getCanvas();
    const scale = Math.min(1, this.maxLongSide / Math.max(src.width, src.height));
    const even = (v) => Math.max(2, 2 * Math.round(v / 2)); // H.264 needs even dimensions
    this.canvas = Object.assign(document.createElement('canvas'), { width: even(src.width * scale), height: even(src.height * scale) });
    this.ctx = this.canvas.getContext('2d');
    this.cssToPx = this.canvas.width / this.map.getContainer().clientWidth;
    const { width, height } = this.canvas;

    // The whole video is held in memory until it is saved: keep it under ~600 MB by lowering the bitrate for
    // long renders (a 4-minute flythrough at quarter speed is 16 minutes of video).
    const budget = (600e6 * 8) / Math.max(30, this.expectedSeconds);
    const bitrate = Math.max(3e6, Math.min(width * height > 1.5e6 ? 14e6 : 8e6, budget));
    let config = null, muxCodec = null;
    for (const [codec, mux] of CODECS) {
      const c = { codec, width, height, bitrate, framerate: this.fps, latencyMode: 'quality' };
      try {
        if ((await VideoEncoder.isConfigSupported(c)).supported) { config = c; muxCodec = mux; break; }
      } catch { /* try the next one */ }
    }
    if (!config) throw new Error('this browser has no usable video encoder');

    const { Muxer, ArrayBufferTarget } = await import(MUXER_URL);
    this.muxer = new Muxer({ target: new ArrayBufferTarget(), video: { codec: muxCodec, width, height, frameRate: this.fps }, fastStart: 'in-memory' });
    this.encoder = new VideoEncoder({
      output: (chunk, meta) => this.muxer.addVideoChunk(chunk, meta),
      error: (e) => { this.error = e; },
    });
    this.encoder.configure(config);

    // Map tiles and labels fade in over real time, which would look uneven when frames take different times
    // to draw; switch the fades off while rendering.
    this._restore = [];
    const map = this.map;
    if ('_fadeDuration' in map) {
      const prev = map._fadeDuration;
      map._fadeDuration = 0;
      this._restore.push(() => { map._fadeDuration = prev; });
    }
    for (const layer of map.getStyle().layers) {
      if (layer.type !== 'raster') continue;
      const prev = map.getPaintProperty(layer.id, 'raster-fade-duration');
      map.setPaintProperty(layer.id, 'raster-fade-duration', 0);
      this._restore.push(() => map.setPaintProperty(layer.id, 'raster-fade-duration', prev));
    }

    this.recording = true;
    this.frames = 0;
    return { width, height, mime: 'video/mp4' };
  }

  /** Seconds of video rendered so far. */
  get elapsed() { return this.frames / this.fps; }

  /** Draw the map as it is now (waiting for its tiles, up to a few seconds) and add it as the next frame. */
  async frame() {
    if (this.error) throw this.error;
    const map = this.map;
    map.redraw();
    const t0 = performance.now();
    while (!map.areTilesLoaded() && performance.now() - t0 < this._tileWait) {
      await sleep(25);
      map.redraw();
    }
    // A tile server that isn't answering would make every frame wait the full time (hours for one video):
    // after a run of such frames, stop waiting long for it. Recovers as soon as tiles arrive in time again.
    if (performance.now() - t0 >= this._tileWait) { if (++this._slowFrames >= 5) this._tileWait = 250; } else { this._slowFrames = 0; this._tileWait = 3000; }
    // Copy straight after the synchronous redraw, while the WebGL buffer still holds this frame.
    const { ctx, canvas } = this;
    ctx.fillStyle = '#dfe7ec'; // haze colour: video has no transparency, and unloaded far terrain would be black
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(map.getCanvas(), 0, 0, canvas.width, canvas.height);
    try {
      this.drawOverlay(ctx, canvas.width, canvas.height, this.cssToPx);
    } catch (e) {
      console.error('Overlay draw failed', e);
    }
    const us = 1e6 / this.fps;
    const vf = new VideoFrame(canvas, { timestamp: Math.round(this.frames * us), duration: Math.round(us) });
    this.encoder.encode(vf, { keyFrame: this.frames % (this.fps * 2) === 0 });
    vf.close();
    this.frames++;
    while (this.encoder.encodeQueueSize > 6) await sleep(5); // don't let the encoder fall far behind
  }

  _cleanup() {
    this.recording = false;
    this._restore?.forEach((f) => { try { f(); } catch { /* layer gone */ } });
    this._restore = [];
  }

  /** Finish and return the video as a Blob. */
  async stop() {
    this._cleanup();
    if (this.error) throw this.error;
    await this.encoder.flush();
    this.encoder.close();
    this.muxer.finalize();
    return new Blob([this.muxer.target.buffer], { type: 'video/mp4' });
  }

  cancel() {
    this._cleanup();
    try { this.encoder?.close(); } catch { /* already closed */ }
  }
}
