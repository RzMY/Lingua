import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { unzipSync } from 'fflate';
import { createFakeIndexedDB } from './idb_fake.mjs';
import { Track } from '../web/js/track.js';
import { initSqlJs } from '../web/js/vendor/anki/runtime.js';
import { encodeWav } from '../web/js/workbench-media.js';
import { mp3ClipPlan } from '../web/js/mp3-clips.js';

globalThis.indexedDB = createFakeIndexedDB();
globalThis.localStorage = { getItem: () => null };
const store = await import('../web/js/store.js');
const { favoriteDraft } = await import('../web/js/favorites.js');
const { favoriteWordKey } = await import('../web/js/favorite-learning.js');
const { exportFavorites } = await import('../web/js/favorites-export.js');
const { clipReader } = await import('../web/js/favorites-audio.js');
const wasm = await readFile(new URL('../web/js/vendor/anki/sqlite.wasm', import.meta.url));
const SQL = await initSqlJs({ wasmBinary: wasm });
const dom = new JSDOM('', { url: 'https://local.test/app/index.html' });
globalThis.document = dom.window.document;
globalThis.fetch = async (url) => {
  assert.equal(url.href, 'https://local.test/app/js/vendor/anki/sqlite.wasm');
  return new Response(wasm);
};

function sample(id, lang = 'ja') {
  return Track.fromData({ id, lang: { code: lang }, title: '例文，"第一课"', audio: { duration: 3 },
    sentences: [{ text: '行きました。', start: 0, end: 2, wordTiming: true, translations: { zh: '去了。' },
      words: [{ text: '行きました', read: 'いきました', roman: 'ikimashita', pos: '动词', posDetail: '五段动词',
        start: .1, end: 1.2, lemma: '行く', lemmaRoman: 'iku', conj: '过去敬体', parts: [{ text: '行き' }, { text: 'ました' }] }] }] });
}
const draft = (track, j = 0) => favoriteDraft({ track, i: 0, j, lang: 'zh' });

async function unpack(items) {
  const { name, blob, report } = await exportFavorites(items, 'apkg');
  assert.match(name, /^Lingua-收藏-.*\.apkg$/);
  const archive = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  const media = JSON.parse(new TextDecoder().decode(archive.media));
  const db = new SQL.Database(archive['collection.anki2']);
  try {
    const query = (sql) => db.exec(sql)[0].values;
    assert.equal(query('pragma integrity_check')[0][0], 'ok');
    const [[version, models, decks]] = query('select ver, models, decks from col');
    assert.equal(version, 11);
    const notes = query('select guid,mid,fields.flds,tags,did from notes fields join cards c on c.nid=fields.id order by c.due')
      .map(([guid, mid, text, tags, did]) => {
        const model = JSON.parse(models)[mid], values = text.split('\x1f');
        assert.equal(values.length, model.flds.length);
        assert.equal(JSON.parse(decks)[did].name, 'Lingua 收藏');
        const fields = Object.fromEntries(model.flds.map(({ name, ord }) => [name, values[ord]]));
        return { guid, fields, tags, template: model.tmpls[0] };
      });
    return { notes, media, archive, report };
  } finally { db.close(); }
}

test('APKG exports fresh fields and snapshots, sanitizes directives, and preserves identity across formats and languages', async () => {
  const track = sample('cards'), f = draft(track), sentence = draft(track, -1), legacy = draft(sample('removed', 'en'));
  delete legacy.learning;
  legacy.text = 'keep'; legacy.gloss = '坚持'; legacy.note = '单独快照';
  f.note = '注意\n<script>oops</script>\x1f[sound:evil.mp3]'; f.mastered = true;
  await store.put('data', track.id, track.raw, track.id);
  await store.put('word', favoriteWordKey(track.id, 'zh', 0, 0, f.text, f.context),
    { gloss: '去', note: '表示移动', forms: [{ text: '行った', gloss: '去了' }] }, track.id);
  await store.put('chat', track.id + '|0', { text: f.context, msgs: [
    { role: 'user', content: 'private prompt' }, { role: 'assistant', content: '**敬体** <img src=x>' },
    { role: 'user', content: '变形？' }, { role: 'assistant', content: '过去式' },
  ] }, track.id);
  const { notes, media, report } = await unpack([f, legacy, sentence]);
  assert.equal(notes.length, 3); assert.deepEqual(media, {}); assert.match(report, /3 条原文/);
  const [{ fields, tags, template }, old, full] = notes;
  assert.deepEqual([fields.原文, fields.注音, fields.转写, fields.释义, fields.原形, fields.原形转写, fields.语素拆解,
    fields.活用, fields.细分词性, fields.词义讲解, fields.原句, fields.译文], [
    '行きました', 'いきました', 'ikimashita', '去', '行く', 'iku', '行き + ました', '过去敬体', '五段动词', '表示移动', '行きました。', '去了。']);
  assert.match(fields.相关词组与形式, /行った — 去了/);
  assert.match(fields.学习笔记, /注意<br>&lt;script&gt;/);
  assert.doesNotMatch(fields.学习笔记, /\[sound:/);
  assert.match(fields.大模型讲解, /<strong>敬体<\/strong>.*变形？.*过去式/);
  assert.doesNotMatch(fields.大模型讲解, /private prompt|<img/);
  assert.match(tags, /已掌握/);
  assert.match(template.qfmt, /tts ja_JP:原文/);
  assert.match(template.afmt, /{{#语素拆解}}/);
  assert.match(old.template.qfmt, /tts en_US:原文/);
  assert.equal(old.fields.学习笔记, '单独快照');
  assert.match(full.fields.句子拆解, /いきました.*ikimashita.*行く.*iku.*过去敬体.*行き \+ ました/);
  assert.equal((await unpack([{ ...f, note: 'edited' }])).notes[0].guid, notes[0].guid);
});

test('APKG maps actual source and offline system audio, falls back for old plugins and stale locations', async (t) => {
  const track = sample('audio'), f = draft(track);
  const samples = new Float32Array(48000).fill(.1);
  await store.put('tracks', track.id, { id: track.id, audio: {} }, track.id);
  await store.put('data', track.id, track.raw, track.id);
  await store.put('audio', track.id, encodeWav([samples]), track.id);
  const calls = [];
  const bridge = { speechExport: true, speechVoices: [{ lang: 'ja-JP', voiceURI: 'local', localService: true }],
    speechAudio: { speak: async (options) => {
      calls.push(options);
      return { pcm: Buffer.alloc(16000, 30).toString('base64'), channels: 1, sampleRate: 16000 };
    } } };
  globalThis.window = { LinguaNative: bridge };
  t.after(() => { delete globalThis.window; });
  const { notes, archive, media, report } = await unpack([f]);
  assert.equal(report, '');
  assert.equal(calls.length, 1); assert.equal(calls[0].exportPCM, true); assert.equal(calls[0].text, f.text);
  const { fields } = notes[0];
  assert.notEqual(fields.原文发音, fields.标准发音);
  assert.equal(Object.keys(media).length, 2);
  for (const [id, filename] of Object.entries(media)) {
    assert.ok([fields.原文发音, fields.标准发音].includes(`[sound:${filename}]`));
    assert.ok(archive[id].length > 1000);
    assert.equal(archive[id][0], 255);
  }
  bridge.speechExport = false;
  track.sentences[0].text = '字幕已修改';
  await store.put('data', track.id, track.raw, track.id);
  const changed = await unpack([f]);
  assert.deepEqual(changed.media, {});
  assert.equal(calls.length, 1);
  assert.match(changed.report, /Anki 朗读/);
  assert.equal(changed.notes[0].fields.原文, f.text);
});

test('text exports retain content without the media, delimit records, and protect CSV cells', async () => {
  const f = draft(sample('txt'));
  f.note = '=1+1\n"quoted"\t第二行';
  f.learning.explanations = [{ question: '追问', answer: '回答' }];
  const out = async (fmt) => (await exportFavorites([f], fmt)).blob.text();
  const txt = await out('txt');
  assert.equal(txt.split('\t').length, 2);
  assert.doesNotMatch(txt, /\n/); assert.match(txt, /追问 回答/);
  assert.match(await out('csv'), /"'=1\+1\n""quoted""\t第二行"/);
  const [json] = JSON.parse(await out('json'));
  assert.equal(json.note, f.note);
  assert.deepEqual(json.learning.explanations, f.learning.explanations);
  await assert.rejects(exportFavorites([], 'apkg'), /选择/);
  await assert.rejects(exportFavorites([f], 'xml'), /格式/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(exportFavorites([f], 'apkg', { signal: controller.signal }), { name: 'AbortError' });
});

test('short clips retain millisecond positions and Latin lemmas appear only once', async () => {
  const f = { ...draft(sample('short', 'en')), start: .33, end: .71575, roman: 'miss', lemma: 'miss' };
  const { notes: [{ fields }] } = await unpack([f]);
  assert.match(fields.来源, /0:00\.330–0:00\.716$/);
  assert.equal(fields.转写, '');
  assert.equal(fields.原形, 'miss');
  const txt = await (await exportFavorites([f], 'txt')).blob.text();
  assert.ok(txt.includes(fields.来源));
  assert.doesNotMatch(txt, /转写 miss/);
});

test('PCM reader slices only selected samples and handles stereo', async () => {
  const data = new Float32Array(16000 * 14).fill(.5);
  const blob = encodeWav([data, new Float32Array(data.length)]);
  blob.arrayBuffer = () => assert.fail('whole file read');
  const read = await clipReader(blob);
  const result = await read({ start: 11.5, end: 12.5 });
  assert.equal(result.samples.length, result.sampleRate);
  assert.ok(Math.abs(result.samples[1] - .25) < .001);
  await assert.rejects(read({ start: 14, end: 18 }), /长度/);
});

test('long MP3 windows handle ID3 and changing frame bitrates without a whole file read', async () => {
  const makeFrame = (bitrateIndex, length) => {
    const bytes = new Uint8Array(length);
    bytes.set([0xff, 0xfb, bitrateIndex << 4, 0]);
    return bytes;
  };
  const id3 = new Uint8Array(15);
  id3.set([73, 68, 51, 4, 0, 0, 0, 0, 0, 5]);
  const pair = new Blob([makeFrame(9, 417), makeFrame(10, 522)]);
  const file = new Blob([id3, ...Array(1000).fill(pair)]);
  file.arrayBuffer = () => assert.fail('whole file read');
  const plan = await mp3ClipPlan(file);
  assert.equal(plan.duration, 2000 * 1152 / 44100);
  const windows = [];
  for await (const segment of plan.segments(35.9, 36.4)) windows.push(segment);
  assert.deepEqual(windows.map((w) => w.time), [24, 36]);
  for (const w of windows) {
    assert.ok(w.skip > .3 && w.skip < .35);
    assert.equal(new Uint8Array(await w.file.slice(0, 1).arrayBuffer())[0], 255);
  }
  await assert.rejects(mp3ClipPlan(new Blob(['not audio'])), /MP3/);
});

test('cancelling synthesis stops the exact native job and never falls back to exporting a deck', async (t) => {
  const controller = new AbortController();
  let job, cancelled;
  const speechAudio = {
    speak: ({ id }) => new Promise((resolve, reject) => {
      job = { id, reject };
      controller.abort();
    }),
    cancel: async ({ id }) => { cancelled = id; job.reject(Error('stopped')); },
  };
  globalThis.window = { LinguaNative: { speechExport: true, speechAudio,
    speechVoices: [{ lang: 'ja-JP', voiceURI: 'local', localService: true }] } };
  t.after(() => { delete globalThis.window; });
  await assert.rejects(exportFavorites([draft(sample('abort'))], 'apkg', { signal: controller.signal }), { name: 'AbortError' });
  assert.ok(job.id);
  assert.equal(cancelled, job.id);
});
