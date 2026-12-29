import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { createFakeIndexedDB } from './idb_fake.mjs';

const html = await readFile(new URL('../web/player.html', import.meta.url), 'utf8');
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../web/js/main.js', import.meta.url))],
  bundle: true, write: false, format: 'iife', define: { 'location.reload': 'window.requestReload' },
});
const lost = () => new DOMException('Connection to Indexed Database server lost.', 'UnknownError');
const settle = async () => { for (let i = 0; i < 60; i++) await new Promise((r) => setImmediate(r)); };

// Run the real player, storage, FileReader and native adapter. Only the OS bridge
// and the backing IDB service are simulated. IDB returns cross-window buffers.
async function player(t, {
  readError, missing, disconnected, fresh, native = true, platform = 'ios', loseAppend, holdData, video, favoriteAt, abortAudio,
} = {}) {
  const { window: w } = new JSDOM(html, { url: 'https://localhost/player.html?track=lesson&debug',
    runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => { w.dispatchEvent(new w.PageTransitionEvent('pagehide')); w.close(); });
  const db = createFakeIndexedDB(), calls = [], seeks = [], messages = [], failures = [];
  const find = selector => w.document.querySelector(selector);
  w.console.error = (...args) => failures.push(args);
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  w.ResizeObserver = class { observe() {} };
  w.HTMLCanvasElement.prototype.getContext = () => ({ measureText: text => ({ width: text.length * 8 }) });
  w.HTMLMediaElement.prototype.load = w.HTMLMediaElement.prototype.pause = () => {};
  w.URL.createObjectURL = () => 'blob:lesson';
  w.URL.revokeObjectURL = () => {};
  w.requestReload = () => calls.push('reload');
  w.localStorage.setItem('linguatrack.track.lesson', JSON.stringify({ tr: 0 }));
  const track = { id: 'lesson', title: 'Lesson', position: 8.9, duration: 60,
    audio: { name: 'lesson.wav', size: 3, type: 'audio/wav' } };
  if (video) track.audio = { name: 'lesson.mp4', size: 3, type: 'video/mp4' };
  if (favoriteAt != null) {
    w.history.replaceState(null, '', '?track=lesson&debug&favorite=entry');
    const favorite = { id: 'entry', track: 'lesson', kind: 'sentence', context: 'Lesson',
      sentence: 0, word: -1, start: favoriteAt };
    db.data.set('favorites', new Map([['entry', { v: favorite }]]));
  }
  db.data.set('tracks', new Map([['lesson', { v: track }]]));
  db.data.set('data', new Map([['lesson', { v: { id: 'lesson', language: 'en', audio: { duration: 60 },
    sentences: [{ start: favoriteAt ?? 0, end: 20, text: 'Lesson', words: [{ text: 'Lesson' }] }] } }]]));
  if (!missing) {
    db.data.set('audio', new Map([['lesson', { v: { storage: 'chunks-v1', prefix: 'p', count: 1, size: 3 } }]]));
    db.data.set('audioChunks', new Map([['p|0', { v: new Uint8Array([1, 2, 3]).buffer }]]));
  }
  w.indexedDB = db;
  if (disconnected) db.openError = lost();
  if (fresh) Object.defineProperty(w.HTMLIFrameElement.prototype, 'contentWindow', {
    get: () => ({ indexedDB: fresh(db) }),
  });
  db.holdRequest = (tx, request) => {
    if (tx.names.includes('audioChunks')) calls.push('source');
    if (tx.names.includes('audio') && abortAudio?.()) {
      request.error = new w.DOMException('The operation was aborted.', 'AbortError');
    }
    return holdData && tx.names.includes('data');
  };
  const original = w.FileReader.prototype.readAsDataURL;
  let reads = 0;
  w.FileReader.prototype.readAsDataURL = function (blob) {
    const error = readError?.(++reads, db, w);
    if (error === 'pending') return;
    if (!error) return original.call(this, blob);
    Object.defineProperty(this, 'error', { value: error });
    queueMicrotask(() => this.dispatchEvent(new w.Event('error')));
  };
  let state;
  if (native) w.LinguaNative = { platform, nativeVideoAudio: video, async markReady() {}, audioPlayer: {
    async begin({ session }) {
      calls.push('begin');
      state = { session, serial: 1, position: 0, duration: 60, rate: 1, paused: true, ready: true, revision: 0 };
    },
    async append() {
      calls.push('append');
      if (loseAppend) {
        loseAppend = false;
        w.dispatchEvent(new w.PageTransitionEvent('pagehide', { persisted: true }));
        return new Promise(() => {}); // Capacitor dropped this callback at navigation.
      }
    },
    async prepare() { calls.push('prepare'); return state; },
    async command({ action, revision, position, rate }) {
      if (action === 'seek') seeks.push(position);
      return state = { ...state, revision, serial: state.serial + 1, position: position ?? state.position, rate: rate ?? state.rate };
    },
    async release() { calls.push('release'); },
  } };
  const box = find('#readerState');
  for (const node of [box, find('#toast')]) new w.MutationObserver(() => {
    if (!node.hidden && node.textContent) messages.push(node.textContent);
  }).observe(node, { childList: true, subtree: true, attributes: true });
  w.eval(outputFiles[0].text);
  await settle();
  return { w, db, calls, seeks, messages, failures, find, box, media: w.LT.engine.audio,
    releaseData() {
      holdData = false;
      for (const tx of db.transactions) if (tx.names.includes('data')) tx.release();
    },
    visit: (type) => w.dispatchEvent(new w.PageTransitionEvent(type, { persisted: true })) };
}

for (const name of ['NotReadableError', 'NotFoundError']) {
  test(`${name} during a native upload silently reopens the source and preserves the lesson`, async (t) => {
    const h = await player(t, { readError: n => n === 1 && new DOMException('stale', name) });
    assert.deepEqual(h.calls, ['source', 'begin', 'release', 'source', 'begin', 'append', 'prepare']);
    assert.equal(h.media.currentTime, 8.9);
    assert.equal(h.w.LT.track.S, 1);
    assert.equal(h.find('#btnPlay').disabled, false);
    assert.equal(h.find('#btnFiles').hidden, true);
    assert.equal(h.box.hidden, true);
    assert.doesNotMatch(h.messages.join(''), /失败|重试|选择|补充|断开/);
    assert.deepEqual(h.failures, []);
  });
}

test('a simultaneous file and database failure reconnects silently and writes progress to the original library', async (t) => {
  const h = await player(t, {
    readError(n, db) {
      if (n !== 1) return;
      db.dropConnections();
      db.openError = lost();
      return new DOMException('stale', 'NotFoundError');
    },
    fresh(db) {
      db.openError = null;
      return db;
    },
  });
  assert.equal(h.w.document.querySelectorAll('iframe').length, 1);
  assert.equal(h.media.currentTime, 8.9);
  assert.equal(h.w.LT.track.sentences[0].text, 'Lesson');
  h.media.currentTime = 17;
  await settle();
  h.media.dispatchEvent(new h.w.Event('pause'));
  await settle();
  assert.equal(h.db.data.get('tracks').get('lesson').v.position, 17);
  assert.equal(h.db.data.get('audioChunks').size, 1);
  assert.doesNotMatch(h.messages.join(''), /失败|重试|选择|补充|断开/);
  assert.deepEqual(h.failures, []);
});

test('history restoration retries the native transfer without losing the saved clock, rate, loop or pause', async (t) => {
  const h = await player(t, { readError: n => n === 2 && new DOMException('stale', 'NotReadableError') });
  h.media.currentTime = 22;
  h.media.playbackRate = 1.5;
  h.w.LT.engine.setRepeat(2);
  await settle();
  h.visit('pagehide');
  h.visit('pageshow');
  await settle();
  assert.equal(h.media.currentTime, 22);
  assert.equal(h.media.playbackRate, 1.5);
  assert.equal(h.media.paused, true);
  assert.equal(h.media._loop.all, true);
  assert.equal(h.w.LT.track.audioUrl, h.media.src);
  assert.equal(h.calls.filter(c => c === 'begin').length, 3);
  assert.deepEqual(h.failures, []);
  assert.doesNotMatch(h.messages.join(''), /失败|重试|选择|补充|断开/);
});

for (const legacy of [false, true]) {
  for (const refresh of [false, true]) {
    test(`Android stop preserves the native clock through a rejected seek and history (legacy=${legacy}, refresh=${refresh})`, async (t) => {
      const h = await player(t, { platform: 'android', video: true });
      const { media, w, db } = h;
      const position = 10.7;
      const stopped = { session: media.src, revision: 0, serial: 25, paused: true,
        seeking: false, position, duration: 60, rate: 1 };
      // Legacy shells only send pause. New bridges can also recover a missed pause
      // from the final snapshot, even when a newer command is already queued.
      if (legacy) w.dispatchEvent(new w.CustomEvent('native-audio-state', { detail: {
        ...stopped, revision: 20, event: 'pause', ready: true,
      } }));
      const bridge = w.LinguaNative.audioPlayer;
      const reject = async () => {
        if (legacy) throw Error('媒体尚未准备好');
        const state = { ...stopped, event: 'error', code: 'AUDIO_STALE', ready: false };
        throw Object.assign(Error('媒体会话已结束'), { code: state.code, data: { state } });
      };
      const command = bridge.command;
      bridge.command = bridge.state = reject;
      if (refresh) {
        await media.refresh();
        assert.equal(media.readyState, 0);
      }
      media.currentTime = 24;
      await settle();
      assert.equal(media.error?.code, 'AUDIO_STALE');
      assert.equal(media.readyState, 0);
      assert.equal(media.seeking, false);
      assert.equal(media.currentTime, position);
      assert.equal(db.data.get('tracks').get('lesson').v.position, position);
      h.visit('pagehide');
      assert.equal(JSON.parse(w.localStorage.getItem('linguatrack.positions.v1')).lesson.position, position);
      bridge.command = command;
      h.visit('pageshow');
      await settle();
      assert.equal(media.currentTime, position);
      assert.equal(media.error, null);
    });
  }
}

test('a temporary Android readiness error does not retire the session or block a confirmed seek', async (t) => {
  const h = await player(t, { platform: 'android' });
  const { media, w, db } = h;
  w.LinguaNative.audioPlayer.state = async () => {
    throw Object.assign(Error('媒体尚未准备好'), { code: 'AUDIO_NOT_READY' });
  };
  await media.refresh();
  assert.equal(media.error, null);
  media.currentTime = 24;
  await settle();
  assert.equal(media.seeking, false);
  h.visit('pagehide');
  assert.equal(JSON.parse(w.localStorage.getItem('linguatrack.positions.v1')).lesson.position, 24);
  h.visit('pageshow'); // Persisted pages suspend database transactions until resume.
  await settle();
  assert.equal(media.currentTime, 24);
  assert.equal(db.data.get('tracks').get('lesson').v.position, 24);
});

test('background and pagehide during queued Android seeks only persist the last confirmed time', async (t) => {
  const h = await player(t, { platform: 'android' });
  const { media, w, db } = h;
  media.currentTime = 11;
  await settle();
  const bridge = w.LinguaNative.audioPlayer, command = bridge.command;
  let rejectSeek;
  bridge.command = () => new Promise((_, reject) => { rejectSeek = reject; });
  media.currentTime = 20;
  media.currentTime = 24;
  await settle();
  assert.equal(media.currentTime, 24);
  Object.defineProperty(w.document, 'hidden', { configurable: true, value: true });
  w.document.dispatchEvent(new w.Event('visibilitychange'));
  const staged = () => JSON.parse(w.localStorage.getItem('linguatrack.positions.v1')).lesson.position;
  assert.equal(staged(), 11);
  await settle();
  assert.equal(db.data.get('tracks').get('lesson').v.position, 11);
  h.visit('pagehide');
  assert.equal(staged(), 11);
  bridge.command = command;
  delete w.document.hidden;
  h.visit('pageshow');
  await settle();
  rejectSeek(Object.assign(Error('expired'), { code: 'AUDIO_STALE' }));
  await settle();
  assert.equal(media.currentTime, 11);
  assert.equal(media.error, null);
});

test('history after a media services reset reopens the last prepared session at the confirmed position', async (t) => {
  const h = await player(t, { video: true });
  const session = h.media.src;
  h.media.playbackRate = 1.5;
  h.w.LT.engine.setRepeat(2);
  await settle();
  h.w.dispatchEvent(new h.w.CustomEvent('native-audio-state', { detail: {
    session, event: 'error', code: 'AUDIO_RESET', position: 18, duration: 60,
    ready: false, paused: true, revision: 95, serial: 105, rate: 1.5,
  } }));
  await settle();
  assert.equal(h.media.error.code, 'AUDIO_RESET');
  h.visit('pagehide');
  h.visit('pageshow');
  await settle();
  assert.ok(h.media.src && h.media.src !== session);
  assert.equal(h.media.error, null);
  assert.equal(h.find('#btnPlay').disabled, false);
  assert.equal(h.media.currentTime, 18);
  assert.equal(h.media.playbackRate, 1.5);
  assert.equal(h.media._loop.all, true);
  assert.equal(h.media.paused, true);
  assert.equal(h.db.data.get('tracks').get('lesson').v.position, 18);
  assert.deepEqual(h.failures, []);
});

for (const native of [false, true]) {
  for (const restore of [false, true]) {
    test(`a current storage abort offers retry (native=${native}, restore=${restore})`, async (t) => {
      let abort = !restore;
      const h = await player(t, { native, abortAudio: () => abort });
      if (restore) {
        if (!native) h.media.dispatchEvent(new h.w.Event('loadedmetadata'));
        h.visit('pagehide');
        abort = true;
        h.visit('pageshow');
        await settle();
      }
      assert.match(h.box.textContent, /本地数据读取中断/);
      assert.equal(h.find('#btnFiles').hidden, true);
      assert.equal(h.failures.length, 1);
      assert.equal(h.failures[0][1].name, 'AbortError');
      assert.equal(h.db.data.get('tracks').get('lesson').v.position, 8.9);
      const retry = h.box.querySelector('button');
      assert.equal(retry.textContent, '重试');
      retry.click();
      assert.equal(h.calls.at(-1), 'reload');
    });
  }

  test(`dismissing file repair and tapping the transcript keeps it readable (native=${native})`, async (t) => {
    const h = await player(t, { missing: true, native });
    const later = [...h.w.document.querySelectorAll('.sheet button')].find(b => b.textContent.includes('稍后补充'));
    later.click();
    await settle();
    const seek = t.mock.method(h.w.LT.engine, 'seek');
    h.find('.s').click();
    h.find('.w').click();
    await settle();
    assert.equal(h.find('#viewport').hidden, false, h.box.textContent);
    assert.equal(h.find('#btnFiles').hidden, false);
    assert.equal(h.find('#btnPlay').disabled, true);
    assert.ok(!h.media.error);
    assert.equal(seek.mock.callCount(), 0);
    assert.deepEqual(h.seeks, []);
    assert.deepEqual(h.failures, []);
    assert.equal(h.db.data.get('tracks').get('lesson').v.position, 8.9);
  });

  test(`an original removed while cached offers repair and never stages a zero clock (native=${native})`, async (t) => {
    const h = await player(t, { native });
    // jsdom does not decode the web source. Let its initial seek run before simulating playback.
    if (!native) h.media.dispatchEvent(new h.w.Event('loadedmetadata'));
    h.media.currentTime = 12;
    await settle();
    h.visit('pagehide');
    h.db.data.get('audio').clear();
    h.visit('pageshow');
    await settle();
    assert.equal(h.find('#btnFiles').hidden, false);
    assert.equal(h.find('#btnPlay').disabled, true);
    assert.equal(h.w.LT.track.S, 1);
    h.visit('pagehide');
    assert.equal(JSON.parse(h.w.localStorage.getItem('linguatrack.positions.v1')).lesson.position, 12);
    assert.deepEqual(h.failures, []);
  });
}

test('repeated stale reads stop after one retry and never offer file repair', async (t) => {
  const h = await player(t, { readError: () => new DOMException('stale', 'NotFoundError') });
  assert.deepEqual(h.calls, ['source', 'begin', 'release', 'source', 'begin', 'release']);
  assert.match(h.box.textContent, /暂时无法读取媒体/);
  assert.doesNotMatch(h.box.textContent, /重新选择|不存在|缺失|重新导入/);
  assert.equal(h.find('#btnFiles').hidden, true);
  assert.equal(h.failures.length, 1);
  assert.equal(h.db.data.get('tracks').get('lesson').v.position, 8.9);
});

for (const [name, message] of [['NotAllowedError', /权限/], ['SecurityError', /权限/], ['QuotaExceededError', /空间不足/]]) {
  test(`${name} during transfer preserves the original and shows specific guidance without retrying`, async (t) => {
    const h = await player(t, { readError: () => new DOMException('failed', name) });
    assert.deepEqual(h.calls, ['source', 'begin', 'release']);
    assert.match(h.box.textContent, message);
    assert.doesNotMatch(h.box.textContent, /重新选择|不存在|重新导入|断开/);
    assert.equal(h.find('#btnFiles').hidden, true);
    assert.equal(h.db.data.get('audioChunks').size, 1);
    assert.equal(h.db.data.get('tracks').get('lesson').v.position, 8.9);
  });
}

test('a second history visit can recover an earlier failed restore without a stale error view', async (t) => {
  const h = await player(t, { readError: n => [2, 3].includes(n) && new DOMException('stale', 'NotFoundError') });
  h.media.currentTime = 23;
  await settle();
  h.visit('pagehide');
  h.visit('pageshow');
  await settle();
  assert.match(h.box.textContent, /暂时无法读取媒体/);
  h.visit('pagehide');
  h.visit('pageshow');
  await settle();
  assert.equal(h.media.currentTime, 23);
  assert.equal(h.box.hidden, true);
  assert.equal(h.find('#viewport').hidden, false);
  assert.equal(h.find('#btnPlay').disabled, false);
});

test('a failed reconnection exposes a direct manual action without an automatic reload loop', async (t) => {
  const h = await player(t, { disconnected: true });
  assert.match(h.box.textContent, /本地存储连接已断开/);
  assert.doesNotMatch(h.box.textContent, /媒体不存在|重新导入/);
  assert.equal(h.w.document.querySelectorAll('iframe').length, 0);
  assert.deepEqual(h.calls, []);
  const retry = h.box.querySelector('button');
  assert.equal(retry.textContent, '重新加载播放页');
  retry.click(); retry.click();
  assert.deepEqual(h.calls, ['reload']);
});

test('a confirmed missing source keeps subtitles and saved progress and offers file repair', async (t) => {
  const h = await player(t, { missing: true });
  assert.equal(h.w.LT.track.S, 1);
  assert.equal(h.find('#btnPlay').disabled, true);
  assert.equal(h.find('#btnFiles').hidden, false);
  assert.match(h.find('.transfer-status').textContent, /待补充 1 个媒体文件/);
  h.visit('pagehide');
  assert.equal(h.w.localStorage.getItem('linguatrack.positions.v1'), null);
  assert.deepEqual(h.failures, []);
});

test('leaving during a stale read cancels the retry without an error or a new session', async (t) => {
  const h = await player(t, { readError(_n, _db, w) {
    w.dispatchEvent(new w.PageTransitionEvent('pagehide'));
    return new DOMException('stale', 'NotReadableError');
  } });
  assert.equal(h.calls.filter(c => c === 'begin').length, 1);
  assert.equal(h.media.src, '');
  assert.deepEqual(h.failures, []);
  assert.doesNotMatch(h.messages.join(''), /失败|重试|选择|补充|断开/);
});

for (const failure of ['pending', 'rejected']) {
  test(`returning to an interrupted first upload finishes loading once at the saved position (${failure})`, async (t) => {
    const h = await player(t, { readError(n, _db, w) {
      if (n !== 1) return;
      queueMicrotask(() => w.dispatchEvent(new w.PageTransitionEvent('pagehide', { persisted: true })));
      return failure === 'pending' ? failure : new DOMException('stale', 'NotReadableError');
    } });
    assert.equal(h.calls.filter(c => c === 'begin').length, 1);
    assert.equal(h.w.localStorage.getItem('linguatrack.positions.v1'), null);
    h.visit('pageshow');
    await settle();
    assert.equal(h.calls.filter(c => c === 'begin').length, 2);
    assert.equal(h.calls.filter(c => c === 'release').length, 1);
    assert.equal(h.calls.filter(c => c === 'prepare').length, 1);
    assert.equal(h.box.hidden, true);
    assert.equal(h.w.LT.track.S, 1);
    assert.equal(h.media.currentTime, 8.9);
    assert.equal(h.media.paused, true);
    assert.deepEqual(h.failures, []);
    assert.doesNotMatch(h.messages.join(''), /失败|重试|选择|补充|断开/);
  });
}

test('a cached return does not wait for a bridge callback discarded during navigation', async (t) => {
  const h = await player(t, { loseAppend: true });
  assert.deepEqual(h.calls, ['source', 'begin', 'append', 'release']);
  h.visit('pageshow');
  await settle();
  assert.deepEqual(h.calls.slice(4), ['source', 'begin', 'append', 'prepare']);
  assert.equal(h.box.hidden, true);
  assert.equal(h.media.currentTime, 8.9);
  assert.equal(h.w.LT.track.S, 1);
  assert.deepEqual(h.failures, []);
});

for (const video of [false, true]) {
  for (const dataFirst of [true, false]) {
    test(`history during subtitle lookup applies the initial seek once (video=${video}, dataFirst=${dataFirst})`, async (t) => {
      const h = await player(t, { holdData: true, video });
      assert.ok(h.calls.includes('prepare'));
      assert.equal(h.w.LT.track, null);
      h.visit('pagehide');
      assert.equal(h.w.localStorage.getItem('linguatrack.positions.v1'), null);
      if (dataFirst) h.releaseData();
      h.visit('pageshow');
      await settle();
      if (!dataFirst) {
        assert.equal(h.media.readyState, 4);
        assert.equal(h.w.LT.track, null);
        assert.equal(h.db.data.get('tracks').get('lesson').v.position, 8.9);
        h.releaseData();
        await settle();
      }
      assert.equal(h.w.LT.track.S, 1);
      assert.deepEqual(h.seeks, [8.9]);
      assert.equal(h.media.currentTime, 8.9);
      assert.equal(h.db.data.get('tracks').get('lesson').v.position, 8.9);
      assert.equal(h.media.paused, true);
      assert.deepEqual(h.failures, []);
      h.visit('pagehide');
      assert.equal(JSON.parse(h.w.localStorage.getItem('linguatrack.positions.v1')).lesson.position, 8.9);
    });
  }
}

test('a favorite takes priority over saved progress after two interrupted video loads', async (t) => {
  const h = await player(t, { video: true, holdData: true, favoriteAt: 15 });
  h.visit('pagehide');
  h.visit('pageshow');
  await settle();
  assert.equal(h.w.LT.track, null);
  assert.equal(h.db.data.get('tracks').get('lesson').v.position, 8.9);
  h.visit('pagehide');
  assert.equal(h.w.localStorage.getItem('linguatrack.positions.v1'), null);
  h.releaseData();
  h.visit('pageshow');
  await settle();
  assert.deepEqual(h.seeks, [15]);
  assert.equal(h.media.currentTime, 15);
  assert.equal(h.db.data.get('tracks').get('lesson').v.position, 15);
  assert.deepEqual(h.failures, []);
});

test('a deliberate return to zero survives history after the initial seek', async (t) => {
  const h = await player(t);
  h.media.currentTime = 0;
  await settle();
  h.visit('pagehide');
  h.visit('pageshow');
  await settle();
  assert.deepEqual(h.seeks, [8.9, 0, 0]);
  assert.equal(h.media.currentTime, 0);
  assert.equal(h.db.data.get('tracks').get('lesson').v.position, 0);
});

test('web history before metadata cannot overwrite or stage the initial seek', async (t) => {
  const h = await player(t, { native: false, holdData: true });
  h.visit('pagehide');
  h.releaseData();
  h.visit('pageshow');
  await settle();
  assert.equal(h.w.LT.track.S, 1);
  h.media.dispatchEvent(new h.w.Event('timeupdate'));
  await settle();
  assert.equal(h.db.data.get('tracks').get('lesson').v.position, 8.9);
  h.visit('pagehide');
  assert.equal(h.w.localStorage.getItem('linguatrack.positions.v1'), null);
  h.visit('pageshow');
  await settle();
  h.media.dispatchEvent(new h.w.Event('loadedmetadata'));
  assert.equal(h.media.currentTime, 8.9);
  h.visit('pagehide');
  assert.equal(JSON.parse(h.w.localStorage.getItem('linguatrack.positions.v1')).lesson.position, 8.9);
});

test('a pending web seek survives pagehide and only saves after seeked', async (t) => {
  const h = await player(t, { native: false });
  Object.defineProperty(h.media, 'seeking', { value: true, writable: true });
  h.media.dispatchEvent(new h.w.Event('loadedmetadata'));
  assert.equal(h.media.currentTime, 8.9);
  h.media.currentTime = 0;
  h.media.dispatchEvent(new h.w.Event('pause'));
  await settle();
  h.visit('pagehide');
  assert.equal(h.db.data.get('tracks').get('lesson').v.position, 8.9);
  assert.equal(h.w.localStorage.getItem('linguatrack.positions.v1'), null);
  h.visit('pageshow');
  await settle();
  h.media.dispatchEvent(new h.w.Event('loadedmetadata'));
  assert.equal(h.media.currentTime, 8.9);
  h.media.seeking = false;
  h.media.dispatchEvent(new h.w.Event('seeked'));
  h.visit('pagehide');
  assert.equal(JSON.parse(h.w.localStorage.getItem('linguatrack.positions.v1')).lesson.position, 8.9);
});

for (const native of [false, true]) {
  test(`a late transcript cannot erase the retry action after an aborted restore (native=${native})`, async (t) => {
    let abort = false;
    const h = await player(t, { native, holdData: true, abortAudio: () => abort });
    h.visit('pagehide');
    abort = true;
    h.visit('pageshow');
    await settle();
    assert.match(h.box.textContent, /本地数据读取中断/);
    assert.equal(h.w.LT.track, null);
    h.releaseData();
    await settle();
    assert.ok(h.w.LT.track);
    assert.equal(h.find('#btnPlay').disabled, true);
    assert.equal(h.find('#btnFiles').hidden, true);
    assert.equal(h.box.querySelector('button')?.textContent, '重试');
    h.box.querySelector('button').click();
    assert.equal(h.calls.at(-1), 'reload');
  });

  test(`a successful second restore clears retry even before the transcript arrives (native=${native})`, async (t) => {
    let abort = false;
    const h = await player(t, { native, holdData: true, abortAudio: () => abort });
    for (abort of [true, false]) {
      h.visit('pagehide');
      h.visit('pageshow');
      await settle();
      assert.equal(h.w.LT.track, null);
      assert.equal(!!h.box.querySelector('button'), abort);
    }
    assert.equal(h.find('#viewport').hidden, false);
    assert.equal(h.find('#btnPlay').disabled, false);
    h.releaseData();
    await settle();
    if (!native) h.media.dispatchEvent(new h.w.Event('loadedmetadata'));
    assert.equal(h.box.hidden, true);
    assert.equal(h.media.currentTime, 8.9);
  });
}

for (const initial of [true, false]) {
  test(`a reset during a native resume seek preserves progress (initial=${initial})`, async (t) => {
    const h = await player(t, { video: true, holdData: initial });
    const position = initial ? 8.9 : 22;
    if (initial) {
      h.visit('pagehide');
      h.visit('pageshow');
    } else {
      h.media.currentTime = position;
    }
    await settle();
    const bridge = h.w.LinguaNative.audioPlayer;
    const command = bridge.command;
    let interrupted;
    bridge.command = async options => {
      if (options.action !== 'seek' || interrupted) return command(options);
      interrupted = options;
      const state = { session: options.session, revision: options.revision, serial: 99,
        event: 'error', code: 'AUDIO_RESET', position: 0, ready: false, duration: 60, rate: 1, paused: true };
      h.w.dispatchEvent(new h.w.CustomEvent('native-audio-state', { detail: state }));
      throw Object.assign(new Error('reset'), { code: state.code, data: { state } });
    };
    if (initial) h.releaseData();
    else {
      h.visit('pagehide');
      h.visit('pageshow');
    }
    await settle();
    assert.equal(interrupted?.position, position);
    assert.equal(h.media.error.code, 'AUDIO_RESET');
    assert.equal(h.db.data.get('tracks').get('lesson').v.position, position);
    h.visit('pagehide');
    const staged = JSON.parse(h.w.localStorage.getItem('linguatrack.positions.v1'))?.lesson?.position;
    assert.equal(staged, initial ? undefined : position);
    h.visit('pageshow');
    await settle();
    assert.equal(h.media.currentTime, position);
    assert.equal(h.media.error, null);
    assert.equal(h.db.data.get('tracks').get('lesson').v.position, position);
  });
}
