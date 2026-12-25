import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { createFakeIndexedDB } from './idb_fake.mjs';

const db = globalThis.indexedDB = createFakeIndexedDB();
globalThis.IDBKeyRange = { bound: (lo, hi) => ({ includes: (key) => key >= lo && key <= hi }) };
const store = await import('../web/js/store.js');
const lib = await import('../web/js/library.js');
const file = (bytes = 'music', name = 'lesson.mp3') => new File([bytes], name, { type: 'audio/mpeg' });
const missing = () => new DOMException('missing', 'NotFoundError');
const quota = () => new DOMException('quota', 'QuotaExceededError');
const MiB = 1024 * 1024;

// OPFS double: bytes become visible only after close. Hooks exercise races at publication.
function filesystem() {
  const files = new Map(), writes = [];
  const dir = {
    files, writes,
    async getFileHandle(name, { create } = {}) {
      if (create) files.set(name, new File([], name));
      if (!files.has(name)) throw missing();
      return {
        async getFile() { return files.get(name); },
        async createWritable() {
          const parts = [];
          return {
            async write(bytes) {
              writes.push(bytes.byteLength);
              if (dir.failAt === writes.length) throw quota();
              parts.push(bytes);
            },
            async close() {
              files.set(name, new File(parts, name, { type: 'audio/mpeg' }));
              await dir.beforePublish?.();
            },
            async abort() { dir.aborted = true; },
          };
        },
      };
    },
    async removeEntry(name) { files.delete(name); },
  };
  return dir;
}

let dir;
beforeEach(async () => {
  await store.stats();
  for (const rows of db.data.values()) rows.clear();
  db.holdRequest = null;
  dir = filesystem();
  Object.defineProperty(navigator, 'storage', { configurable: true, value: {
    getDirectory: async () => ({ getDirectoryHandle: async (name) => {
      assert.equal(name, 'lingua-library');
      return dir;
    } }),
  } });
});

function abortWrite(name) {
  db.holdRequest = (tx) => {
    if (tx.mode !== 'readwrite' || !tx.names.includes(name)) return false;
    db.holdRequest = null;
    tx.abort();
    return true;
  };
}

async function legacy(size = 19) {
  const id = 'old', prefix = id + '|v1';
  const audio = { storage: 'chunks-v1', prefix, size, count: 19, type: 'audio/mpeg' };
  await store.writeBatch({
    tracks: [{ key: id, track: id, value: { id, title: 'Original', audio: { name: 'lesson.mp3' } } }],
    audio: [{ key: id, track: id, value: audio }],
    audioChunks: Array.from({ length: 19 }, (_, i) => ({
      key: prefix + '|' + i, track: id, value: new Uint8Array([i]).buffer,
    })),
  });
  return id;
}

test('OPFS import uses bounded reads, preserves MIME, and reopens without touching the media bytes', async (t) => {
  const input = file(new Uint8Array(2 * MiB + 7));
  t.mock.method(input, 'arrayBuffer', () => assert.fail('whole file read'));
  const progress = [];
  const { id } = await lib.createPreparedTrack(input, null, { onStage: (value) => progress.push(value) });
  const manifest = await store.get('audio', id);
  assert.equal(manifest.storage, 'opfs-v1');
  assert.deepEqual(dir.writes, [MiB, MiB, 7]);
  assert.match(progress.at(-1), /100%/);
  assert.equal((await store.stats()).audioChunks, 0);
  const original = dir.files.get(manifest.file);
  t.mock.method(original, 'arrayBuffer', () => assert.fail('read during open'));
  assert.equal(await lib.audioBlob(id), original);
  assert.equal(await lib.audioBlob(id), original);
  await store.clearAll();
  assert.equal(dir.files.size, 1);
  await lib.removeTrack(id);
  assert.equal(dir.files.size, 0);
});

test('OPFS quota or an aborted IDB publication rolls back the new file only', async () => {
  dir.failAt = 2;
  await assert.rejects(lib.createTrack(file(new Uint8Array(MiB + 1))), { name: 'QuotaExceededError' });
  assert.ok(dir.aborted);
  assert.equal(dir.files.size, 0);
  abortWrite('tracks');
  await assert.rejects(lib.createTrack(file()));
  assert.equal(dir.files.size, 0);
  assert.deepEqual(await lib.listTracks(), []);
  assert.equal((await store.stats()).audioChunks, 0);
});

test('repair and deletion preserve the old file until commit, including a simultaneous rename', async () => {
  const { id } = await lib.createTrack(file());
  const old = await store.get('audio', id);
  const replacement = { audio: file('new', 'new.mp3'), transcript: new File(['caption'], 'a.srt') };
  abortWrite('transcripts');
  await assert.rejects(lib.attachFiles(id, replacement));
  assert.deepEqual([...dir.files.keys()], [old.file]);
  assert.equal(await (await lib.audioBlob(id)).text(), 'music');
  assert.equal(await lib.transcriptBlob(id), undefined);
  dir.beforePublish = () => lib.patchTrack(id, { title: 'Renamed' });
  const record = await lib.attachFiles(id, replacement);
  assert.equal(record.title, 'Renamed');
  assert.equal(await (await lib.transcriptBlob(id)).text(), 'caption');
  assert.equal(await (await lib.audioBlob(id)).text(), 'new');
  assert.equal(dir.files.has(old.file), false);
  abortWrite('tracks');
  await assert.rejects(lib.removeTrack(id));
  assert.equal(dir.files.size, 1);
  await store.wipeTrackAll(id);
  assert.equal(dir.files.size, 0);
});

test('first play migrates one legacy track in numeric order, including concurrent opens', async () => {
  const id = await legacy();
  const sources = await Promise.all([lib.audioBlob(id), lib.audioBlob(id)]);
  for (const source of sources) assert.deepEqual(new Uint8Array(await source.arrayBuffer()), Uint8Array.from({ length: 19 }, (_, i) => i));
  assert.equal(dir.files.size, 1);
  assert.equal((await store.stats()).audioChunks, 0);
  const count = dir.writes.length;
  assert.equal((await lib.audioBlob(id)).size, 19);
  assert.equal(dir.writes.length, count);
});

test('missing or truncated chunks, cancellation and failed migration never retire the source', async () => {
  const id = await legacy(20);
  await assert.rejects(lib.audioBlob(id), /数据不完整/);
  const original = { ...await store.get('audio', id), size: 19 };
  await store.put('audio', id, original, id);
  abortWrite('audio');
  await assert.rejects(lib.audioBlob(id));
  assert.equal((await store.stats()).audioChunks, 19);
  const controller = new AbortController();
  dir.beforePublish = () => controller.abort();
  await assert.rejects(lib.audioBlob(id, { signal: controller.signal }), { name: 'AbortError' });
  await store.del('audioChunks', 'old|v1|10');
  await assert.rejects(lib.audioBlob(id), /数据不完整/);
  assert.deepEqual(await store.get('audio', id), original);
  assert.equal(dir.files.size, 0);
});

test('a concurrent repair or deletion wins over a late migration', async () => {
  const id = await legacy();
  dir.beforePublish = async () => {
    dir.beforePublish = null;
    await lib.attachFiles(id, { audio: file('replacement') });
  };
  assert.equal(await (await lib.audioBlob(id)).text(), 'replacement');
  assert.equal(dir.files.size, 1);
  await lib.removeTrack(id);
  await legacy();
  dir.beforePublish = () => lib.removeTrack(id);
  assert.equal(await lib.audioBlob(id), undefined);
  assert.equal(dir.files.size, 0);
  assert.equal(await lib.getTrack(id), undefined);
});

test('large migrations stop on quota failure without a second pass or an in-memory rebuild', async () => {
  const id = await legacy(500 * MiB);
  dir.failAt = 1;
  await assert.rejects(lib.audioBlob(id), /空间不足.*原媒体已保留/);
  assert.equal((await store.get('audio', id)).storage, 'chunks-v1');
  assert.equal((await store.stats()).audioChunks, 19);
  assert.equal(dir.files.size, 0);
});

test('a missing OPFS file can be repaired, access failures are distinct from missing files', async () => {
  const { id } = await lib.createTrack(file());
  dir.files.clear();
  assert.equal(await lib.audioBlob(id), undefined);
  await lib.attachFiles(id, { audio: file('restored') });
  assert.equal(await (await lib.audioBlob(id)).text(), 'restored');
  navigator.storage.getDirectory = async () => { throw new DOMException('denied', 'NotAllowedError'); };
  await assert.rejects(lib.audioBlob(id), { name: 'NotAllowedError' });
});

test('unavailable OPFS keeps the chunk fallback, old Blobs and small quota-constrained tracks playable', async () => {
  const getDirectory = navigator.storage.getDirectory;
  navigator.storage.getDirectory = undefined;
  const { id } = await lib.createTrack(file());
  assert.equal((await store.get('audio', id)).storage, 'chunks-v1');
  assert.equal(await (await lib.audioBlob(id)).text(), 'music');
  await lib.attachFiles(id, { audio: file('new') });
  assert.equal((await store.stats()).audioChunks, 1);
  await store.put('audio', 'legacy', new Blob(['original']));
  assert.equal(await (await lib.audioBlob('legacy')).text(), 'original');
  navigator.storage.getDirectory = getDirectory;
  dir.failAt = 1;
  assert.equal(await (await lib.audioBlob(id)).text(), 'new');
  assert.equal(dir.files.size, 0);
  assert.equal((await store.stats()).audioChunks, 1);
  assert.equal(await (await lib.audioBlob(id)).text(), 'new');
  assert.equal((await store.stats()).audioChunks, 0);
});
