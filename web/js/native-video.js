/** AVPlayer owns sound/time; the permanently muted video renders foreground/PiP frames. */
import { NativeAudio } from './native-audio.js';
import { extractMp4Audio } from './mp4-audio.js';
import { mediaReadFailed } from './media.js';
import { watchSessionLoss } from './native.js';

const SEEK_INTERVAL = 1500;
const SEEK_TIMEOUT = 2500;
const RESET_COOLDOWN = 10000;
const SOFT_DRIFT = 0.08;
const INLINE_DRIFT = 0.12; // Wall-clock seconds at the selected playback speed.
const HARD_DRIFT = 1;
const FRAME_TIMEOUT = 100;
function afterFrames(count, fn) {
  requestAnimationFrame(() => {
    if (count > 1) afterFrames(count - 1, fn);
    else fn();
  });
}

// WebKit can composite intermediate frames even when a paused element seeks.
// Take one bounded snapshot, never a second playback/render loop.
function snapshot(video) {
  if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, 1920 / Math.max(video.videoWidth, video.videoHeight));
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  canvas.className = 'video-seek-frame';
  canvas.setAttribute('aria-hidden', 'true');
  canvas.style.filter = video.style.filter;
  try {
    const context = canvas.getContext('2d');
    if (context) {
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      // drawImage can succeed without producing pixels. Check alpha only:
      // a fully black source frame is a valid picture.
      if (context.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data[3]) {
        video.after(canvas);
        video.parentElement?.classList.add('has-video-seek-frame');
        return canvas;
      }
    }
  } catch { /* Keep the parked video visible if capture or readback fails. */ }
  canvas.width = 0;
  return null;
}

export class NativeVideo extends NativeAudio {
  constructor(bridge, video, reloadSource, positionReady) {
    super(bridge, reloadSource, positionReady);
    this.video = video; this._url = ''; this._volume = 1; this._muted = false;
    this._visualPlaying = false; this._visualRequest = null; this._visualSeek = null;
    this._visualRate = 1; this._correction = 0; this._needsAlign = true; this._settleUntil = 0;
    this._refreshing = false; this._resumeEpoch = 0; this._coverOnAlign = false;
    this._activityPip = false; this._still = null; this._unconfirmedFrame = false;
    this._seekDeadline = null; this._lastDecoderReset = -Infinity;
    window.addEventListener('native-pip', ({ detail }) => {
      if (typeof detail.active === 'boolean') { this._activityPip = detail.active; this._syncVideo(); }
    });
    video.muted = true;
    for (const event of ['timeupdate', 'play', 'pause', 'seeking', 'seeked', 'ratechange', 'ended', 'waiting', 'playing']) {
      this.addEventListener(event, () => {
        // One native snapshot can emit waiting/playing before seeked. For
        // inline iOS, mark alignment only on entry so it is consumed once.
        if (event === 'seeking') {
          this._needsAlign = true;
          if (this._inlineIOS()) { this._coverOnAlign = true; this._holdFrame(); }
        } else if (event === 'waiting' && this._inlineIOS()) {
          // Do not start the silent decoder against the requested target while
          // AVPlayer is still buffering. Align to the current native position
          // when output becomes playable instead.
          this._needsAlign = true;
          this._coverOnAlign = true;
        } else if (event === 'play' && this._inlineIOS() && this.video.paused && !this.video.seeking) {
          // A resume can move the native clock before WebKit is allowed to
          // start. The first visual frame must use that fresh position.
          this._needsAlign = true;
          this._coverOnAlign = true;
        } else if (event === 'seeked' && !this._inlineIOS()) {
          this._needsAlign = true;
        }
        this._syncVideo();
      });
    }
    const onError = () => { this._stopSeekWatch(); this._clearFrame(); };
    this.addEventListener('error', onError);
    video.addEventListener('error', onError);
    video.addEventListener('loadedmetadata', () => this._syncVideo());
    video.addEventListener('loadeddata', () => {
      this._stopFirstFrameWatch?.();
      // Muting alone leaves WebKit running a second audio clock. Its track
      // list can still be empty at loadedmetadata. AVPlayer owns all sound.
      const tracks = video.audioTracks;
      if (window.LinguaNative?.platform === 'ios' && tracks) {
        for (let i = 0; i < tracks.length; i++) tracks[i].enabled = false;
      }
      this._syncVideo();
    });
    video.addEventListener('canplay', () => this._syncVideo());
    for (const event of ['enterpictureinpicture', 'leavepictureinpicture', 'webkitpresentationmodechanged']) {
      video.addEventListener(event, () => this._syncVideo());
    }
    // Only explicit controls in a system video PiP may change native playback.
    // Inline WebKit pause events (e.g. background suspension) never stop audio.
    video.addEventListener('pause', () => {
      if (this._inVideoPip() && this._visualPlaying && !video.ended && !video.seeking && !this.paused) this.pause();
    });
    video.addEventListener('play', () => {
      this._unconfirmedFrame = false;
      if (this._inVideoPip() && !this._visualPlaying && this.paused) void this.play().catch((error) => this._fail(error));
    });
    video.addEventListener('seeking', () => {
      if (video.seeking && this._seekDeadline === null) this._watchSeek();
      const internal = this._visualSeek !== null && Math.abs(video.currentTime - this._visualSeek) < 0.2;
      if (this._inVideoPip() && !internal) this.currentTime = video.currentTime;
    });
    video.addEventListener('seeked', () => {
      if (video.seeking) return;
      this._stopSeekWatch();
      this._visualSeek = null;
      // Give the decoder time to render after a seek before judging clock drift.
      this._settleUntil = performance.now() + SEEK_INTERVAL;
      this._syncVideo();
    });
    video.addEventListener('ratechange', () => {
      if (this._inVideoPip() && video.playbackRate !== this._visualRate) this.playbackRate = video.playbackRate;
    });
    video.addEventListener('volumechange', () => { if (!video.muted) video.muted = true; });
  }
  get volume() { return this._volume; }
  set volume(value) {
    this._volume = Math.max(0, Math.min(1, Number(value) || 0)); this._setVolume();
  }
  get muted() { return this._muted; }
  set muted(value) { this._muted = !!value; this._setVolume(); }
  get disablePictureInPicture() { return this.video.disablePictureInPicture; }
  set disablePictureInPicture(value) { this.video.disablePictureInPicture = value; }
  _setVolume() {
    if (this.readyState) void this._command('volume', { volume: this._volume, muted: this._muted }).catch((error) => this._fail(error));
    this._emit('volumechange');
  }
  _inVideoPip() {
    return this._activityPip || document.pictureInPictureElement === this.video || this.video.webkitPresentationMode === 'picture-in-picture';
  }
  _inlineIOS() {
    return window.LinguaNative?.platform === 'ios' && !this._inVideoPip();
  }
  _clearFrame(keepSnapshot = false) {
    const still = this._still;
    if (!still) return;
    this._still = keepSnapshot ? { canvas: still.canvas } : null;
    clearTimeout(still.timeout);
    if (still.callback != null) this.video.cancelVideoFrameCallback?.(still.callback);
    if (!keepSnapshot && still.canvas) {
      still.canvas.remove();
      still.canvas.width = 0; // Release the backing store between gestures.
      this.video.parentElement?.classList.remove('has-video-seek-frame');
    }
  }
  _holdFrame() {
    const video = this.video;
    if (!this._url || !video.isConnected || document.hidden || !this._appActive || this._refreshing) return;
    if (this._still) {
      // A new seek supersedes both the old frame callback and a queued reveal.
      // Never take a new snapshot from the middle of a previous seek.
      if (!this._still.painting) this._clearFrame(true);
      return;
    }
    if (video.readyState < 2 || video.seeking) return;
    const still = this._still = { painting: true };
    // If a paused decoder never reported its last frame, drawImage can
    // return pixels from the previous position. Leave the parked video
    // visible in that case, still coalescing releases during these paints.
    const capture = !video.paused || !this._unconfirmedFrame;
    // Capture before changing currentTime. A synchronous cover gives WebKit a
    // real previous frame even when the decoder produces a black transition
    // surface for a long-keyframe seek.
    if (!video.paused) video.pause();
    if (capture) still.canvas = snapshot(video);
    // Let pause reach the compositor. AVPlayer can position in parallel.
    afterFrames(3, () => {
      if (this._still !== still) return;
      still.painting = false;
      this._syncVideo();
    });
  }
  _watchFrame(position) {
    const still = this._still, video = this.video;
    if (!still || !video.requestVideoFrameCallback) return;
    // Subscribe before writing currentTime: a paused seek may present its only
    // frame before the seeked event. Ignore callbacks from the old position.
    const presented = (_, { mediaTime }) => {
      if (this._still !== still) return;
      if (Math.abs(mediaTime - position) > 0.1) {
        still.callback = video.requestVideoFrameCallback(presented);
        return;
      }
      this._unconfirmedFrame = false;
      still.callback = null;
      this._revealFrame();
    };
    still.callback = video.requestVideoFrameCallback(presented);
  }
  _revealFrame() {
    const still = this._still;
    if (!still || still.painting || still.revealing || this.seeking || this._needsAlign
        || this._visualSeek !== null || this.video.seeking || this.video.readyState < 2) return;
    // A paused decoder need not deliver another callback. Fall back only
    // after both seeks have completed and WebKit has current frame data.
    const reveal = () => {
      if (this._still !== still) return;
      still.revealing = true;
      afterFrames(2, () => { if (this._still === still) this._clearFrame(); });
    };
    if (still.callback == null) { clearTimeout(still.timeout); reveal(); }
    else still.timeout ??= setTimeout(reveal, FRAME_TIMEOUT);
  }
  async _visibilityChanged() {
    const epoch = ++this._resumeEpoch;
    if (document.hidden || !this._appActive) {
      if (!this._inVideoPip()) { this._visualSeek = null; this._visualRequest = null; }
      this._refreshing = false; this._syncVideo(); return;
    }
    // performance.now() and the WebKit decoder may have stopped while AVPlayer
    // continued. Never seek to an extrapolated pre-background snapshot.
    this._refreshing = true; this._needsAlign = true;
    this._syncVideo();
    await this.refresh();
    if (epoch !== this._resumeEpoch) return;
    this._refreshing = false; this._syncVideo();
  }
  _playVideo() {
    if (!this.video.paused || this._visualRequest) return;
    // Also covers play() from a gesture and a seek started in this sync pass.
    if (this._inlineIOS() && (this.seeking || this._still?.painting || this._visualSeek !== null || this.video.seeking)) return;
    let pending;
    try { pending = this.video.play(); } catch { return; }
    this._visualRequest = pending;
    Promise.resolve(pending).catch(() => { /* Foreground/user activation may be needed for frames. */ })
      .finally(() => { if (this._visualRequest === pending) this._visualRequest = null; });
  }
  _watchSeek() {
    if (window.LinguaNative?.platform !== 'android') return;
    const now = performance.now();
    this._seekDeadline = Math.max(now + SEEK_TIMEOUT, this._lastDecoderReset + RESET_COOLDOWN);
    // A paused native clock has no more timeupdates to detect a stuck seek.
    clearTimeout(this._seekTimer);
    this._seekTimer = setTimeout(() => this._syncVideo(), Math.ceil(this._seekDeadline - now));
  }
  _stopSeekWatch() {
    clearTimeout(this._seekTimer);
    this._seekDeadline = null;
  }
  _syncVideo() {
    const showFrames = ((!document.hidden && this._appActive) || this._inVideoPip()) && !this._refreshing;
    const inline = this._inlineIOS();
    if (!showFrames || !inline) this._clearFrame();
    if (!this._url || !this.video.readyState) return;
    if (inline && showFrames && (this.seeking || this._still?.painting)) {
      this._visualPlaying = false;
      if (!this.video.paused) this.video.pause();
      return;
    }
    if (showFrames && this.video.seeking && this._seekDeadline !== null && performance.now() >= this._seekDeadline) {
      // Some Android decoders strand a seek across stop/resume at HAVE_METADATA.
      // Reload only the silent visual element; native sound/position are untouched.
      this._stopSeekWatch();
      this._lastDecoderReset = performance.now(); this._visualSeek = null;
      this._needsAlign = true; this._visualRequest = null;
      this.video.load(); this._playVideo(); return;
    }
    // Android needs playback to decode through metadata and HTML seeks.
    // Inline WebKit can seek while paused and must preserve the native intent.
    const prepareFrame = !inline && this.readyState > 0 && (this.video.readyState < 2 || this.video.seeking);
    this._visualPlaying = showFrames && !this.ended && !this._waiting && (prepareFrame || !this.paused);
    if (showFrames) {
      // A later confirmed target can supersede a slow WebKit seek. Waiting
      // for its obsolete seeked event can leave the old picture up for seconds.
      const replacing = inline && this._needsAlign && this._visualSeek !== null;
      const position = this.currentTime, now = performance.now();
      const drift = position - (replacing ? this._visualSeek : this.video.currentTime);
      const ready = this.video.readyState >= 2 && !this.video.seeking && this._visualSeek === null;
      // When AVPlayer reports waiting, its clock can still advance before the
      // first audible frame. Defer visual alignment until that wait is over so
      // WebKit seeks to the latest native position once, instead of starting
      // behind and relying on rate correction to catch up.
      const nativeCanAlign = !inline || this.paused || !this._waiting;
      let correction = 0;
      if (!this.seeking && nativeCanAlign && (ready || replacing)) {
        // Explicit seeks/resume align once. During playback, small discrepancies
        // are corrected by rate, not repeated currentTime writes every 100 ms.
        if (this._needsAlign || (Math.abs(drift) > HARD_DRIFT && now >= this._settleUntil)) {
          this._needsAlign = false;
          if (Math.abs(drift) > (inline ? 0.08 : 0.04)) {
            if (inline && this._coverOnAlign) this._holdFrame();
            this._coverOnAlign = false;
            this._visualSeek = position; this._settleUntil = now + SEEK_INTERVAL;
            this._unconfirmedFrame = inline && this.video.paused;
            this._watchFrame(position);
            // Chrome sets seeking synchronously but queues the seeking event.
            this._watchSeek();
            this.video.currentTime = position;
          }
        } else if (this._visualPlaying && now >= this._settleUntil) {
          // Early drift includes decoder startup and a native clock tick.
          // Changing rate then can stall WebKit longer than the offset.
          // Once stable, hold a single correction until the clocks meet.
          if (inline && drift * this._correction > 0) correction = this._correction;
          else if (Math.abs(drift) > (inline ? INLINE_DRIFT * this.playbackRate : SOFT_DRIFT)) {
            correction = Math.max(-0.05, Math.min(0.05, drift / (inline ? 4 * this.playbackRate : 10)));
          }
        }
      }
      this._correction = inline ? correction : 0;
      const rate = this.playbackRate * (1 + correction);
      this._visualRate = rate;
      // Resetting a drift correction at pause can flush WebKit's picture
      // back to an earlier frame. Apply the requested rate on resume.
      if (!inline || (this._visualPlaying && this._visualSeek === null && !this.video.seeking)) {
        if (this.video.playbackRate !== rate) this.video.playbackRate = rate;
      }
      if (this._still) this._revealFrame();
    } else if (!this._inVideoPip()) {
      this._needsAlign = true;
    }
    if (this._visualPlaying) this._playVideo();
    // Do not abort a pending decoder seek when an asynchronous native pause/
    // readiness update arrives. It must decode its target before being parked.
    else if (!this.video.paused && (!this.video.seeking || !showFrames)) this.video.pause();
  }
  async _playbackSource(blob, record, signal) {
    const original = await super._playbackSource(blob, record);
    if (!/^(mp4|m4v|mov)$/i.test(original.extension) && !/^video\/(mp4|quicktime)$/i.test(blob.type)) return original;
    try {
      // The muted picture keeps the original. Only the lossless audio track
      // needs to cross the bridge, even on shells without a shared file cache.
      const streaming = window.LinguaNative?.platform === 'android';
      const input = streaming || blob instanceof File ? blob : new File([blob], record.audio?.name || 'video.mp4', { type: blob.type });
      const { file, stream } = await extractMp4Audio(input, { signal, streaming });
      if (stream && stream.size < blob.size) return { ...stream, extension: 'm4a' };
      if (file && file.size < blob.size) return { blob: file, extension: 'm4a' };
    } catch (error) {
      if (signal.aborted || mediaReadFailed(error)
          || ['NotAllowedError', 'SecurityError', 'QuotaExceededError'].includes(error?.name)) throw error;
      // Fragmented MP4 / other codecs still use the original-file path.
    }
    return original;
  }
  get mediaUrl() { return this._url; }
  _setCachedVideo(path) {
    const url = path && window.LinguaNative?.convertFileSrc(path);
    if (!url) throw Error('无法获取本地视频地址，请重试');
    this._loadVideo(url);
    // The native session can already be seeking or playing while WebKit is
    // waiting for the first byte range. Reopen only the muted local picture.
    if (window.LinguaNative.platform === 'ios' && this.video.readyState < 2) {
      this._stopFirstFrameWatch = watchSessionLoss('lingua.native.first-frame', () => {
        if (this._url !== url || this.video.readyState >= 2) return;
        this._needsAlign = true;
        this.video.load();
      }, { repeat: true });
    }
  }
  _loadVideo(url) {
    this._stopSeekWatch(); this._lastDecoderReset = -Infinity;
    this._url = url;
    this._needsAlign = true; this._visualSeek = null; this._settleUntil = 0; this._coverOnAlign = false;
    this._visualRequest = null; this._unconfirmedFrame = false;
    this.video.preload = 'auto';
    this.video.muted = true; this.video.src = url;
    this.video.load();
  }
  async attach(source, record = {}, onStage) {
    if (this._url) this._clearVideo();
    if (!source?.cacheKey) this._loadVideo(URL.createObjectURL(source));
    const loading = super.attach(source, record, onStage);
    const generation = this._generation;
    try {
      await loading;
      if (this._generation === generation) { this._setVolume(); this._syncVideo(); }
    } catch (error) {
      if (this._generation === generation) this._clearVideo();
      throw error;
    }
  }
  async play() {
    // Muted inline iOS playback can wait for the native clock. Starting on
    // the gesture would cause a play/pause/play cycle on AVPlayer waiting.
    if (!this._inlineIOS() && (!document.hidden || this._inVideoPip())) {
      this._visualPlaying = true; this._playVideo();
    }
    try { await super.play(); } finally { this._syncVideo(); }
  }
  _clearVideo() {
    this._stopSeekWatch();
    this._stopFirstFrameWatch?.();
    this._clearFrame();
    ++this._resumeEpoch; this._refreshing = false; this._visualRequest = null; this._needsAlign = true; this._coverOnAlign = false;
    this._visualPlaying = false; this._visualSeek = null; this.video.pause(); this.video.removeAttribute('src'); this.video.load();
    if (this._url.startsWith('blob:')) URL.revokeObjectURL(this._url);
    this._url = '';
  }
  async release() { this._clearVideo(); await super.release(); }
}
