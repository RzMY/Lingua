/** 播放控制: HTMLMediaElement、进度条拖拽、快捷键、播放进度续播. */

import { clamp, fmtTime, toast } from './util.js';
import { errorMessage } from './errors.js';
import { nativeApp } from './native.js';

const SAVE_EVERY = 5000;   // ms: 播放中最多每 5 秒写一次进度
const RESUME_GAP = 3;      // s: 距开头 / 结尾这么近就不值得续播

/**
 * 上次停下的位置是否值得续播; 返回 0 表示从头开始.
 *
 * 开头 3 秒内没什么可续的, 结尾 3 秒内其实已经听完了 —— 这两种都从头放,
 * 免得一打开就停在最后半句话上。
 */
export function resumeAt(position, duration) {
  const at = Number(position);
  if (!Number.isFinite(at) || at <= RESUME_GAP) return 0;
  const dur = Number(duration);
  if (Number.isFinite(dur) && dur > 0 && at >= dur - RESUME_GAP) return 0;
  return at;
}

/**
 * 播放进度落库 —— 播放中每 5 秒一次, 暂停 / 听完 / 切后台 / 离开页面时各补一次.
 *
 * `timeupdate` 在这里只当粗粒度的时间源: 它不驱动渲染 (渲染仍然只有 engine.js 那一个
 * rAF 循环), 回调里也只有一个比较和偶尔一次写库. 离开页面时的那一次另经 `stage`
 * 同步暂存, 进程被直接杀掉才可能丢最后 5 秒。
 */
export function createProgressSaver(audio, save, stage) {
  let id = '', written = -1, lastAt = -Infinity;
  const position = () => audio.ended ? 0 : Math.max(0, Number(audio.progressTime ?? audio.currentTime) || 0);
  // 切后台 / 离开页面: 先同步暂存 (见 library.stagePosition), 再照常写库。页面可能
  // 随即被销毁或冻结, 那次事务不一定来得及提交。
  const leave = () => {
    if (id && stage) {
      try { stage(id, position()); }
      catch { /* 暂存失败时仍尝试写库 */ }
    }
    write(true);
  };
  const write = (force) => {
    if (!id) return;
    const seconds = position();
    const now = performance.now();
    if (!force && now - lastAt < SAVE_EVERY) return;
    if (Math.abs(seconds - written) < 0.5) return;
    written = seconds;
    lastAt = now;
    // 落库失败 (配额满 / 存储降级) 不影响播放: 这次没写成, 下次从更早的位置继续。
    try { Promise.resolve(save(id, seconds)).catch(() => {}); } catch { /* 同步抛错也一样 */ }
  };
  audio.addEventListener('timeupdate', () => write(false));
  audio.addEventListener('pause', () => write(true));
  audio.addEventListener('ended', () => write(true));
  document.addEventListener('visibilitychange', () => { if (document.hidden) leave(); });
  window.addEventListener('pagehide', leave);
  return {
    /** 换到某条音频: 记下它的 id, 之后写库都写它. */
    begin(nextId) { id = String(nextId || ''); written = -1; lastAt = -Infinity; },
    write,
  };
}

/** 学习面板共用一次暂停; 最后一个关闭时恢复打开前的播放状态. */
export function createOverlayPlayback(audio, controls) {
  const opened = new Set();
  let resume = false, source = '';
  const reset = () => { opened.clear(); resume = false; source = ''; };
  return {
    open(key) {
      if (!opened.size) source = audio.src;
      resume ||= !audio.paused && !audio.ended;
      opened.add(key);
      controls.pause();
    },
    close(key) {
      if (!opened.delete(key) || opened.size) return;
      const shouldResume = resume && source === audio.src && audio.paused && !audio.ended;
      reset();
      if (shouldResume) controls.play();
    },
    reset,
  };
}

export function setupPlayer(ctx) {
  const { audio, engine, dom } = ctx;
  const media = setupMediaSession(ctx);
  const overlays = createOverlayPlayback(audio, media);
  window.addEventListener('pagehide', overlays.reset);
  // 没传写库回调 (某些测试 / 只读场景) 就不记进度, 播放本身不受影响
  const progress = ctx.savePosition ? createProgressSaver(audio, ctx.savePosition, ctx.stagePosition) : null;
  // Only a positioned track owns the media clock. Metadata can arrive before
  // the transcript (and thus the initial seek), or the other way around.
  let currentId = '', pendingTrack = null;
  const confirmPosition = () => {
    if (pendingTrack?.source !== audio.src || !audio.src || audio.seeking || audio.error) return;
    currentId = String(pendingTrack.id || '');
    pendingTrack = null;
    progress?.begin(currentId);
  };
  const positionTrack = () => {
    if (!pendingTrack) return;
    const { position, startAt } = pendingTrack;
    pendingTrack.source = audio.src;
    const explicit = Number.isFinite(startAt) && startAt >= 0;
    const at = explicit ? startAt : resumeAt(position, engine.track?.duration || audio.duration || 0);
    // WebKit needs an explicit first seek to show a paused video frame, even at zero.
    if (explicit || at > 0 || audio.tagName === 'VIDEO') engine.seek(at);
    // A seek can expose its target immediately but still fail. Keep the track
    // pending until seeked so a new session can retry the original position.
    confirmPosition();
  };

  const syncPlayback = () => {
    const playing = !audio.paused && !audio.ended;
    const label = playing ? '暂停' : '播放';
    dom.player.classList.toggle('is-playing', playing);
    dom.btnPlay.setAttribute('aria-label', label);
    dom.playText.textContent = label;
    dom.btnBlindPlay?.setAttribute('aria-label', label);
    engine.kick();
  };
  for (const event of ['play', 'pause', 'ended', 'emptied']) audio.addEventListener(event, syncPlayback);
  syncPlayback();
  audio.addEventListener('loadedmetadata', () => {
    positionTrack();
    const dur = audio.duration;
    if (Number.isFinite(dur)) {
      dom.timeTotal.textContent = fmtTime(dur);
      dom.seek.setAttribute('aria-valuemax', dur.toFixed(1));
    }
    engine.kick();
  });
  audio.addEventListener('ratechange', () => engine.kick());
  audio.addEventListener('seeked', () => { confirmPosition(); engine.kick(); });
  audio.addEventListener('ended', () => {
    if (engine.repeat === 2) { engine.seek(0); media.play(); }
    else engine.kick();
  });
  audio.addEventListener('error', (event) => {
    if (event.detail?.restore && ctx.onSourceError) { void ctx.onSourceError(audio.error, event.detail); return; }
    if (!audio.src) return;
    toast(errorMessage(audio.error, '媒体加载失败，请检查文件格式或重新导入'));
  });

  const toggle = () => {
    if (audio.paused) media.play();
    else media.pause();
  };
  dom.btnPlay.addEventListener('click', toggle);
  dom.btnBlindPlay?.addEventListener('click', toggle);

  setupSeek(ctx);
  setupKeys(ctx, toggle);
  return {
    toggle,
    overlays,
    get positionReady() { return !!currentId; },
    // load() on a detached element emits timeupdate at zero. Ignore it until the clock is restored.
    suspendProgress(on) { progress?.begin(on ? '' : currentId); },
    /**
     * 换到某条音频: 记住它的库 id 以便落库, 并按存档的位置续播.
     * @param {object} t `{id, title, position}` —— position 是上次停下的秒数
     */
    setTrack({ id = '', title = '', position = 0, startAt } = {}) {
      overlays.reset();
      currentId = '';
      progress?.begin('');
      pendingTrack = { id, position, startAt };
      media.setTrack({ title });
      if (audio.readyState >= 1) positionTrack();
    },
  };
}

/** 系统控制与页面按钮共用同一个 audio, 状态通过媒体事件同步。 */
export function setupMediaSession({ audio, engine }) {
  // The native player owns lock-screen commands and Now Playing while WKWebView is suspended.
  const ms = audio.nativeAudio ? null : navigator.mediaSession;
  let playRequest = 0;
  let lastProgressSync = -Infinity, lastPlaybackState = '';

  const sync = (progressOnly = false) => {
    if (!ms) return;
    const now = performance.now();
    if (progressOnly && now - lastProgressSync < 1000) return;
    if (progressOnly) lastProgressSync = now;
    try {
      const state = !audio.src ? 'none'
        : audio.paused || audio.ended ? 'paused' : 'playing';
      if (state !== lastPlaybackState) { ms.playbackState = state; lastPlaybackState = state; }
    } catch { /* 部分实现没有可写的 playbackState */ }
    try {
      const duration = audio.duration;
      if (Number.isFinite(duration) && duration > 0 && audio.playbackRate > 0) {
        ms.setPositionState({
          duration, playbackRate: audio.playbackRate,
          position: clamp(audio.currentTime || 0, 0, duration),
        });
      } else ms.setPositionState();
    } catch { /* 旧版浏览器没有位置 API */ }
  };

  const play = async () => {
    const request = ++playRequest;
    const source = audio.src;
    try {
      // 直接调用, 保留页面或系统动作的用户激活。
      const pending = audio.play();
      sync();
      await pending;
    } catch (err) {
      if (request !== playRequest || source !== audio.src) return;
      sync();
      if (err?.name !== 'AbortError') toast(errorMessage(err, '播放失败，请重试'));
    }
  };
  const pause = () => {
    playRequest++;
    audio.pause();
    sync();
  };

  for (const event of ['play', 'playing', 'pause', 'ended', 'loadedmetadata', 'loadstart',
    'durationchange', 'ratechange', 'seeked', 'emptied', 'error', 'timeupdate']) {
    audio.addEventListener(event, () => {
      if (event === 'pause' || event === 'ended' || event === 'emptied') playRequest++;
      sync(event === 'timeupdate');
    });
  }
  document.addEventListener('visibilitychange', () => sync());
  window.addEventListener('pageshow', () => sync());

  if (ms) {
    const set = (name, fn) => {
      try { ms.setActionHandler(name, fn); }
      catch { /* 不支持的动作不影响页面控制 */ }
    };
    set('play', play);
    set('pause', pause);
    set('previoustrack', () => engine.track && engine.step(-1));
    set('nexttrack', () => engine.track && engine.step(1));
    set('seekbackward', (e) => engine.seek(audio.currentTime - (e.seekOffset ?? 5)));
    set('seekforward', (e) => engine.seek(audio.currentTime + (e.seekOffset ?? 5)));
    set('seekto', (e) => { if (Number.isFinite(e.seekTime)) engine.seek(e.seekTime); });
  }

  return {
    play,
    pause,
    setTrack(track) {
      playRequest++;
      if (audio.nativeAudio) audio.setMetadata(track);
      if (!ms) return;
      try {
        if (typeof window.MediaMetadata === 'function') {
          ms.metadata = new window.MediaMetadata({ title: track.title, artist: 'Lingua' });
        }
      } catch { /* 元数据不受支持时仍保留播放控制 */ }
      sync();
    },
  };
}

// ---------------------------------------------------------------- 进度条拖拽

function setupSeek({ audio, engine, dom }) {
  const hit = dom.seek.querySelector('.seek-hit');
  // AVPlayer 会从每个预览点继续播放。拖动时只让 Engine 预览，避免松手重播最后一小段。
  const seekOnRelease = audio.nativeAudio && nativeApp()?.platform === 'ios';
  let rect = null, lastSet = 0, pointerId = null;

  const measure = () => { rect = hit.getBoundingClientRect(); engine.setRailWidth(hit.clientWidth); };
  measure();
  new ResizeObserver(measure).observe(hit);

  const ratioAt = (event) => {
    if (!rect) return 0;
    const rotated = document.body.classList.contains('video-rotated');
    const size = rotated ? rect.height : rect.width;
    return size ? clamp(((rotated ? event.clientY - rect.top : event.clientX - rect.left)) / size, 0, 1) : 0;
  };
  const dur = () => audio.duration || engine.track?.duration || 0;

  const down = (e) => {
    if (pointerId !== null || !dur()) return;
    pointerId = e.pointerId;
    measure();
    dom.seek.classList.add('is-drag');
    try { dom.seek.setPointerCapture(e.pointerId); } catch { /* synthetic/test pointers */ }
    engine.scrubbing = true;
    engine.scrubTime = ratioAt(e) * dur();
    engine.noteUserScroll();
    engine.kick();
    e.preventDefault();
  };

  const move = (e) => {
    if (pointerId !== e.pointerId) return;
    engine.scrubTime = ratioAt(e) * dur();
    const now = performance.now();
    if (!seekOnRelease && now - lastSet > 90) { lastSet = now; audio.currentTime = engine.scrubTime; }
    engine.kick();
  };

  const finish = (e) => {
    if (pointerId !== e.pointerId) return;
    if (e.type === 'lostpointercapture' && e.target !== dom.seek) return;
    pointerId = null;
    engine.scrubbing = false;
    dom.seek.classList.remove('is-drag');
    try { dom.seek.releasePointerCapture(e.pointerId); } catch { /* 已释放 */ }
    if (e.type === 'lostpointercapture' || (seekOnRelease && e.type === 'pointercancel')) {
      engine.kick();
      return;
    }
    if (seekOnRelease) engine.scrubTime = ratioAt(e) * dur();
    engine.seek(engine.scrubTime);
    engine.scrollToActive();
  };

  dom.seek.addEventListener('pointerdown', down);
  dom.seek.addEventListener('pointermove', move);
  dom.seek.addEventListener('pointerup', finish);
  dom.seek.addEventListener('pointercancel', finish);
  dom.seek.addEventListener('lostpointercapture', finish);

  dom.seek.addEventListener('keydown', (e) => {
    const d = e.key === 'ArrowLeft' ? -5 : e.key === 'ArrowRight' ? 5 : 0;
    if (!d) return;
    e.preventDefault();
    engine.seek(audio.currentTime + d);
  });
}

// ---------------------------------------------------------------- 快捷键

function setupKeys({ engine, dom }, toggle) {
  window.addEventListener('keydown', (e) => {
    if (e.defaultPrevented) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = document.activeElement && document.activeElement.tagName;
    if (e.key !== 'Escape' && (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT')) return;
    if (e.key !== 'Escape' && document.activeElement?.closest('.sheet.is-open')) return;
    if (e.key === ' ' && tag === 'BUTTON') return;
    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && document.activeElement === dom.seek) return;
    switch (e.key) {
      case ' ': case 'k': e.preventDefault(); toggle(); break;
      case 'ArrowLeft': e.preventDefault(); engine.seek(engine.audio.currentTime - 5); break;
      case 'ArrowRight': e.preventDefault(); engine.seek(engine.audio.currentTime + 5); break;
      case 'ArrowUp': e.preventDefault(); engine.step(-1); break;
      case 'ArrowDown': e.preventDefault(); engine.step(1); break;
      case 'f': dom.btnPin.click(); break;
      case 'r': dom.btnRepeat.click(); break;
      case 'Escape': dom.closeOverlays && dom.closeOverlays(); break;
      default: break;
    }
  });
}
