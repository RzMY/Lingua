/** HTMLMediaElement-shaped clock/control adapter for the native playback bridges. */
import { clamp, randomId } from './util.js';
import { errorMessage } from './errors.js';
import { AudioChangedError, retryMediaRead } from './media.js';

const CHUNK = 384 * 1024;
const playbackFailed = (value) => value?.code === 'AUDIO_RESET' || value?.code === 'AUDIO_DECODE'
  || value?.code === 'AUDIO_STALE';
const base64 = (blob, signal) => new Promise((resolve, reject) => {
  signal.throwIfAborted();
  if (!blob.size) { reject(new DOMException('Empty media slice', 'NotReadableError')); return; }
  const reader = new FileReader();
  // A reader owned by a dead storage process may never deliver an event.
  // Unblock the upload immediately when its session is released.
  const cancel = () => { reject(signal.reason); reader.abort(); };
  signal.addEventListener('abort', cancel, { once: true });
  reader.onloadend = () => signal.removeEventListener('abort', cancel);
  reader.onload = () => {
    const data = String(reader.result).split(',')[1];
    if (data) resolve(data);
    else reject(new DOMException('Empty media read', 'NotReadableError'));
  };
  reader.onerror = () => reject(reader.error || new DOMException('Media read failed', 'NotReadableError'));
  reader.onabort = () => reject(new DOMException('Media read interrupted', 'NotReadableError'));
  reader.readAsDataURL(blob);
});

export class NativeAudio extends EventTarget {
  constructor(bridge, reloadSource, positionReady = () => true) {
    super();
    this.bridge = bridge; this.nativeAudio = true;
    this.src = ''; this.readyState = 0; this.duration = NaN; this.error = null;
    this.paused = true; this.ended = false; this.seeking = false;
    this._position = 0; this._rate = 1; this._waiting = false; this._anchor = performance.now();
    this._revision = 0; this._serial = 0; this._generation = 0; this._queue = Promise.resolve();
    this._blob = null; this._preparedRecord = null; this._detached = null; this._loop = { start: null, end: null, all: false };
    this._sourceAbort = null;
    this._appActive = true;
    window.addEventListener('native-app-state', ({ detail }) => {
      this._appActive = detail.active; this._visibilityChanged();
    });
    window.addEventListener('native-audio-state', ({ detail }) => this._accept(detail));
    document.addEventListener('visibilitychange', () => this._visibilityChanged());
    window.addEventListener('pagehide', (event) => {
      // Library-backed sessions can reopen the file instead of pinning it across history entries.
      if (this._preparedRecord && event.persisted !== false && !this._detached) {
        this._detached = { record: this._preparedRecord, blob: reloadSource ? null : this._blob,
          // A prepared session can still be waiting for the initial subtitle/favorite lookup.
          position: positionReady() ? this.progressTime : null, rate: this._rate, loop: this._loop };
      }
      void this.release();
    });
    window.addEventListener('pageshow', () => {
      if (this._detached) void this._restore(reloadSource);
    });
  }
  async _restore(reloadSource) {
    const saved = this._detached;
    let generation = this._generation;
    try {
      // Re-read the manifest on every history restore. A file may have been
      // replaced or evicted while this document was frozen.
      const restore = async () => {
        if (generation !== this._generation) return;
        const blob = saved.blob || await reloadSource(saved.record);
        if (generation !== this._generation) return;
        if (!blob) throw Object.assign(new Error('原媒体文件缺失，请补充文件'), { code: 'MEDIA_MISSING' });
        const loading = this.attach(blob, saved.record);
        generation = this._generation;
        // If another pagehide interrupts this upload, keep the original clock.
        this._detached = saved;
        await loading;
      };
      if (saved.blob) await restore();
      else await retryMediaRead(restore);
      if (generation !== this._generation) return;
      this.playbackRate = saved.rate;
      // Keep the saved clock through a reset or another pagehide until the
      // replacement player has actually finished its restore seek.
      if (saved.position !== null) this.currentTime = saved.position;
      else this._detached = null;
      this.setLoop(saved.loop);
    } catch (error) {
      if (generation === this._generation) this._fail(error, { restore: true });
    }
  }
  get sourceBlob() { return this._blob; }
  get nativeSession() { return this.src; }
  // currentTime previews a seek immediately. Only a completed seek can replace
  // the previous clock in storage or a history entry.
  get progressTime() { return this._detached?.position ?? this._seekOrigin ?? this.currentTime; }
  _visibilityChanged() { if (!document.hidden && this._appActive) void this.refresh(); }
  get currentTime() {
    // A cached restore may be interrupted before the replacement session has
    // metadata. Keep the old clock visible to the progress saver in that gap.
    const position = this.readyState ? this._position : (this._detached?.position ?? this._position);
    const advance = !this.paused && !this._waiting && !this.seeking ? (performance.now() - this._anchor) / 1000 * this._rate : 0;
    return clamp(position + advance, 0, Number.isFinite(this.duration) ? this.duration : Infinity);
  }
  set currentTime(value) {
    if (!this.readyState || !Number.isFinite(value)) return;
    this._seekOrigin ??= this.currentTime;
    this._position = clamp(value, 0, Number.isFinite(this.duration) ? this.duration : Infinity);
    this._anchor = performance.now(); this.seeking = true; this.ended = false;
    this._emit('seeking');
    void this._command('seek', { position: this._position }).catch((error) => this._fail(error));
  }
  get playbackRate() { return this._rate; }
  set playbackRate(value) {
    if (!Number.isFinite(value) || value <= 0 || value > 4 || value === this._rate) return;
    this._position = this.currentTime; this._anchor = performance.now(); this._rate = value;
    this._emit('ratechange');
    if (this.readyState) void this._command('rate', { rate: value }).catch((error) => this._fail(error));
  }
  _emit(type) { this.dispatchEvent(new Event(type)); }
  _fail(error, { restore = false } = {}) {
    if (error instanceof AudioChangedError || (this.src && playbackFailed(this.error))) return;
    if (playbackFailed(error) || this._seekOrigin != null) {
      this._position = this.progressTime; this._seekOrigin = null;
      this.seeking = false; this._waiting = false;
      if (playbackFailed(error)) this.readyState = 0;
    }
    this.error = error; this.paused = true; this._emit('pause');
    this.dispatchEvent(new CustomEvent('error', { detail: { restore } }));
  }
  _bridgeError(error) {
    // Older Android shells used this same untyped rejection for state and
    // command after stop. Neither call runs until prepare has succeeded.
    if (window.LinguaNative?.platform === 'android' && this.readyState && !error?.code
        && error?.message === '媒体尚未准备好') {
      error = Object.assign(Error(error.message, { cause: error }), { code: 'AUDIO_STALE' });
    }
    if (playbackFailed(error)) {
      // The rejection may beat the terminal event, or be all we get on resume.
      this._accept(error.data?.state);
      this._fail(error);
    }
    return error;
  }
  _accept(state) {
    if (!state || state.session !== this.src || state.serial <= this._serial || playbackFailed(this.error)) return;
    // A queued command supersedes older progress, but cannot revive a failed session.
    if (state.revision < this._revision && !(state.event === 'error' && playbackFailed(state))) return;
    this._serial = state.serial;
    const before = { paused: this.paused, ended: this.ended, seeking: this.seeking, waiting: this._waiting, rate: this._rate };
    if (state.seeking && !before.seeking) this._seekOrigin = this.currentTime;
    this._position = state.position; this.duration = state.duration; this._rate = state.rate;
    this._anchor = performance.now(); this.paused = state.paused; this.ended = state.ended;
    this.seeking = !!state.seeking; this._waiting = state.waiting; this.readyState = state.ready ? 4 : 0;
    if (state.event === 'error') {
      // A terminal snapshot carries the native clock, even if the seek failed.
      if (playbackFailed(state)) this._seekOrigin = null;
      const error = Error(errorMessage({ code: state.code }, '原生音频解码失败'));
      if (state.code) error.code = state.code;
      this._fail(error); return;
    }
    if (before.seeking && !this.seeking) {
      this._seekOrigin = null;
      this._detached = null;
    }
    if (before.rate !== this._rate) this._emit('ratechange');
    if (before.paused !== this.paused) this._emit(this.paused ? 'pause' : 'play');
    if (!before.waiting && this._waiting) this._emit('waiting');
    if (before.waiting && !this._waiting && !this.paused && !this.seeking) this._emit('playing');
    if (before.seeking !== this.seeking) this._emit(this.seeking ? 'seeking' : 'seeked');
    if (!before.ended && this.ended) this._emit('ended');
    this._emit('timeupdate');
  }
  _command(action, fields = {}) {
    if (!this.src || !this.readyState) return Promise.reject(this.error || Error('音频尚未准备好'));
    const session = this.src, revision = ++this._revision;
    const task = this._queue.catch(() => {}).then(async () => {
      if (session !== this.src) throw new AudioChangedError();
      if (playbackFailed(this.error)) throw this.error;
      let state;
      try { state = await this.bridge.command({ session, revision, action, ...fields }); }
      catch (error) {
        if (session !== this.src) throw new AudioChangedError();
        throw this._bridgeError(error);
      }
      this._accept(state);
      if (session === this.src && playbackFailed(this.error)) throw this.error;
      return state;
    });
    this._queue = task; return task;
  }
  async attach(blob, record = {}, onStage) {
    const generation = ++this._generation;
    this._detached = null;
    this._preparedRecord = null;
    this._sourceAbort?.abort();
    const controller = this._sourceAbort = new AbortController();
    const old = this.src; this.src = ''; this.readyState = 0;
    if (old) await this.bridge.release({ session: old });
    if (generation !== this._generation) throw new AudioChangedError();
    const shared = !!blob?.cacheKey && typeof blob.chunks === 'function';
    this._blob = shared ? null : blob;
    this.src = randomId(); this._revision = 0; this._serial = 0;
    this._queue = Promise.resolve(); this.readyState = 0; this.paused = true; this.ended = false; this.error = null;
    this._position = 0; this._rate = 1; this._waiting = false; this.seeking = false; this._seekOrigin = null;
    this.duration = NaN; this._loop = { start: null, end: null, all: false };
    const session = this.src;
    const current = () => { if (generation !== this._generation) throw new AudioChangedError(); };
    let cacheHit = false;
    this._emit('loadstart');
    try {
      const source = shared ? blob : await this._playbackSource(blob, record, controller.signal);
      current();
      if (source.chunks) {
        cacheHit = await this._stageChunks(source, record, session, controller, onStage);
      } else {
        if (!source.blob.size) throw new DOMException('Empty media snapshot', 'NotReadableError');
        await this.bridge.begin({ session, size: source.blob.size, title: record.title || 'Lingua',
          extension: source.extension });
        current();
        // Encode the next bounded chunk while the bridge writes the current one.
        // Keep writes ordered and retain at most two chunks, even for large files.
        let next = base64(source.blob.slice(0, CHUNK), controller.signal);
        next?.catch(() => {}); // pagehide can invalidate even the first pending read
        for (let offset = 0; offset < source.blob.size; offset += CHUNK) {
          current();
          const data = await next; current();
          next = offset + CHUNK < source.blob.size
            ? base64(source.blob.slice(offset + CHUNK, offset + CHUNK * 2), controller.signal) : null;
          // A bridge failure can leave this read unconsumed; still observe its rejection.
          next?.catch(() => {});
          await this.bridge.append({ session, offset, data });
        }
      }
      current(); const state = await this.bridge.prepare({ session }); current();
      this._accept(state);
      if (playbackFailed(this.error)) throw this.error;
      if (shared) this._setCachedVideo(state.path);
      // A later service reset clears readyState. Only a completed attach owns a history restore.
      this._preparedRecord = record;
      this._emit('loadedmetadata'); this._emit('canplay');
    } catch (error) {
      // Replacement and pagehide already released this session. A second
      // release can lose its callback when Capacitor switches documents.
      current();
      controller.abort();
      await this.bridge.release({ session }).catch(() => {});
      current();
      if (cacheHit && error?.code === 'AUDIO_DECODE') {
        // Swift evicted the bad copy. Let the caller reopen the original in a fresh session.
        error = Object.assign(new Error(error.message, { cause: error }), { code: error.code, cacheHit: true });
      }
      this.src = ''; this.readyState = 0; this.error = error; this._blob = null;
      throw error;
    }
  }
  async _stageChunks(source, record, session, controller, onStage) {
    const { signal } = controller;
    const { size, cacheKey } = source;
    if (!Number.isSafeInteger(size) || size < 1 || (cacheKey && !record.id)) throw Error('视频清单无效，请检查原文件');
    const options = cacheKey
      ? { cacheKey, track: record.id, extension: (record.audio?.name || 'video.mp4').split('.').pop() }
      : { extension: source.extension };
    const result = await this.bridge.begin({ session, size, title: record.title || 'Lingua', ...options });
    signal.throwIfAborted();
    if (cacheKey && result?.hit) return true;
    let offset = 0;
    const write = async (bytes) => {
      const view = ArrayBuffer.isView(bytes)
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes);
      for (let i = 0; i < view.length; i += CHUNK) {
        signal.throwIfAborted();
        const part = view.subarray(i, i + CHUNK);
        const data = part.toBase64 ? part.toBase64() : await base64(new Blob([part]), signal);
        signal.throwIfAborted();
        await this.bridge.append({ session, offset, data });
        signal.throwIfAborted();
        offset += part.length;
        onStage?.(offset, size);
      }
    };
    // Overlap at most one source read with one ordered write. Observe both
    // failures even if the other side rejects first or the page is leaving.
    let pending;
    for await (const bytes of source.chunks(signal, CHUNK)) {
      await pending;
      signal.throwIfAborted();
      pending = write(bytes);
      // A sparse audio block may take many reads. Stop them on write failure.
      pending.catch(error => controller.abort(error));
    }
    await pending;
    if (offset !== size) throw Error('视频分块不完整，请检查原文件');
    signal.throwIfAborted();
    await source.verify?.();
    return false;
  }
  async _playbackSource(blob, record) {
    return { blob, extension: (record.audio?.name || 'audio.m4a').split('.').pop() };
  }
  async play() {
    const session = this.src;
    try { await this._command('play'); }
    catch (error) {
      if (session === this.src && error?.name !== 'AbortError' && !this.paused) { this.paused = true; this._emit('pause'); }
      throw error;
    }
  }
  pause() {
    this._position = this.currentTime; this._anchor = performance.now();
    if (!this.paused) { this.paused = true; this._emit('pause'); }
    if (this.readyState) void this._command('pause').catch((error) => this._fail(error));
  }
  setMetadata({ title }) {
    if (this.readyState) void this._command('metadata', { title }).catch(() => {});
  }
  setLoop({ start, end, all }) {
    this._loop = { start, end, all };
    if (this.readyState) void this._command('loop', { start, end, all }).catch((error) => this._fail(error));
  }
  async refresh() {
    if (!this.src || !this.readyState) return;
    const session = this.src;
    try { this._accept(await this.bridge.state({ session })); }
    catch (error) {
      if (session === this.src) this._bridgeError(error);
    }
  }
  async release() {
    this._position = this.progressTime; ++this._generation;
    this._blob = null; this._preparedRecord = null;
    this._sourceAbort?.abort(); this._sourceAbort = null;
    const session = this.src; this.src = ''; this.readyState = 0; this.paused = true;
    if (session) await this.bridge.release({ session }).catch(() => {});
  }
}
