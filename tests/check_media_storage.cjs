/** node tests/check_media_storage.cjs <playwright> <base-url> <video.mp4> <audio.m4a>
 * Use the 500 MiB MP4 with its index at EOF and the one-hour M4A for large-file coverage.
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const engine = process.env.MEDIA_BROWSER || 'chromium';
const browsers = require(process.argv[2] || 'playwright');
const base = process.argv[3];

(async () => {
  // WebKit private contexts lack writable OPFS. Use an isolated temporary profile.
  const browser = engine === 'webkit' ? await browsers.webkit.launchPersistentContext('') : await browsers[engine].launch();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(() => {
      // Fail only the original document's factory. The recovery iframe must
      // open and use the same real IndexedDB database and OPFS originals.
      if (window === window.top && location.search.includes('disconnect')) {
        IDBFactory.prototype.open = () => {
          throw new DOMException('Connection to Indexed Database server lost.', 'UnknownError');
        };
        const read = FileSystemFileHandle.prototype.getFile;
        window.snapshots = 0;
        FileSystemFileHandle.prototype.getFile = async function () {
          if (++window.snapshots === 1) throw new DOMException('Stale snapshot', 'NotFoundError');
          return read.call(this);
        };
      }
      const stats = window.mediaIO = { chunks: 0, largestRead: 0, revoked: 0, decoded: 0 };
      const get = IDBObjectStore.prototype.get, read = Blob.prototype.arrayBuffer, revoke = URL.revokeObjectURL;
      IDBObjectStore.prototype.get = function (...args) {
        if (this.name === 'audioChunks') stats.chunks++;
        return get.apply(this, args);
      };
      Blob.prototype.arrayBuffer = function () {
        stats.largestRead = Math.max(this.size, stats.largestRead);
        return read.call(this);
      };
      URL.revokeObjectURL = (url) => { stats.revoked++; revoke.call(URL, url); };
      const decode = OfflineAudioContext.prototype.decodeAudioData;
      OfflineAudioContext.prototype.decodeAudioData = function (...args) {
        stats.decoded++;
        return decode.apply(this, args);
      };
    });
    assert.ok(process.argv[4], 'Pass a playable media file');
    for (const fixture of process.argv.slice(4)) {
      await page.goto(base);
      await page.evaluate(() => {
        const input = document.createElement('input');
        input.type = 'file'; input.id = 'qa'; document.body.append(input);
      });
      await page.locator('#qa').setInputFiles(path.resolve(fixture));
      const imported = await page.evaluate(async () => {
        const lib = await import('/js/library.js'), store = await import('/js/store.js');
        const file = document.querySelector('#qa').files[0];
        const { id } = await lib.createTrack(file);
        const manifest = await store.get('audio', id);
        const copy = await lib.audioBlob(id);
        const edge = async (f, offset) => Array.from(new Uint8Array(await f.slice(offset, offset + 64).arrayBuffer()));
        for (const offset of [0, Math.floor(file.size / 2), file.size - 64]) {
          if (String(await edge(file, offset)) !== String(await edge(copy, offset))) throw Error('different bytes');
        }
        return { id, storage: manifest.storage, size: copy.size, file: manifest.file,
          chunks: (await store.stats()).audioChunks, max: mediaIO.largestRead };
      });
      assert.equal(imported.storage, 'opfs-v1');
      assert.equal(imported.chunks, 0);
      assert.ok(imported.max <= 1024 * 1024);
      await page.goto(base + '/player.html?debug&track=' + imported.id);
      // A paused <audio preload="metadata"> can stay at HAVE_METADATA in
      // WebKit until the first user gesture. Exercise playback before seeking.
      if (engine === 'webkit' && /\.m4a$/i.test(fixture)) {
        await page.waitForFunction(() => window.LT?.track && LT.engine.audio.readyState >= 1);
        await page.click('#btnPlay');
        await page.waitForFunction(() => LT.engine.audio.currentTime > 0 && !LT.engine.audio.paused);
        await page.click('#btnPlay');
      }
      await page.waitForFunction(() => window.LT?.track && LT.engine.audio.readyState >= 2 && !LT.engine.audio.seeking);
      const firstFrame = await page.evaluate(() => Math.round(performance.now()));
      for (const ratio of [0.7, 0.1]) {
        await page.evaluate((ratio) => LT.engine.seek(LT.engine.audio.duration * ratio), ratio);
        await page.waitForFunction((ratio) => {
          const media = LT.engine.audio;
          return !media.seeking && media.readyState >= 2 && Math.abs(media.currentTime - media.duration * ratio) < .1;
        }, ratio);
      }
      const before = await page.evaluate(() => {
        const media = LT.engine.audio;
        media.playbackRate = 1.5;
        const time = media.currentTime, src = media.src;
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
        return { time, src, detached: !media.hasAttribute('src') && !LT.track.audioUrl, ...mediaIO };
      });
      assert.ok(before.detached && before.revoked > 0);
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      await page.waitForFunction(({ time, src }) => {
        const media = LT.engine.audio;
        return media.readyState >= 2 && !media.seeking && media.src !== src && media.src === LT.track.audioUrl
          && Math.abs(media.currentTime - time) < .1 && media.playbackRate === 1.5 && media.paused;
      }, before);
      const reads = await page.evaluate(() => window.mediaIO);
      assert.equal(reads.chunks, 0);
      assert.equal(reads.largestRead, 0);
      assert.equal(reads.decoded, 0);
      await page.goto(base + '/player.html?debug&disconnect&track=' + imported.id);
      await page.waitForFunction(() => window.LT?.track && LT.engine.audio.readyState >= 1 && !LT.engine.audio.seeking);
      assert.deepEqual(await page.evaluate(async id => {
        const lib = await import('/js/library.js');
        await lib.patchTrack(id, { title: 'Recovered' });
        return [document.querySelectorAll('iframe[hidden]').length, window.snapshots,
          document.querySelector('#btnFiles').hidden, document.querySelector('#btnPlay').disabled,
          (await lib.getTrack(id)).title];
      }, imported.id), [1, 2, true, false, 'Recovered']);
      await page.goto(base);
      assert.equal(await page.evaluate(async ({ id, file }) => {
        const lib = await import('/js/library.js');
        if ((await lib.getTrack(id)).title !== 'Recovered') throw Error('recovered writes missing in the original library');
        await lib.removeTrack(id);
        const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle('lingua-library');
        try { await directory.getFileHandle(file); return false; }
        catch (error) { return error.name === 'NotFoundError'; }
      }, imported), true);
      console.log(engine, path.basename(fixture), { bytes: imported.size, firstFrame, ...reads });
    }
    // A source imported without OPFS must be copied only once and survive a document reload.
    const migrated = await page.evaluate(async () => {
      const lib = await import('/js/library.js'), store = await import('/js/store.js');
      const part = new Blob([new Uint8Array(1024 * 1024)]);
      const input = new File([...Array(10).fill(part), 'last'], 'legacy.mp3', { type: 'audio/mpeg' });
      // Retain the patched wrapper across awaits. WebKit can otherwise recreate it mid-import.
      const storage = navigator.storage;
      Object.defineProperty(storage, 'getDirectory', { configurable: true, value: undefined });
      let record;
      try { record = await lib.createTrack(input); }
      finally { delete storage.getDirectory; }
      const { id } = record;
      const before = (await store.stats()).audioChunks;
      mediaIO.chunks = 0; // Exclude the commit sentinel reads during the fallback import.
      const file = await lib.audioBlob(id);
      return { id, before, after: (await store.stats()).audioChunks, type: (await store.get('audio', id)).storage,
        reads: mediaIO.chunks, end: await file.slice(-4).text() };
    });
    assert.deepEqual(migrated, { id: 'legacy', before: 11, after: 0, type: 'opfs-v1', reads: 11, end: 'last' });
    await page.reload();
    assert.deepEqual(await page.evaluate(async (id) => {
      const lib = await import('/js/library.js');
      const end = await (await lib.audioBlob(id)).slice(-4).text();
      await lib.removeTrack(id);
      return [end, mediaIO.chunks];
    }, migrated.id), ['last', 0]);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
