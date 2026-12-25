import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mediaKind, isMediaFile, MEDIA_ACCEPT } from '../web/js/media.js';
import { createPreparedTrack, createTrack, audioBlob, getTrack, removeTrack } from '../web/js/library.js';
import { put, del } from '../web/js/store.js';

test('video detection honors MIME types and falls back to container extensions', () => {
  for (const name of ['lesson.MP4', 'lesson.webm', 'lesson.mov', 'lesson.m4v', 'lesson.ogv', 'lesson.mkv']) {
    assert.equal(mediaKind({ name }), 'video');
    assert.equal(isMediaFile({ name, type: 'application/octet-stream' }), true);
  }
  assert.equal(mediaKind({ name: 'recording', type: 'video/webm' }), 'video');
  assert.equal(mediaKind({ name: 'recording.webm', type: 'audio/webm' }), 'audio');
  assert.equal(mediaKind({ name: 'lecture.mp4', type: 'audio/mp4' }), 'audio');
  for (const name of ['song.mp3', 'lesson.m4a', 'lecture.ogg']) assert.equal(mediaKind({ name }), 'audio');
  assert.equal(isMediaFile({ name: 'subtitle.srt', type: 'text/plain' }), false);
  assert.ok(MEDIA_ACCEPT.includes('video/*'));
});

test('direct video import preserves original bytes and metadata for playback', async () => {
  const bytes = new Uint8Array([0, 1, 2, 255]);
  const file = new File([bytes], 'video-import.webm', { type: 'video/webm' });
  const record = await createTrack(file, { lang: 'en' });
  assert.equal(record.status, 'new');
  assert.equal(mediaKind((await getTrack(record.id)).audio), 'video');
  assert.deepEqual(new Uint8Array(await (await audioBlob(record.id)).arrayBuffer()), bytes);
  await assert.rejects(createTrack(new File(['text'], 'not-media.txt')), /音频或视频/);
  await assert.rejects(createTrack(new File([], 'empty.mp4')), /非空/);
});

test('batched media reads preserve numeric chunk order and reject missing chunks', async () => {
  const id = 'batched-media', prefix = `${id}|source`;
  await put('audio', id, { storage: 'chunks-v1', prefix, count: 19, type: 'video/mp4', size: 19 });
  for (let i = 0; i < 19; i++) await put('audioChunks', `${prefix}|${i}`, new Uint8Array([i]).buffer);
  const blob = await audioBlob(id);
  assert.equal(blob.type, 'video/mp4');
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), Uint8Array.from({ length: 19 }, (_, i) => i));
  await del('audioChunks', `${prefix}|9`);
  await assert.rejects(audioBlob(id), /数据不完整/);
});

test('memory-only sessions cap the total before reading bytes and never create persistent files', async (t) => {
  const chunk = new Blob([new Uint8Array(1024 * 1024)]);
  const input = new File(Array(33).fill(chunk), 'session.mp3');
  t.mock.method(input, 'slice', () => assert.fail('must not read a whole file into the memory store'));
  const directory = t.mock.fn();
  Object.defineProperty(navigator, 'storage', { configurable: true, value: { getDirectory: directory } });
  t.after(() => { delete navigator.storage; });
  const { id } = await createTrack(input);
  await assert.rejects(createTrack(input), /64 MiB/);
  await assert.rejects(createPreparedTrack(input, null), /本地存储不可用/);
  await removeTrack(id);
  await createTrack(input);
  assert.equal(directory.mock.callCount(), 0);
});
