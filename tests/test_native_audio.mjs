import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { fileURLToPath } from 'node:url';

const { outputFiles } = await build({ stdin: { contents: `
  export { NativeAudio } from './web/js/native-audio.js';
  export { NativeVideo } from './web/js/native-video.js';
  export { createOverlayPlayback, setupMediaSession, setupPlayer } from './web/js/player.js';
  export { setupNativeCaptionPip } from './web/js/native-caption-pip.js';
  export { Engine } from './web/js/engine.js';`, resolveDir: fileURLToPath(new URL('../', import.meta.url)) },
  bundle: true, write: false, format: 'iife', globalName: 'NativeAudioTest' });
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('Android app lifecycle pauses only video frames and refreshes native time on return', async (t) => {
  const h = harness(t, {}, { video: true });
  await h.attach(); await h.audio.play(); await flush();
  h.w.dispatchEvent(new h.w.CustomEvent('native-app-state', { detail: { active: false } }));
  await flush();
  assert.equal(h.audio.paused, false); assert.equal(h.video.paused, true);
  h.state().position = 47;
  h.w.dispatchEvent(new h.w.CustomEvent('native-app-state', { detail: { active: true } }));
  await flush(); await flush();
  assert.equal(h.audio.currentTime, 47); assert.equal(h.video.currentTime, 47);
  assert.equal(h.audio.paused, false);
});

function harness(t, overrides = {}, { video: withVideo = false, reloadSource, deferSeek = false } = {}) {
  const dom = new JSDOM('<html><body></body></html>', { url: 'https://localhost/player.html', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window, calls = [], chunks = [];
  w.Blob.prototype.arrayBuffer = function () {
    return new Promise((resolve, reject) => {
      const reader = new w.FileReader();
      reader.onload = () => resolve(reader.result); reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(this);
    });
  };
  let state = {}, now = 1000, serial = 0;
  Object.defineProperty(w.performance, 'now', { value: () => now });
  const snapshot = (patch = {}) => ({ ...state, ...patch, serial: ++serial });
  const bridge = {
    async begin(value) {
      calls.push(['begin', value]); serial = 0;
      state = { session: value.session, position: 0, duration: 120, rate: 1, paused: true, ended: false,
        waiting: false, seeking: false, ready: false, revision: 0 };
    },
    async append(value) { calls.push(['append', value]); chunks.push(Buffer.from(value.data, 'base64')); },
    async prepare(value) {
      calls.push(['prepare', value]); state.ready = true;
      return snapshot({ path: '/Caches/lingua-shared.mp4' });
    },
    async command(value) {
      calls.push(['command', value]); state.revision = value.revision;
      if (value.action === 'play') { state.paused = false; state.ended = false; }
      if (value.action === 'pause') state.paused = true;
      if (value.action === 'rate') state.rate = value.rate;
      if (value.action === 'seek') { state.position = value.position; state.seeking = false; }
      return snapshot();
    },
    async state() { calls.push(['state']); return snapshot(); },
    async release(value) { calls.push(['release', value]); },
    ...overrides,
  };
  w.eval(outputFiles[0].text);
  const video = w.document.createElement('video');
  let visualPaused = true, visualPosition = 0, visualSeeking = false, seekVersion = 0;
  const seeks = [];
  Object.defineProperties(video, { readyState: { configurable: true, value: 4 }, paused: { get: () => visualPaused },
    duration: { value: 120 }, videoWidth: { value: 1280 }, videoHeight: { value: 720 },
    seeking: { get: () => visualSeeking },
    currentTime: { get: () => visualPosition, set: (value) => {
      visualPosition = value; visualSeeking = true; seeks.push(value);
      const version = ++seekVersion;
      if (deferSeek) return; // Chrome queues the events after the seeking flag changes.
      video.dispatchEvent(new w.Event('seeking'));
      queueMicrotask(() => {
        if (version !== seekVersion) return;
        visualSeeking = false; video.dispatchEvent(new w.Event('seeked'));
      });
    } } });
  video.play = () => { if (visualPaused) { visualPaused = false; video.dispatchEvent(new w.Event('play')); } return Promise.resolve(); };
  video.pause = () => { if (!visualPaused) { visualPaused = true; video.dispatchEvent(new w.Event('pause')); } };
  video.load = () => {};
  let blobID = 0;
  w.URL.createObjectURL = () => 'blob:video-' + ++blobID;
  w.URL.revokeObjectURL = () => {};
  const audio = withVideo ? new w.NativeAudioTest.NativeVideo(bridge, video, reloadSource) : new w.NativeAudioTest.NativeAudio(bridge, reloadSource);
  t.after(async () => { await audio.release(); w.close(); });
  return { w, audio, video, bridge, calls, chunks, seeks,
    finishSeek() { visualSeeking = false; video.dispatchEvent(new w.Event('seeked')); },
    frame: (position) => { visualPosition = position; },
    advance: (ms) => { now += ms; },
    state: () => state,
    emit(patch) {
      state = { ...state, ...patch };
      w.dispatchEvent(new w.CustomEvent('native-audio-state', { detail: snapshot() }));
    },
    async attach(bytes = new Uint8Array([1, 2, 3])) {
      await audio.attach(new w.Blob([bytes]), { title: 'Lesson', audio: { name: 'lesson.wav' } });
    },
  };
}

function setupSeekBar(h, platform = 'ios') {
  const { w, audio } = h;
  w.LinguaNative = { platform };
  w.ResizeObserver = class { observe() {} };
  const element = () => w.document.createElement('div');
  const dom = { player: element(), btnPlay: element(), playText: element(), seek: element() };
  const hit = element();
  hit.className = 'seek-hit';
  hit.getBoundingClientRect = () => ({ left: 10, top: 20, width: 120, height: 240 });
  dom.seek.append(hit);
  const engine = new w.NativeAudioTest.Engine({ audio, dom, reader: { activeS: -1 } });
  engine.kick = () => {}; // No layout loop in this bridge fixture.
  w.NativeAudioTest.setupPlayer({ audio, engine, dom });
  h.calls.length = 0;
  return {
    engine, bar: dom.seek,
    async point(type, x, pointerId = 1, y = 0) {
      dom.seek.dispatchEvent(new w.PointerEvent(type, { pointerId, clientX: 10 + x, clientY: 20 + y }));
      await flush();
    },
    commands: () => h.calls.filter(([name]) => name === 'command')
      .map(([, value]) => [value.action, value.position]),
  };
}

for (const platform of ['ios', 'android']) for (const video of [false, true]) {
  test(`${platform} ${video ? 'video' : 'audio'} scrubbing previews without playing the target twice`, async (t) => {
    const h = harness(t, {}, { video });
    await h.attach(); await h.audio.play(); await flush();
    const { engine, point, commands } = setupSeekBar(h, platform);
    await point('pointerdown', 10);
    for (const x of [32, 45, 60]) {
      h.advance(100);
      await point('pointermove', x);
      assert.equal(engine.scrubTime, x);
    }
    h.advance(320);
    assert.equal(engine.scrubbing, true);
    assert.deepEqual(commands(), [], 'a held preview must not advance the decoder from the target');
    assert.deepEqual(h.seeks, []);
    await point('pointerup', 60);
    await point('lostpointercapture', 60);
    assert.equal(engine.scrubbing, false);
    assert.deepEqual(commands(), [['seek', 60]]);
    assert.equal(h.audio.paused, false);
    assert.equal(h.audio.currentTime, 60);
    if (video) assert.deepEqual(h.seeks, [60]);
  });

  test(`${platform} paused ${video ? 'video' : 'audio'} uses the release coordinate and ignores cancelled drags`, async (t) => {
    const h = harness(t, {}, { video });
    await h.attach(); await flush();
    const { engine, bar, point, commands } = setupSeekBar(h, platform);
    for (const cancel of ['pointercancel', 'lostpointercapture']) {
      await point('pointerdown', 10);
      await point('pointermove', 20);
      await point(cancel, 20);
      await point('pointerup', 30);
      assert.equal(engine.scrubbing, false);
      assert.equal(bar.classList.contains('is-drag'), false);
      assert.deepEqual(commands(), []);
      assert.equal(h.audio.currentTime, 0);
    }
    if (video) h.w.document.body.classList.add('video-rotated');
    await point('pointerdown', 8, 1, 20);
    bar.firstElementChild.dispatchEvent(new h.w.PointerEvent('lostpointercapture', { pointerId: 1, bubbles: true }));
    await point('pointermove', 40, 1, 80);
    assert.equal(engine.scrubTime, 40);
    await point('pointerup', 25, 2, 50);
    assert.equal(engine.scrubbing, true);
    await point('pointerup', 61, 1, 132);
    const target = video ? 66 : 61;
    assert.deepEqual(commands(), [['seek', target]]);
    assert.equal(h.audio.currentTime, target);
    assert.equal(h.audio.paused, true);
    if (video) assert.deepEqual(h.seeks, [target]);
  });
}

for (const video of [false, true]) {
  test(`native ${video ? 'video' : 'audio'} pauses for learning panels and resumes through the bridge`, async (t) => {
    const h = harness(t, {}, { video });
    await h.attach(); await h.audio.play(); await flush();
    h.audio.currentTime = 12; h.audio.playbackRate = 1.5; await flush();
    const controls = h.w.NativeAudioTest.setupMediaSession({ audio: h.audio, engine: {} });
    const panels = h.w.NativeAudioTest.createOverlayPlayback(h.audio, controls);
    h.calls.length = 0;
    panels.open('explain'); panels.open('word'); await flush();
    assert.equal(h.audio.paused, true);
    if (video) assert.equal(h.video.paused, true);
    panels.close('explain'); await flush();
    assert.equal(h.audio.paused, true);
    panels.close('word'); await flush();
    assert.equal(h.audio.paused, false);
    if (video) assert.equal(h.video.paused, false);
    assert.equal(h.audio.currentTime, 12);
    assert.equal(h.audio.playbackRate, 1.5);
    assert.deepEqual(h.calls.filter(([type]) => type === 'command').map(([, value]) => value.action),
      ['pause', 'pause', 'play']);
  });
}

test('iOS inline video holds its frame until the last native seek lands', async (t) => {
  const h = harness(t, {}, { video: true });
  await h.attach(); await h.audio.play(); await flush();
  const { point, commands } = setupSeekBar(h);
  const command = h.bridge.command;
  h.bridge.command = async (value) => {
    const state = await command(value);
    if (value.action === 'seek') state.seeking = h.state().seeking = true;
    return state;
  };
  for (const target of [30, 45]) {
    await point('pointerdown', target);
    await point('pointerup', target);
    h.advance(200);
    assert.equal(h.audio.currentTime, target);
    assert.equal(h.audio.paused, false);
    assert.equal(h.video.paused, true);
    assert.deepEqual(h.seeks, []);
  }
  const revision = h.state().revision;
  h.emit({ position: 30, revision: revision - 1, seeking: false });
  assert.deepEqual(h.seeks, [], 'a late snapshot cannot put the frame at the first target');
  h.emit({ position: 45, revision, seeking: false });
  await flush();
  assert.deepEqual(h.seeks, [45]);
  assert.equal(h.video.paused, false);
  assert.deepEqual(commands(), [['seek', 30], ['seek', 45]]);
});

test('non-native playback keeps throttled live seeks while dragging', async (t) => {
  const h = harness(t);
  await h.attach();
  h.audio.nativeAudio = false;
  const { point, commands } = setupSeekBar(h, 'android');
  await point('pointerdown', 5);
  await point('pointermove', 15);
  await point('pointermove', 30);
  assert.deepEqual(commands(), [['seek', 15]]);
  await point('pointerup', 30);
  assert.deepEqual(commands(), [['seek', 15], ['seek', 30]]);
});

test('audio bytes are transferred in bounded, ordered chunks without changing them', async (t) => {
  const h = harness(t);
  const bytes = Uint8Array.from({ length: 900000 }, (_, i) => i % 251);
  await h.attach(bytes);
  assert.deepEqual(Buffer.concat(h.chunks), Buffer.from(bytes));
  const uploads = h.calls.filter(([name]) => name === 'append').map(([, value]) => value);
  assert.equal(uploads.length, 3);
  assert.deepEqual(uploads.map((v) => v.offset), [0, 384 * 1024, 768 * 1024]);
  assert.ok(h.chunks.every((b) => b.length <= 384 * 1024));
  assert.equal(h.audio.readyState, 4); assert.equal(h.audio.duration, 120);
  assert.equal(h.calls[0][1].extension, 'wav');
});

test('shared-file playback streams library chunks and uses the native path for the visual video', async (t) => {
  const h = harness(t, {}, { video: true });
  h.w.LinguaNative = { platform: 'ios', convertFileSrc: (path) => 'capacitor://localhost/_capacitor_file_' + path };
  const bytes = Uint8Array.from({ length: 900000 }, (_, i) => i % 251);
  const source = {
    cacheKey: 'lesson-v1', size: bytes.byteLength,
    async *chunks() { yield bytes.buffer; },
  };
  await h.audio.attach(source, { id: 'lesson', title: 'Lesson', audio: { name: 'lesson.mp4' } });
  assert.deepEqual(Buffer.concat(h.chunks), Buffer.from(bytes));
  assert.equal(h.calls[0][1].cacheKey, 'lesson-v1');
  assert.deepEqual(h.calls.filter(([name]) => name === 'append').map(([, v]) => v.offset), [0, 393216, 786432]);
  assert.equal(h.audio.sourceBlob, null);
  assert.equal(h.audio.mediaUrl, 'capacitor://localhost/_capacitor_file_/Caches/lingua-shared.mp4');
  assert.equal(h.video.src, h.audio.mediaUrl);
});

test('native clock and rate continue across backgrounding without pause or a second audio element', async (t) => {
  const h = harness(t); await h.attach(); await h.audio.play();
  h.audio.playbackRate = 1.5; await flush(); h.advance(2000);
  assert.equal(h.audio.currentTime, 3);
  Object.defineProperty(h.w.document, 'hidden', { configurable: true, value: true });
  h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
  h.advance(10000); assert.equal(h.audio.currentTime, 18); assert.equal(h.audio.paused, false);
  assert.equal(h.calls.filter(([name, value]) => name === 'command' && value.action === 'pause').length, 0);
  assert.equal(h.w.document.querySelectorAll('audio,video').length, 0);
  h.state().position = 32;
  Object.defineProperty(h.w.document, 'hidden', { configurable: true, value: false });
  h.w.document.dispatchEvent(new h.w.Event('visibilitychange')); await flush();
  assert.equal(h.audio.currentTime, 32);
});

test('native system events control play state, finish state and buffering without JS recovery', async (t) => {
  const h = harness(t); await h.attach(); await h.audio.play();
  const events = [];
  for (const name of ['play', 'pause', 'ended', 'waiting', 'playing']) h.audio.addEventListener(name, () => events.push(name));
  h.emit({ paused: true, position: 12 }); h.advance(3000); assert.equal(h.audio.currentTime, 12);
  h.emit({ paused: false, waiting: true }); h.advance(3000); assert.equal(h.audio.currentTime, 12);
  h.emit({ waiting: false }); h.advance(1000); assert.equal(h.audio.currentTime, 13);
  h.emit({ paused: true, ended: true, position: 120 });
  assert.deepEqual(events, ['pause', 'play', 'waiting', 'playing', 'pause', 'ended']);
  assert.equal(h.audio.ended, true);
});

test('stopping during output startup does not emit a spurious playing event', async (t) => {
  const h = harness(t); await h.attach();
  const events = [];
  for (const name of ['waiting', 'pause', 'playing']) h.audio.addEventListener(name, () => events.push(name));
  h.emit({ paused: false, waiting: true });
  h.emit({ paused: true, waiting: false });
  assert.deepEqual(events, ['waiting', 'pause']);
});

test('queued user commands ignore stale native snapshots and preserve final pause/seek intent', async (t) => {
  const h = harness(t); await h.attach();
  let release;
  const original = h.bridge.command;
  h.bridge.command = async (value) => {
    if (value.action === 'play') await new Promise((resolve) => { release = resolve; });
    return original(value);
  };
  const play = h.audio.play(); await flush();
  h.audio.currentTime = 40; h.audio.playbackRate = 2; h.audio.pause();
  release(); await play; await flush(); await flush();
  assert.equal(h.audio.currentTime, 40); assert.equal(h.audio.playbackRate, 2); assert.equal(h.audio.paused, true);
  assert.deepEqual(h.calls.filter(([name]) => name === 'command').map(([, value]) => value.action), ['play', 'seek', 'rate', 'pause']);
});

test('source replacement, incomplete imports and page exit release native temporary media', async (t) => {
  const h = harness(t); await h.attach(); const first = h.audio.src;
  await h.attach(new Uint8Array([4, 5])); const second = h.audio.src;
  assert.notEqual(first, second);
  assert.ok(h.calls.some(([name, value]) => name === 'release' && value.session === first));
  h.bridge.append = async () => { throw new Error('write failed'); };
  await assert.rejects(h.attach(), /write failed/);
  assert.equal(h.audio.readyState, 0); assert.equal(h.audio.src, '');
  assert.ok(h.calls.filter(([name]) => name === 'release').length >= 3);
});

test('navigation during upload cancels remaining chunks and a late command cannot corrupt a new source', async (t) => {
  const h = harness(t);
  let releaseUpload;
  const append = h.bridge.append;
  h.bridge.append = async (value) => { await new Promise((resolve) => { releaseUpload = resolve; }); return append(value); };
  const loading = h.attach(new Uint8Array(500000));
  while (!releaseUpload) await flush();
  const rejected = assert.rejects(loading, (error) => error.name === 'AbortError');
  h.w.dispatchEvent(new h.w.Event('pagehide')); releaseUpload(); await rejected;
  assert.equal(h.audio.readyState, 0); assert.equal(h.audio.src, '');
  assert.equal(h.calls.filter(([name]) => name === 'append').length, 1);
  h.bridge.append = append; await h.attach();
  let releasePlay;
  h.bridge.command = () => new Promise((_, reject) => { releasePlay = reject; });
  const playing = h.audio.play(); await flush();
  const cancelled = assert.rejects(playing, (error) => error.name === 'AbortError');
  h.audio.currentTime = 45; // queued behind the obsolete play request
  await h.attach(); releasePlay(Error('old native failure')); await cancelled;
  await flush();
  assert.equal(h.audio.error, null); assert.equal(h.audio.readyState, 4);
  assert.equal(h.audio.currentTime, 0);
});

test('paused bfcache restoration preserves position, rate and loop without resuming audio', async (t) => {
  const h = harness(t); await h.attach();
  h.audio.currentTime = 27; h.audio.playbackRate = 1.5; h.audio.setLoop({ start: 20, end: 30, all: false });
  await flush(); await flush();
  h.w.dispatchEvent(new h.w.Event('pagehide')); await flush();
  h.w.dispatchEvent(new h.w.Event('pageshow'));
  while (!h.audio.readyState) await flush(); await flush(); await flush();
  assert.equal(h.audio.currentTime, 27); assert.equal(h.audio.playbackRate, 1.5); assert.equal(h.audio.paused, true);
  assert.equal(h.calls.at(-1)[1].action, 'loop'); assert.equal(h.calls.at(-1)[1].start, 20);
});

test('a failed prepare during page restoration still reports the native error', async (t) => {
  const h = harness(t); await h.attach();
  h.w.dispatchEvent(new h.w.Event('pagehide')); await flush();
  h.bridge.prepare = async () => { throw Object.assign(Error('reset'), { code: 'AUDIO_RESET' }); };
  const errors = [];
  h.audio.addEventListener('error', () => errors.push(h.audio.error.code));
  h.w.dispatchEvent(new h.w.Event('pageshow'));
  for (let n = 0; n < 30 && !h.audio.error; n++) await flush();
  assert.deepEqual(errors, ['AUDIO_RESET']);
  assert.equal(h.audio.paused, true);
});

test('library-backed native sessions drop their source and reopen only the current file after page restore', async (t) => {
  const h = harness(t, {}, { video: true, reloadSource: async () => new h.w.Blob(['new']) });
  await h.attach();
  h.audio.currentTime = 42; await flush();
  h.w.dispatchEvent(new h.w.PageTransitionEvent('pagehide', { persisted: true }));
  assert.equal(h.audio.sourceBlob, null);
  assert.equal(h.video.hasAttribute('src'), false);
  h.chunks.length = 0;
  h.w.dispatchEvent(new h.w.PageTransitionEvent('pageshow', { persisted: true }));
  for (let n = 0; n < 20 && !h.audio.readyState; n++) await flush();
  assert.equal(Buffer.concat(h.chunks).toString(), 'new');
  assert.equal(h.audio.currentTime, 42);
  assert.equal(h.audio.paused, true);
});

test('native audio owns lock-screen control registration and supplies its session to native captions', async (t) => {
  const h = harness(t); await h.attach();
  h.w.navigator.mediaSession = { setActionHandler() { throw Error('WebKit must not own native remote controls'); } };
  const session = h.w.NativeAudioTest.setupMediaSession({ audio: h.audio, engine: {} });
  session.setTrack({ title: 'Updated title' }); await flush();
  assert.ok(h.calls.some(([name, value]) => name === 'command' && value.action === 'metadata' && value.title === 'Updated title'));
  let payload;
  const pip = h.w.NativeAudioTest.setupNativeCaptionPip({ bridge: {
    open: async (value) => { payload = value; }, update: async () => {}, close: async () => {},
  }, media: h.audio, engine: { track: { sentences: [], sStart: [] } } });
  await pip.open(); assert.equal(payload.nativeAudioSession, h.audio.src); await pip.close();
});

test('loop settings are forwarded to native audio so background repetition does not need rAF', async (t) => {
  const h = harness(t); await h.attach();
  const engine = new h.w.NativeAudioTest.Engine({ audio: h.audio, reader: { activeS: 1 } });
  engine.kick = () => {}; engine.track = { S: 2, sStart: [0, 10], sEnd: [10, 20] };
  engine.setRepeat(1); await flush();
  assert.ok(h.calls.some(([name, value]) => name === 'command' && value.action === 'loop' && value.start === 10 && value.end === 20));
  engine.setRepeat(2); await flush(); assert.equal(h.calls.at(-1)[1].all, true);
  engine.setRepeat(0); await flush(); assert.equal(h.calls.at(-1)[1].all, false); assert.equal(h.calls.at(-1)[1].start, null);
});

test('native playback errors reach the user instead of being hidden by a synthetic pause', async (t) => {
  const h = harness(t, { command: async () => { throw Error('AVAudioSession could not activate'); } });
  await h.attach();
  h.w.document.body.innerHTML = '<div id="toast"></div>';
  const controls = h.w.NativeAudioTest.setupMediaSession({ audio: h.audio, engine: {} });
  await controls.play();
  assert.match(h.w.document.getElementById('toast').textContent, /播放失败.*重试/);
  assert.doesNotMatch(h.w.document.getElementById('toast').textContent, /AVAudioSession/);
});

test('a current AUDIO_STALE rejection stops playback without saving the rejected seek', async (t) => {
  const h = harness(t);
  await h.attach();
  await h.audio.play();
  h.advance(12000);
  const errors = [], pauses = [];
  h.audio.addEventListener('error', () => errors.push(h.audio.error.code));
  h.audio.addEventListener('pause', () => pauses.push(h.audio.currentTime));
  h.bridge.command = async () => { throw Object.assign(Error('音频会话已更换'), { code: 'AUDIO_STALE' }); };
  h.audio.currentTime = 45;
  h.audio.currentTime = 55;
  await flush();
  assert.equal(h.audio.paused, true);
  assert.equal(h.audio.seeking, false);
  assert.equal(h.audio.readyState, 0);
  assert.deepEqual(errors, ['AUDIO_STALE']);
  assert.deepEqual(pauses, [12]);
  await assert.rejects(h.audio.play(), { code: 'AUDIO_STALE' });
});

test('a stale state reply only fails the session that requested the refresh', async (t) => {
  const h = harness(t);
  await h.attach();
  let rejectState;
  h.bridge.state = () => new Promise((_, reject) => { rejectState = reject; });
  const stale = Object.assign(Error('音频会话已更换'), { code: 'AUDIO_STALE' });
  const old = h.audio.refresh();
  await h.attach();
  await h.audio.play();
  rejectState(stale);
  await old;
  assert.equal(h.audio.error, null);
  assert.equal(h.audio.paused, false);
  const current = h.audio.refresh();
  rejectState(stale);
  await current;
  assert.equal(h.audio.error, stale);
  assert.equal(h.audio.paused, true);
});

test('a reset during queued seeks stops the clock and video until a new session opens', async (t) => {
  const h = harness(t, {}, { video: true });
  await h.attach(); await h.audio.play();
  const old = h.audio.src;
  let errors = 0;
  h.audio.addEventListener('error', () => errors++);
  h.audio.currentTime = 16;
  h.audio.currentTime = 22;
  h.emit({ event: 'error', code: 'AUDIO_RESET', paused: true, ready: false, position: 12 });
  assert.equal(h.audio.error?.code, 'AUDIO_RESET');
  await flush();
  assert.equal(h.calls.some(([name, value]) => name === 'command' && value.action === 'seek'), false);
  assert.match(h.audio.error.message, /音频服务已重置/);
  h.emit({ event: 'state', paused: false, ready: true, revision: 99 });
  h.advance(1000);
  assert.equal(h.audio.currentTime, 12);
  assert.equal(h.audio.paused, true);
  assert.equal(h.video.paused, true);
  assert.equal(h.audio.seeking, false);
  assert.equal(h.audio.readyState, 0);
  await assert.rejects(h.audio.play(), { code: 'AUDIO_RESET' });
  assert.equal(errors, 1);
  await h.attach(); await h.audio.play();
  h.emit({ session: old, event: 'error', code: 'AUDIO_RESET' });
  assert.equal(h.audio.error, null);
  assert.equal(h.audio.paused, false);
});

test('a command failure arriving before the reset event restores the confirmed position once', async (t) => {
  const h = harness(t);
  await h.attach();
  let errors = 0;
  h.audio.addEventListener('error', () => errors++);
  const failure = { event: 'error', code: 'AUDIO_RESET', position: 8, ready: false, paused: true };
  h.bridge.command = async () => {
    const state = { ...h.state(), ...failure, serial: 3 };
    throw Object.assign(Error('reset'), { code: failure.code, data: { state } });
  };
  h.audio.currentTime = 30;
  await flush();
  assert.equal(h.audio.currentTime, 8);
  assert.equal(h.audio.seeking, false);
  assert.equal(h.audio.readyState, 0);
  h.emit(failure);
  assert.equal(errors, 1);
});

test('a late play reply cannot override a reset that arrived while it was running', async (t) => {
  const h = harness(t);
  await h.attach();
  let finish;
  h.bridge.command = ({ revision }) => new Promise((resolve) => {
    finish = () => resolve({ ...h.state(), revision, serial: 3, paused: false, ready: true, event: 'play' });
  });
  const pending = h.audio.play();
  await flush();
  h.emit({ event: 'error', code: 'AUDIO_RESET', ready: false, paused: true });
  finish();
  await assert.rejects(pending, { code: 'AUDIO_RESET' });
  assert.equal(h.audio.paused, true);
  assert.equal(h.audio.readyState, 0);
});

test('a missed failure event is recovered by a foreground state refresh', async (t) => {
  const h = harness(t);
  await h.attach(); await h.audio.play();
  Object.assign(h.state(), { event: 'error', code: 'AUDIO_DECODE', paused: true, ready: false });
  await h.audio.refresh();
  assert.equal(h.audio.error?.code, 'AUDIO_DECODE');
  assert.equal(h.audio.paused, true);
  await assert.rejects(h.audio.play(), { code: 'AUDIO_DECODE' });
});

for (const position of [0, 37]) {
  test(`paused native video decodes a frame at ${position}s without starting native sound`, async (t) => {
    const h = harness(t, {}, { video: true });
    Object.defineProperty(h.video, 'readyState', { configurable: true, value: 0 });
    let loads = 0, plays = 0;
    h.video.load = () => { loads++; };
    const play = h.video.play;
    h.video.play = () => { plays++; assert.equal(h.video.muted, true); return play(); };
    await h.attach();
    h.audio.currentTime = position; await flush();
    assert.equal(loads, 1);
    assert.equal(plays, 0, 'metadata has not arrived yet');
    Object.defineProperty(h.video, 'readyState', { configurable: true, value: 1 });
    h.video.dispatchEvent(new h.w.Event('loadedmetadata')); await flush();
    assert.equal(plays, 1, 'wake the metadata-only decoder without a user gesture');
    assert.equal(h.audio.paused, true);
    assert.equal(h.video.paused, false);
    assert.deepEqual(h.seeks, [], 'do not strand an Android seek before the first frame');
    Object.defineProperty(h.video, 'readyState', { configurable: true, value: 2 });
    h.video.dispatchEvent(new h.w.Event('loadeddata')); await flush();
    assert.equal(h.video.currentTime, position);
    assert.equal(h.video.paused, true, 'park the decoded frame at the restored position');
    assert.equal(h.audio.currentTime, position);
    assert.equal(h.audio.paused, true);
    assert.ok(!h.calls.some(([name, value]) => name === 'command' && value.action === 'play'));
  });
}

test('paused video preparation follows the latest seek and survives a rejected decoder play', async (t) => {
  const h = harness(t, {}, { video: true });
  Object.defineProperty(h.video, 'readyState', { configurable: true, value: 1 });
  const play = h.video.play;
  h.video.play = () => Promise.reject(new h.w.DOMException('Gesture required', 'NotAllowedError'));
  await h.attach(); await flush();
  h.audio.currentTime = 12; await flush();
  assert.equal(h.audio.error, null);
  h.audio.currentTime = 45; await flush();
  h.video.play = play;
  await h.audio.play(); await flush();
  Object.defineProperty(h.video, 'readyState', { configurable: true, value: 2 });
  h.video.dispatchEvent(new h.w.Event('loadeddata')); await flush();
  assert.equal(h.video.currentTime, 45);
  assert.equal(h.video.paused, false);
  assert.equal(h.audio.paused, false);
});

test('backgrounding suspends initial frame preparation and returning uses the latest native position', async (t) => {
  const h = harness(t, {}, { video: true });
  Object.defineProperty(h.video, 'readyState', { configurable: true, value: 1 });
  await h.attach(); await flush();
  assert.equal(h.video.paused, false);
  h.w.dispatchEvent(new h.w.CustomEvent('native-app-state', { detail: { active: false } }));
  assert.equal(h.video.paused, true);
  h.emit({ position: 24 });
  h.video.dispatchEvent(new h.w.Event('loadedmetadata')); await flush();
  assert.equal(h.video.paused, true, 'metadata must not restart a hidden decoder');
  h.w.dispatchEvent(new h.w.CustomEvent('native-app-state', { detail: { active: true } }));
  await flush();
  assert.equal(h.video.paused, false);
  Object.defineProperty(h.video, 'readyState', { configurable: true, value: 2 });
  h.video.dispatchEvent(new h.w.Event('loadeddata')); await flush();
  assert.equal(h.video.currentTime, 24);
  assert.equal(h.video.paused, true);
  assert.equal(h.audio.paused, true);
  assert.ok(!h.calls.some(([name, value]) => name === 'command' && value.action === 'play'));
  await h.audio.release();
  h.video.dispatchEvent(new h.w.Event('loadedmetadata'));
  h.video.dispatchEvent(new h.w.Event('loadeddata')); await flush();
  assert.equal(h.video.paused, true, 'late frame events must not revive a released source');
});

test('video frames stay muted and background WebKit pauses never stop the native sound', async (t) => {
  const h = harness(t, {}, { video: true }); await h.attach(); await flush();
  await h.audio.play(); await flush();
  assert.equal(h.video.muted, true); assert.equal(h.video.paused, false);
  h.audio.currentTime = 12; h.audio.playbackRate = 1.5; await flush(); await flush();
  assert.equal(h.video.currentTime, 12); assert.equal(h.video.playbackRate, 1.5);
  Object.defineProperty(h.w.document, 'hidden', { configurable: true, value: true });
  h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
  assert.equal(h.video.paused, true); assert.equal(h.audio.paused, false);
  h.advance(10000); assert.equal(h.audio.currentTime, 27);
  assert.equal(h.calls.some(([name, value]) => name === 'command' && value.action === 'pause'), false);
  h.state().position = 38;
  Object.defineProperty(h.w.document, 'hidden', { configurable: true, value: false });
  h.w.document.dispatchEvent(new h.w.Event('visibilitychange')); await flush();
  assert.equal(h.video.currentTime, 38); assert.equal(h.video.paused, false);
  h.audio.pause(); await flush(); assert.equal(h.video.paused, true);
  h.audio.muted = true; await flush();
  assert.equal(h.calls.at(-1)[1].action, 'volume'); assert.equal(h.calls.at(-1)[1].muted, true);
  h.video.muted = false; h.video.dispatchEvent(new h.w.Event('volumechange'));
  assert.equal(h.video.muted, true);
});

test('native video captions follow AVPlayer; repeated close/open leaves sound and frame ownership intact', async (t) => {
  const h = harness(t, {}, { video: true }); await h.attach(); await flush(); await h.audio.play();
  const payloads = [];
  const pip = h.w.NativeAudioTest.setupNativeCaptionPip({ bridge: {
    open: async (value) => payloads.push(value), update: async () => {}, close: async () => {},
  }, media: h.audio, engine: { track: { sentences: [], sStart: [] } } });
  for (let i = 0; i < 3; i++) {
    await pip.open(); assert.equal(h.video.disablePictureInPicture, true);
    assert.equal(payloads.at(-1).nativeAudioSession, h.audio.nativeSession);
    await pip.close(); assert.equal(h.video.disablePictureInPicture, false);
    assert.equal(h.audio.paused, false); assert.equal(h.video.muted, true);
  }
  assert.equal(new Set(payloads.map((p) => p.session)).size, 3);
});

test('video PiP controls reach native audio but returning inline cannot pause it', async (t) => {
  const h = harness(t, {}, { video: true }); await h.attach(); await flush(); await h.audio.play(); await flush();
  h.video.webkitPresentationMode = 'picture-in-picture';
  h.video.dispatchEvent(new h.w.Event('webkitpresentationmodechanged'));
  Object.defineProperty(h.w.document, 'hidden', { configurable: true, value: true });
  h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
  assert.equal(h.video.paused, false);
  h.video.pause(); await flush(); assert.equal(h.audio.paused, true);
  await h.video.play(); await flush(); assert.equal(h.audio.paused, false);
  h.video.currentTime = 48; h.video.dispatchEvent(new h.w.Event('seeking')); await flush();
  assert.equal(h.audio.currentTime, 48);
  h.video.playbackRate = 2; h.video.dispatchEvent(new h.w.Event('ratechange')); await flush();
  assert.equal(h.audio.playbackRate, 2);
  h.video.webkitPresentationMode = 'inline';
  h.video.dispatchEvent(new h.w.Event('webkitpresentationmodechanged'));
  assert.equal(h.video.paused, true); assert.equal(h.audio.paused, false);
  await h.audio.release(); assert.equal(h.video.getAttribute('src'), null); assert.equal(h.audio.src, '');
});

test('resume waits for fresh native time and decoder latency does not cause repeated seeks', async (t) => {
  const h = harness(t, {}, { video: true }); await h.attach(); await h.audio.play(); await flush();
  const visibility = (hidden) => {
    Object.defineProperty(h.w.document, 'hidden', { configurable: true, value: hidden });
    h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
  };
  visibility(true); h.advance(30000);
  let resolveState;
  const readState = h.bridge.state;
  h.bridge.state = () => new Promise((resolve) => { resolveState = async () => resolve(await readState()); });
  h.state().position = 45;
  const before = h.seeks.length;
  visibility(false);
  assert.equal(h.seeks.length, before, 'do not seek to the old extrapolated 30s clock');
  assert.equal(h.video.paused, true);
  await resolveState(); await flush();
  assert.deepEqual(h.seeks.slice(before), [45]);
  assert.equal(h.video.paused, false);
  // Frames resume 300ms behind the native clock, at its 10Hz update cadence.
  for (let i = 1; i <= 40; i++) {
    h.advance(100); h.frame(45 + i / 10 - 0.3);
    h.emit({ position: 45 + i / 10 });
  }
  assert.equal(h.seeks.length, before + 1, 'small drift must not repeatedly reset the decoder');
  assert.ok(h.video.playbackRate > 1 && h.video.playbackRate <= 1.05);
  assert.equal(h.audio.playbackRate, 1, 'visual correction must not alter sound speed');
  h.frame(49);
  h.emit({ position: 49 });
  assert.equal(h.video.playbackRate, 1);
  // Explicit seeks still align immediately, even within the recovery cooldown.
  h.audio.currentTime = 70; await flush();
  assert.equal(h.video.currentTime, 70);
});

test('large visual drift has a seek cooldown and native loop jumps still align immediately', async (t) => {
  const h = harness(t, {}, { video: true }); await h.attach(); await h.audio.play(); await flush();
  h.advance(2000); h.frame(0); h.emit({ position: 10 }); await flush();
  const count = h.seeks.length;
  for (let i = 0; i < 10; i++) {
    h.advance(100); h.frame(0); h.emit({ position: 10 + i / 10 });
  }
  assert.equal(h.seeks.length, count);
  h.emit({ position: 3, seeking: true });
  h.emit({ position: 3, seeking: false }); await flush();
  assert.equal(h.video.currentTime, 3);
});

test('a foreground refresh completed after backgrounding again cannot restart frames', async (t) => {
  const h = harness(t, {}, { video: true }); await h.attach(); await h.audio.play(); await flush();
  const visibility = (hidden) => {
    Object.defineProperty(h.w.document, 'hidden', { configurable: true, value: hidden });
    h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
  };
  visibility(true);
  const readState = h.bridge.state;
  let finish;
  h.bridge.state = () => new Promise((resolve) => { finish = async () => resolve(await readState()); });
  visibility(false); visibility(true);
  await finish(); await flush();
  assert.equal(h.video.paused, true); assert.equal(h.audio.paused, false);
  h.bridge.state = readState; h.state().position = 25;
  visibility(false); await flush();
  assert.equal(h.video.currentTime, 25); assert.equal(h.video.paused, false);
});

test('a play promise suspended by WebKit does not block frames on the next foreground', async (t) => {
  const h = harness(t, {}, { video: true }); await h.attach();
  const play = h.video.play;
  let finish;
  h.video.play = () => new Promise((resolve) => { finish = resolve; });
  await h.audio.play();
  Object.defineProperty(h.w.document, 'hidden', { configurable: true, value: true });
  h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
  h.video.play = play;
  Object.defineProperty(h.w.document, 'hidden', { configurable: true, value: false });
  h.w.document.dispatchEvent(new h.w.Event('visibilitychange')); await flush();
  assert.equal(h.video.paused, false); assert.equal(h.audio.paused, false);
  finish(); await flush();
});

test('visual rate correction in system PiP never changes the native playback rate', async (t) => {
  const h = harness(t, {}, { video: true }); await h.attach(); await h.audio.play(); await flush();
  h.video.webkitPresentationMode = 'picture-in-picture';
  h.advance(2000); h.frame(1.7); h.emit({ position: 2 });
  assert.ok(h.video.playbackRate > 1);
  h.video.dispatchEvent(new h.w.Event('ratechange')); await flush();
  assert.equal(h.audio.playbackRate, 1);
  h.video.playbackRate = 1.5; h.video.dispatchEvent(new h.w.Event('ratechange')); await flush();
  assert.equal(h.audio.playbackRate, 1.5);
});

function mp4Fixture(packets, gap, reverse = false) {
  const atom = (type, ...parts) => {
    const body = Buffer.concat(parts), b = Buffer.alloc(body.length + 8);
    b.writeUInt32BE(b.length); b.write(type, 4); body.copy(b, 8); return b;
  };
  const words = (...values) => {
    const b = Buffer.alloc(values.length * 4); values.forEach((v, i) => b.writeUInt32BE(v, i * 4)); return b;
  };
  const ftyp = atom('ftyp', Buffer.from('isom0000'));
  const positions = [], parts = [];
  let at = ftyp.length + 8;
  for (const packet of packets) {
    positions.push(at); parts.push(packet, gap); at += packet.length + gap.length;
  }
  const sizes = packets.map(p => p.length);
  if (reverse) { positions.reverse(); sizes.reverse(); }
  const entry = Buffer.alloc(28); entry.writeUInt16BE(2, 16); entry.writeUInt32BE(48000 * 65536, 24);
  const audioTrack = atom('trak', atom('mdia', atom('mdhd', words(0, 0, 0, 48000, 1024)),
    atom('hdlr', words(0, 0), Buffer.from('soun')), atom('minf', atom('stbl',
      atom('stsd', words(0, 1), atom('mp4a', entry)), atom('stsz', words(0, 0, packets.length, ...sizes)),
      atom('stsc', words(0, 1, 1, 1, 1)), atom('stco', words(0, packets.length, ...positions))))));
  const videoTrack = atom('trak', atom('mdia', atom('hdlr', words(0, 0), Buffer.from('vide'))));
  const bytes = Buffer.concat([ftyp, atom('mdat', ...parts),
    atom('moov', atom('mvhd', Buffer.alloc(100)), videoTrack, audioTrack)]);
  return { bytes, fragmented: Buffer.concat([ftyp, atom('moof'), atom('mdat', packets[0])]) };
}

test('MP4 video transfers only its lossless audio track and unsupported remux falls back', async (t) => {
  const h = harness(t, {}, { video: true });
  h.w.LinguaNative = { platform: 'android' };
  const audioBytes = Buffer.from([7, 8, 9, 10]);
  const { bytes, fragmented } = mp4Fixture([audioBytes], Buffer.alloc(2 * 1024 * 1024));
  await h.audio.attach(new h.w.Blob([bytes], { type: 'video/mp4' }), { audio: { name: 'movie.mp4' } });
  const transferred = Buffer.concat(h.chunks);
  assert.ok(transferred.length < 1024, `${bytes.length} video bytes must not cross the bridge`);
  assert.equal(h.calls.find(([name]) => name === 'begin')[1].extension, 'm4a');
  assert.equal(transferred.includes(Buffer.from('vide')), false);
  assert.deepEqual(transferred.subarray(-4), audioBytes);
  h.chunks.length = 0;
  await h.audio.attach(new h.w.Blob([fragmented]), { audio: { name: 'fragmented.mp4' } });
  assert.deepEqual(Buffer.concat(h.chunks), fragmented);
  assert.equal(h.calls.filter(([name]) => name === 'begin').at(-1)[1].extension, 'mp4');
});

test('Android streams interleaved MP4 from bounded windows, preserving the original picture and M4A bytes', async t => {
  const h = harness(t, {}, { video: true });
  const packets = Array.from({ length: 2048 }, (_, i) => Buffer.alloc(600 + i % 7, i % 251));
  const { bytes } = mp4Fixture(packets, Buffer.alloc(2048, 255));
  const file = new h.w.File([bytes], 'lesson.mp4'), record = { audio: { name: file.name } };
  h.w.LinguaNative = { platform: 'ios' };
  await h.audio.attach(file, record);
  const expected = Buffer.concat(h.chunks);
  h.chunks.length = h.calls.length = 0;
  h.w.LinguaNative.platform = 'android';
  const reads = [], progress = [], slice = file.slice.bind(file);
  file.slice = (a, b) => { reads.push(b - a); return slice(a, b); };
  await h.audio.attach(file, record, (n, size) => progress.push([n, size]));
  const begin = h.calls.find(([key]) => key === 'begin')[1];
  assert.equal(begin.extension, 'm4a');
  assert.equal(begin.size, expected.length);
  assert.equal(begin.cacheKey, undefined);
  assert.equal(h.audio.sourceBlob, file);
  assert.equal(h.video.src, h.audio.mediaUrl);
  assert.deepEqual(Buffer.concat(h.chunks), expected);
  assert.ok(reads.length <= 8, `unexpected slice count ${reads.length}`);
  assert.ok(Math.max(...reads) <= 2 * 1024 * 1024);
  const block = 384 * 1024;
  assert.deepEqual(h.calls.filter(([key]) => key === 'append').map(([, v]) => v.offset), [0, block, 2 * block, 3 * block]);
  assert.deepEqual(progress, [block, 2 * block, 3 * block, expected.length].map(n => [n, expected.length]));
});

test('Android splits oversized MP4 chunks and follows the index across backward offsets', async t => {
  const h = harness(t, {}, { video: true });
  h.w.LinguaNative = { platform: 'android' };
  const packets = [Buffer.from([1, 2, 3]), Buffer.alloc(2 * 1024 * 1024 + 11, 7), Buffer.from([4, 5])];
  const { bytes } = mp4Fixture(packets, Buffer.alloc(1024), true);
  const input = new h.w.File([bytes], 'movie.mp4'), slice = input.slice.bind(input);
  input.slice = (a, b) => { assert.ok(b - a <= 2 * 1024 * 1024); return slice(a, b); };
  await h.audio.attach(input, { audio: { name: input.name } });
  const expected = Buffer.concat(packets.reverse());
  assert.deepEqual(Buffer.concat(h.chunks).subarray(-expected.length), expected);
});

for (const failure of ['pagehide', 'disk full', 'short read']) {
  test(`Android MP4 streaming stops and releases the partial session on ${failure}`, async t => {
    const h = harness(t, {}, { video: true });
    h.w.LinguaNative = { platform: 'android' };
    const { bytes } = mp4Fixture([Buffer.alloc(5 * 1024 * 1024)], Buffer.alloc(1024));
    const input = new h.w.File([bytes], 'movie.mp4'), slice = input.slice.bind(input);
    let reads = 0, writes = 0;
    input.slice = (a, b) => {
      if (b - a >= 1024 * 1024 && ++reads === 2 && failure === 'short read') return slice(a, b - 1);
      return slice(a, b);
    };
    h.bridge.append = async () => {
      writes++;
      if (failure === 'pagehide') h.w.dispatchEvent(new h.w.Event('pagehide'));
      if (failure === 'disk full') throw Error(failure);
    };
    await assert.rejects(h.audio.attach(input, { audio: { name: input.name } }),
      failure === 'disk full' ? /disk full/ : { name: failure === 'pagehide' ? 'AbortError' : 'NotReadableError' });
    assert.equal(reads, failure === 'short read' ? 2 : 1);
    assert.equal(writes, failure === 'short read' ? 5 : 1);
    assert.deepEqual(h.calls.map(([key]) => key), ['begin', 'release']);
    assert.equal(h.audio.src, '');
    assert.equal(h.video.hasAttribute('src'), false);
  });
}

test('iOS can restore a paused position before the first frame without playing from zero', async (t) => {
  const h = harness(t, {}, { video: true });
  h.w.LinguaNative = { platform: 'ios' };
  Object.defineProperty(h.video, 'readyState', { configurable: true, value: 1 });
  let starts = 0;
  h.video.addEventListener('play', () => starts++);
  await h.attach(); await flush();
  h.audio.currentTime = 42; await flush();
  Object.defineProperty(h.video, 'readyState', { configurable: true, value: 2 });
  h.video.dispatchEvent(new h.w.Event('loadeddata')); await flush();
  assert.deepEqual(h.seeks, [42]);
  assert.equal(starts, 0);
  assert.equal(h.audio.paused, true);
});

test('iOS paused inline seek never plays the silent video while decoding the target', async (t) => {
  const h = harness(t, {}, { video: true });
  await h.attach(); await flush();
  const { point, commands } = setupSeekBar(h);
  const play = h.video.play, starts = [];
  h.video.play = () => {
    starts.push({ nativePaused: h.audio.paused, videoSeeking: h.video.seeking, at: h.video.currentTime });
    return play();
  };
  await point('pointerdown', 5);
  await point('pointermove', 12);
  await point('pointerup', 28);
  assert.deepEqual(commands(), [['seek', 28]]);
  assert.equal(h.audio.paused, true);
  assert.equal(h.video.paused, true);
  assert.deepEqual(h.seeks, [28]);
  assert.deepEqual(starts, [], 'checking only the final paused flag misses play followed by pause');
});

test('iOS waiting and seeked from one native snapshot cause only one explicit visual alignment', async (t) => {
  const h = harness(t, {}, { video: true });
  await h.attach(); await h.audio.play(); await flush();
  const { point, commands } = setupSeekBar(h);
  const command = h.bridge.command;
  h.bridge.command = async (args) => {
    const state = await command(args);
    if (args.action === 'seek') state.seeking = h.state().seeking = true;
    return state;
  };
  await point('pointerdown', 10);
  await point('pointerup', 20);
  assert.deepEqual(commands(), [['seek', 20]]);
  assert.deepEqual(h.seeks, []);
  // AVPlayer finished positioning but is still waiting for output to start.
  h.emit({ position: 20, seeking: false, waiting: true });
  // Advance the native clock before the simulated WebKit seeked microtask runs.
  h.advance(150);
  h.emit({ position: 20.15, waiting: false });
  await flush();
  assert.equal(h.audio.paused, false);
  assert.equal(h.video.paused, false);
  assert.equal(h.seeks.length, 1, 'one release must not seek the video twice: ' + JSON.stringify(h.seeks));
  assert.ok(Math.abs(h.seeks[0] - 20.15) < 0.001, 'align after waiting to the latest native position: ' + h.seeks[0]);
});

// Model the compositor separately from the media clock. An HTML seek can
// finish without having delivered a frame for the screen yet.
async function inlineVideo(t, platform = 'ios') {
  const h = harness(t, {}, { video: true });
  const { w, video } = h;
  w.LinguaNative = { platform };
  w.document.body.append(video);
  await h.attach(); await flush();
  const paints = [], frames = new Map(), captures = [], starts = [];
  let id = 0;
  w.requestAnimationFrame = (fn) => paints.push(fn);
  w.HTMLCanvasElement.prototype.getContext = () => ({
    drawImage(source) { captures.push([source.currentTime, source.paused]); },
    getImageData() { return { data: [0, 0, 0, 255] }; },
  });
  video.requestVideoFrameCallback = (fn) => { frames.set(++id, fn); return id; };
  video.cancelVideoFrameCallback = (key) => frames.delete(key);
  const play = video.play;
  video.play = () => { starts.push([video.currentTime, video.seeking]); return play(); };
  return Object.assign(h, {
    captures, frames, starts,
    cover: () => w.document.querySelector('.video-seek-frame'),
    paint(count = 2) {
      for (let i = 0; i < count; i++) paints.splice(0).forEach((fn) => fn());
    },
    present(mediaTime) {
      for (const [key, fn] of [...frames]) { frames.delete(key); fn(0, { mediaTime }); }
    },
  });
}

test('inline iOS holds the paused picture until the new video frame is presented', async (t) => {
  const h = await inlineVideo(t);
  await h.audio.play(); await flush();
  h.frame(5); h.starts.length = 0;
  const { point } = setupSeekBar(h);
  await point('pointerdown', 5); await point('pointermove', 12); await point('pointercancel', 12);
  h.paint(5);
  assert.deepEqual(h.captures, []);
  assert.equal(h.video.paused, false);
  await point('pointerdown', 5); await point('pointerup', 30);
  h.paint();
  assert.deepEqual(h.captures, [[5, true]]);
  const cover = h.cover();
  assert.ok(cover);
  assert.ok(h.video.parentElement.classList.contains('has-video-seek-frame'),
    'the previous frame is composited before the decoder seek starts');
  assert.deepEqual(h.seeks, [], 'paint the cover before moving the decoder');
  await h.audio.play();
  assert.deepEqual(h.starts, [], 'a play gesture cannot bypass the hold');
  h.paint(3);
  assert.equal(h.video.seeking, true);
  assert.deepEqual(h.starts, []);
  await flush();
  assert.deepEqual(h.starts, [[30, false]]);
  h.present(5.6); h.paint();
  assert.equal(h.cover(), cover, 'seeked and a late old frame are insufficient');
  h.present(29.98); h.paint();
  assert.equal(h.cover(), null);
  assert.deepEqual(h.seeks, [30]);
  assert.equal(h.frames.size, 0);
});

test('iOS resume after a paused seek uses the latest native position under a cover', async (t) => {
  const h = await inlineVideo(t);
  h.audio.currentTime = 20; await flush(); h.paint(5);
  h.present(20); h.paint(3); await flush();
  const before = h.seeks.length;
  const command = h.bridge.command;
  h.bridge.command = async (args) => {
    const state = await command(args);
    if (args.action === 'play') state.waiting = h.state().waiting = true;
    return state;
  };
  await h.audio.play(); await flush();
  h.emit({ position: 20.18, waiting: false, paused: false });
  assert.equal(h.seeks.length, before + 1);
  assert.ok(Math.abs(h.seeks.at(-1) - 20.18) < 0.001);
  assert.ok(h.cover(), 'resume alignment keeps the parked frame above the decoder');
  await flush(); h.present(20.18); h.paint(3);
  assert.equal(h.cover(), null);
  assert.equal(h.video.currentTime, 20.18);
});

test('iOS skips empty snapshots and unreadable canvases but keeps a real black frame', async (t) => {
  const h = await inlineVideo(t);
  let alpha = 0;
  h.w.HTMLCanvasElement.prototype.getContext = () => ({
    drawImage() {},
    getImageData() {
      if (alpha === null) throw new h.w.DOMException('Readback blocked', 'SecurityError');
      return { data: [0, 0, 0, alpha] };
    },
  });
  for (const [target, opacity] of [[10, 0], [20, null], [30, 255]]) {
    alpha = opacity;
    h.audio.currentTime = target; await flush(); h.paint();
    assert.equal(!!h.cover(), opacity === 255);
    h.paint(3); await flush(); h.present(target); h.paint();
    assert.equal(h.cover(), null);
    assert.equal(h.video.currentTime, target);
    assert.equal(h.video.paused, true);
  }
  assert.deepEqual(h.seeks, [10, 20, 30]);
  assert.deepEqual(h.starts, []);
});

test('rapid iOS seeks reuse the original picture and ignore obsolete callbacks and paints', async (t) => {
  const h = await inlineVideo(t);
  h.audio.currentTime = 10; await flush();
  h.paint();
  h.audio.currentTime = 20; await flush();
  h.paint(3); await flush();
  const cover = h.cover(), [late] = h.frames.values();
  assert.ok(cover);
  h.audio.currentTime = 30; await flush();
  late(0, { mediaTime: 20 }); h.paint();
  assert.equal(h.cover(), cover);
  h.present(30);
  h.audio.currentTime = 40; await flush();
  h.paint();
  assert.equal(h.cover(), cover, 'an older reveal cannot uncover a newer seek');
  assert.deepEqual(h.captures, [[0, true]]);
  h.present(40); h.paint();
  assert.equal(h.cover(), null);
  assert.deepEqual(h.seeks, [20, 30, 40]);
  // The last paused frame was confirmed. Protect the next pair of seeks
  // even if the second release comes during the first WebKit seek.
  h.audio.currentTime = 50; await flush(); h.paint(5);
  h.audio.currentTime = 60; await flush();
  assert.deepEqual(h.captures, [[0, true], [40, true]]);
  h.present(50); h.paint();
  assert.ok(h.cover());
  h.present(60); h.paint();
  assert.equal(h.cover(), null);
  assert.equal(h.video.currentTime, 60);
  assert.deepEqual(h.starts, []);
});

test('a later iOS target can replace a slow visual seek before its seeked event', async (t) => {
  const h = await inlineVideo(t);
  h.audio.currentTime = 10; await flush(); h.paint(5);
  const cover = h.cover();
  assert.equal(h.video.seeking, true);
  h.audio.currentTime = 30;
  // Deliver the new AVPlayer position before WebKit completes the old one.
  h.emit({ position: 30, seeking: false, revision: h.audio._revision });
  assert.deepEqual(h.seeks, [10, 30], 'do not wait behind an obsolete seek');
  h.present(10); h.paint();
  assert.equal(h.cover(), cover);
  await flush(); h.present(30); h.paint();
  assert.equal(h.cover(), null);
  assert.deepEqual(h.seeks, [10, 30]);
  assert.deepEqual(h.starts, []);
});

test('a missing paused frame callback cannot strand the cover or expose a stale snapshot', async (t) => {
  const h = await inlineVideo(t);
  let timeout;
  h.w.setTimeout = (fn) => { timeout = fn; return 1; };
  h.audio.currentTime = 20; await flush(); h.paint(5);
  assert.equal(timeout, undefined, 'never start the fallback before seeked');
  await flush();
  assert.ok(h.cover());
  timeout(); h.paint();
  assert.equal(h.cover(), null);
  assert.equal(h.frames.size, 0);
  h.audio.currentTime = 30; await flush(); h.paint();
  h.audio.currentTime = 40; await flush(); h.paint(3); await flush();
  assert.deepEqual(h.seeks, [20, 40]);
  assert.equal(h.captures.length, 1, 'drawImage may still return the pre-seek frame');
  h.present(40); h.paint();
  assert.deepEqual(h.starts, []);
});

test('iOS disables redundant WebKit audio tracks once available and leaves AVPlayer volume alone', async (t) => {
  for (const platform of ['ios', 'android']) {
    const h = await inlineVideo(t, platform);
    const tracks = [];
    Object.defineProperty(h.video, 'audioTracks', { value: tracks });
    h.video.dispatchEvent(new h.w.Event('loadedmetadata'));
    tracks.push({ enabled: true }, { enabled: false }, { enabled: true });
    h.video.dispatchEvent(new h.w.Event('loadeddata'));
    assert.deepEqual(tracks.map((track) => track.enabled), [platform !== 'ios', false, platform !== 'ios']);
    assert.equal(h.video.muted, true);
    assert.equal(h.audio.muted, false);
    assert.equal(h.audio.volume, 1);
  }
});

test('inline iOS waits for native playback instead of starting, pausing and restarting the decoder', async (t) => {
  const h = await inlineVideo(t);
  const command = h.bridge.command;
  h.bridge.command = async (args) => {
    const state = await command(args);
    if (args.action === 'play') state.waiting = h.state().waiting = true;
    return state;
  };
  await h.audio.play(); await flush();
  assert.deepEqual(h.starts, []);
  h.emit({ waiting: false, position: 0.05 });
  assert.deepEqual(h.starts, [[0, false]]);
  h.audio.pause(); await flush();
  await h.audio.play(); await flush();
  h.audio.pause(); await flush();
  h.emit({ waiting: false });
  assert.equal(h.video.paused, true);
  assert.equal(h.starts.length, 1, 'a pause during startup cancels the pending resume');
});

test('inline iOS ignores transient drift while a newly positioned decoder starts', async (t) => {
  const h = await inlineVideo(t);
  await h.audio.play(); await flush();
  h.audio.currentTime = 20; await flush(); h.paint(5); await flush();
  h.present(20); h.paint();
  h.advance(100); h.emit({ position: 20.18 });
  assert.equal(h.video.playbackRate, 1, 'the first update can arrive before the video clock advances');
  h.advance(1600); h.frame(21.6); h.emit({ position: 21.7 });
  assert.equal(h.video.playbackRate, 1, 'do not flush the decoder for a small startup offset');
  h.frame(22); h.emit({ position: 22.3 });
  assert.ok(h.video.playbackRate > 1 && h.video.playbackRate <= 1.05);
  assert.deepEqual(h.seeks, [20]);
});

test('iOS corrects drift without continually resetting the decoder rate', async (t) => {
  const h = await inlineVideo(t);
  await h.audio.play(); await flush();
  h.frame(1); h.emit({ position: 1.3 });
  const rate = h.video.playbackRate;
  assert.ok(rate > 1 && rate <= 1.05);
  for (const delta of [0.25, 0.21, 0.12, 0.06]) {
    h.frame(1.3 - delta); h.emit({ position: 1.3 });
    assert.equal(h.video.playbackRate, rate);
    assert.equal(h.audio.playbackRate, 1);
  }
  h.frame(1.31); h.emit({ position: 1.3 });
  assert.equal(h.video.playbackRate, 1);
  h.frame(1.45); h.emit({ position: 1.3 });
  assert.ok(h.video.playbackRate < 1 && h.video.playbackRate >= 0.95);
  assert.deepEqual(h.seeks, []);
});

test('iOS leaves the visual rate alone at pause and applies the latest rate on resume', async (t) => {
  const h = await inlineVideo(t);
  await h.audio.play(); await flush();
  h.frame(1); h.emit({ position: 1.3 });
  const corrected = h.video.playbackRate;
  assert.ok(corrected > 1);
  h.audio.pause(); await flush();
  assert.equal(h.video.playbackRate, corrected);
  h.audio.currentTime = 20; h.audio.playbackRate = 1.5; await flush();
  h.paint(5); await flush(); h.present(20); h.paint();
  assert.equal(h.video.playbackRate, corrected, 'a rate write can disturb the parked picture');
  await h.audio.play(); await flush();
  assert.equal(h.video.playbackRate, 1.5);
  assert.equal(h.audio.playbackRate, 1.5);
});

test('Android times each visual seek from the write, before queued seeking events', async (t) => {
  const h = harness(t, {}, { video: true, deferSeek: true });
  h.w.LinguaNative = { platform: 'android' };
  await h.attach(); await flush();
  let reloads = 0;
  h.video.load = () => reloads++;
  for (const position of [16, 4]) {
    h.advance(3200);
    h.audio.currentTime = position; await flush();
    h.advance(9); h.emit({ position });
    assert.equal(reloads, 0);
    h.video.dispatchEvent(new h.w.Event('seeking'));
    h.finishSeek();
    assert.equal(h.video.currentTime, position);
  }
  assert.deepEqual(h.seeks, [16, 4]);
  assert.equal(h.audio.paused, true);
});

test('Android recovers a genuinely stuck visual seek with a cooldown and leaves sound alone', async (t) => {
  const h = harness(t, {}, { video: true, deferSeek: true });
  h.w.LinguaNative = { platform: 'android' };
  await h.attach(); await flush();
  let reloads = 0, timer;
  h.w.setTimeout = (run, delay) => (timer = { run, delay });
  h.w.clearTimeout = id => { if (id === timer) timer = null; };
  h.video.load = () => reloads++;
  h.audio.currentTime = 12; await flush();
  assert.equal(timer.delay, 2500);
  h.advance(300); h.video.dispatchEvent(new h.w.Event('seeking'));
  h.advance(2180); h.emit({ position: 12 });
  assert.equal(reloads, 0);
  h.advance(20); timer.run(); // No more native timeupdates while paused.
  assert.equal(reloads, 1);
  h.finishSeek();
  h.audio.currentTime = 20; await flush();
  assert.equal(timer.delay, 10000);
  h.advance(3000); h.emit({ position: 20 });
  assert.equal(reloads, 1);
  h.advance(7100); h.emit({ position: 20 });
  assert.equal(reloads, 2);
  assert.equal(timer, null);
  assert.equal(h.audio.currentTime, 20);
  assert.equal(h.audio.paused, true);
  assert.equal(h.calls.filter(([name]) => name === 'begin').length, 1);
  h.finishSeek();
  h.audio.currentTime = 25; await flush();
  h.finishSeek();
  assert.equal(timer, null, 'a completed seek retires the timeout');
});

test('a connected Android video still decodes during a paused seek without an inline cover', async (t) => {
  const h = await inlineVideo(t, 'android');
  h.audio.currentTime = 30; await flush(); h.paint(6);
  assert.deepEqual(h.captures, []);
  assert.deepEqual(h.starts, [[30, true]]);
  assert.equal(h.video.paused, true);
  assert.equal(h.audio.paused, true);
});

test('inline seek handles a frame before seeked, a missing callback API and failed capture', async (t) => {
  const h = await inlineVideo(t);
  h.audio.currentTime = 12; await flush(); h.paint(5);
  h.present(12); h.paint();
  assert.ok(h.cover(), 'still seeking even though the target frame has arrived');
  await flush(); h.paint();
  assert.equal(h.cover(), null);
  await h.audio.play(); await flush();
  h.video.requestVideoFrameCallback = undefined;
  h.audio.currentTime = 24; await flush(); h.paint(5);
  assert.ok(h.cover());
  h.audio.pause(); await flush(); h.paint();
  assert.equal(h.cover(), null);
  assert.equal(h.video.paused, true);
  await h.audio.play(); await flush();
  h.w.HTMLCanvasElement.prototype.getContext = () => { throw Error('No canvas'); };
  h.audio.currentTime = 36; await flush(); h.paint(5); await flush();
  assert.deepEqual(h.seeks, [12, 24, 36]);
  assert.equal(h.video.paused, false);
  assert.equal(h.cover(), null);
});

test('video PiP, background, errors, source change and release retire inline frame work', async (t) => {
  const h = await inlineVideo(t);
  const active = (value) => h.w.dispatchEvent(new h.w.CustomEvent('native-app-state', { detail: { active: value } }));
  const pip = (mode) => {
    h.video.webkitPresentationMode = mode;
    h.video.dispatchEvent(new h.w.Event('webkitpresentationmodechanged'));
  };
  await h.audio.play(); await flush();
  h.audio.currentTime = 10; await flush(); h.paint();
  assert.ok(h.cover());
  pip('picture-in-picture'); await flush();
  assert.equal(h.cover(), null);
  h.audio.currentTime = 20; await flush(); h.paint(5);
  assert.equal(h.captures.length, 1);
  pip('inline');
  h.audio.currentTime = 30; await flush(); h.paint(5); await flush();
  assert.ok(h.cover());
  active(false);
  assert.equal(h.cover(), null);
  assert.equal(h.frames.size, 0);
  active(true); await flush();
  h.audio.currentTime = 40; await flush(); h.paint();
  assert.ok(h.cover());
  h.video.dispatchEvent(new h.w.Event('error'));
  assert.equal(h.cover(), null);
  h.audio.currentTime = 50; await flush(); h.paint();
  assert.ok(h.cover());
  await h.attach(); h.paint(6);
  assert.equal(h.cover(), null);
  await h.audio.play(); await flush();
  h.audio.currentTime = 60; await flush(); h.paint(5); await flush();
  assert.ok(h.cover());
  await h.audio.release(); h.paint(6);
  assert.equal(h.frames.size, 0);
  assert.equal(h.cover(), null);
  assert.equal(h.video.paused, true);
});

test('a disconnected iOS first frame reopens only the cached picture, once and only in foreground', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const situation of ['lost', 'late-loss', 'background', 'healthy', 'loaded', 'released']) {
    const h = harness(t, {}, { video: true });
    const { w, audio, video, calls } = h;
    w.LinguaNative = { platform: 'ios', convertFileSrc: path => 'capacitor://localhost' + path };
    Object.defineProperty(video, 'readyState', { configurable: true, value: 0 });
    const visibility = hidden => {
      Object.defineProperty(w.document, 'hidden', { configurable: true, value: hidden });
      w.document.dispatchEvent(new w.Event('visibilitychange'));
    };
    let loads = 0;
    video.load = () => loads++;
    const begin = h.bridge.begin;
    h.bridge.begin = async options => { await begin(options); return { hit: true }; };
    await audio.attach({ cacheKey: 'hit', size: 3, chunks() { assert.fail('read on hit'); } },
      { id: 'lesson', audio: { name: 'lesson.mp4' } });
    audio.currentTime = 19;
    await flush();
    if (situation === 'background') visibility(true);
    if (situation === 'loaded') video.dispatchEvent(new w.Event('loadeddata'));
    if (situation === 'released') await audio.release();
    const previous = loads, session = audio.src;
    if (situation !== 'healthy' && situation !== 'late-loss') w.sessionStorage.clear();
    t.mock.timers.tick(1999);
    assert.equal(loads, previous);
    if (situation === 'late-loss') {
      w.sessionStorage.clear();
      t.mock.timers.tick(2000);
    }
    if (situation === 'background') {
      t.mock.timers.tick(60000);
      assert.equal(loads, previous);
      visibility(false);
      await flush();
    }
    t.mock.timers.tick(10000);
    const retried = situation === 'lost' || situation === 'late-loss' || situation === 'background';
    assert.equal(loads, previous + Number(retried), situation);
    assert.equal(audio.src, session);
    assert.equal(calls.filter(([name]) => name === 'begin').length, 1);
    if (retried) {
      Object.defineProperty(video, 'readyState', { configurable: true, value: 4 });
      video.dispatchEvent(new w.Event('loadeddata'));
      await flush();
      assert.equal(video.currentTime, 19);
      assert.equal(audio.currentTime, 19);
      assert.equal(audio.paused, true);
    }
  }
});

test('a cache hit reads no bytes, then a history restore rechecks the source and rebuilds on a miss', async (t) => {
  const next = { cacheKey: 'new', size: 3, async *chunks() { yield new Uint8Array([2, 3, 4]); } };
  const h = harness(t, {}, { video: true, reloadSource: async () => next });
  h.w.LinguaNative = { convertFileSrc: (url) => 'capacitor://localhost' + url };
  const begin = h.bridge.begin;
  h.bridge.begin = async (options) => { await begin(options); return { hit: options.cacheKey === 'old' }; };
  let events = 0;
  h.audio.addEventListener('loadedmetadata', () => events++);
  await h.audio.attach({ cacheKey: 'old', size: 3, chunks() { assert.fail('read on hit'); } },
    { id: 'lesson', audio: { name: 'lesson.mp4' } });
  assert.equal(h.chunks.length, 0);
  assert.equal(events, 1);
  h.audio.currentTime = 42; h.audio.playbackRate = 1.5;
  await flush();
  h.w.dispatchEvent(new h.w.PageTransitionEvent('pagehide', { persisted: true }));
  assert.equal(h.audio.mediaUrl, '');
  h.w.dispatchEvent(new h.w.PageTransitionEvent('pageshow', { persisted: true }));
  for (let i = 0; i < 30 && !h.audio.readyState; i++) await flush();
  await flush();
  assert.equal(events, 2);
  assert.equal(h.audio.currentTime, 42);
  assert.equal(h.audio.playbackRate, 1.5);
  assert.deepEqual([...Buffer.concat(h.chunks)], [2, 3, 4]);
  assert.deepEqual(h.calls.filter(([name]) => name === 'begin').map(([, v]) => v.cacheKey), ['old', 'new']);
});

for (const [hit, badOriginal, staleRead = 0] of [
  [true, false], [true, true], [false, true],
  [true, false, 1], [true, false, 2], // snapshot expires before or after the bad cache hit
]) {
  test(`history rebuilds only an undecodable cache hit once (hit=${hit}, badOriginal=${badOriginal}, staleRead=${staleRead})`, async (t) => {
    const source = { cacheKey: 'unchanged', size: 3, async *chunks() { yield new Uint8Array([1, 2, 3]); } };
    let reads = 0;
    const h = harness(t, {}, { video: true, reloadSource: async () => {
      if (++reads === staleRead) throw new DOMException('stale', 'NotReadableError');
      return source;
    } });
    h.w.LinguaNative = { platform: 'ios', convertFileSrc: path => 'capacitor://localhost' + path };
    const { begin, prepare } = h.bridge;
    h.bridge.begin = async options => { await begin(options); return { hit: true }; };
    await h.audio.attach(source, { id: 'lesson', audio: { name: 'lesson.mp4' } });
    h.audio.currentTime = 22;
    await flush();
    h.w.dispatchEvent(new h.w.PageTransitionEvent('pagehide', { persisted: true }));
    const sessions = [], errors = [];
    h.audio.addEventListener('error', () => errors.push(h.audio.error.code));
    h.bridge.begin = async options => {
      sessions.push(options.session);
      await begin(options);
      // Swift evicts a corrupt copy before rejecting prepare.
      return { hit: hit && sessions.length === 1 };
    };
    h.bridge.prepare = async options => {
      if (sessions.length === 1 || badOriginal) throw Object.assign(Error('decode'), { code: 'AUDIO_DECODE' });
      return prepare(options);
    };
    h.w.dispatchEvent(new h.w.PageTransitionEvent('pageshow', { persisted: true }));
    for (let n = 0; n < 60; n++) await flush();
    assert.equal(reads, staleRead ? 3 : sessions.length);
    assert.equal(sessions.length, hit ? 2 : 1);
    assert.equal(new Set(sessions).size, sessions.length);
    assert.deepEqual([...Buffer.concat(h.chunks)], [1, 2, 3]);
    assert.deepEqual(errors, badOriginal ? ['AUDIO_DECODE'] : []);
    assert.equal(h.audio.currentTime, 22);
    assert.equal(h.audio.readyState, badOriginal ? 0 : 4);
  });
}

test('a failed cache upload releases the session without publishing a partial source or reading ahead unboundedly', async (t) => {
  const h = harness(t, { async append() { throw new Error('disk full'); } }, { video: true });
  let reads = 0;
  const source = { cacheKey: 'video', size: 10, async *chunks() {
    for (let i = 0; i < 10; i++) { reads++; yield new Uint8Array([i]); }
  } };
  await assert.rejects(h.audio.attach(source, { id: 'lesson' }), /disk full/);
  assert.equal(reads, 2);
  assert.deepEqual(h.calls.map(([name]) => name), ['begin', 'release']);
  assert.equal(h.video.hasAttribute('src'), false);
  assert.equal(h.audio.src, '');
  assert.equal(h.audio.sourceBlob, null);
});

test('cancelled cache writes cannot publish or report progress to a replacement session', async (t) => {
  const h = harness(t, {}, { video: true });
  const append = h.bridge.append;
  let unblock, progress = 0;
  h.bridge.append = () => new Promise((resolve) => { unblock = resolve; });
  const source = { cacheKey: 'video', size: 3, async *chunks() { yield new Uint8Array([1, 2, 3]); } };
  const loading = h.audio.attach(source, { id: 'lesson' }, () => progress++);
  while (!unblock) await flush();
  h.bridge.append = append;
  await h.attach();
  const session = h.audio.src;
  unblock();
  await assert.rejects(loading, { name: 'AbortError', code: 'AUDIO_STALE' });
  assert.equal(h.audio.src, session);
  assert.equal(h.audio.readyState, 4);
  assert.equal(progress, 0);
  assert.equal(h.calls.filter(([name]) => name === 'prepare').length, 1);
});
