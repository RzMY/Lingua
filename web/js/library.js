/**
 * 媒体库 —— 全部数据都在浏览器里, `audio` 为兼容旧数据保留的媒体存储名.
 *
 * IndexedDB 管理曲目、媒体清单、分析结果与字幕原件。媒体优先保存在 OPFS,
 * 播放时把文件引用交给浏览器, 兼容原有的分块和 Blob 记录。
 */

import { deleteRecords, get, getMany, isDegraded, replaceTrackFiles, values, wipeTrack, wipeTrackAll,
  writeBatch, updateRecord } from './store.js';
import { discardLibraryFile, MEDIA_CHUNK, readLibraryFile, writeLibraryFile } from './media-file.js';
import { dropTrackCfg } from './trackcfg.js';
import { nativeApp } from './native.js';
import { randomId } from './util.js';
import { isMediaFile, mediaReadFailed } from './media.js';
export { MEDIA_ACCEPT as AUDIO_ACCEPT } from './media.js'; // legacy name used by file repair

const now = () => new Date().toISOString();

/** 文件名 -> URL 安全的短 id (与后端 `slug_id` 同一套规则). */
export function slugId(name) {
  const stem = String(name || '').replace(/\.[^.]+$/, '');
  const ascii = stem.normalize('NFKD').replace(/[̀-ͯ]/g, '');
  const out = ascii.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();
  return out.slice(0, 40) || 'audio';
}

/** 新到旧; 首页按天分组就靠 createdAt. */
export async function listTracks() {
  const rows = await values('tracks', { strict: true });
  return rows
    .filter((t) => t && t.id)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      || String(a.title || '').localeCompare(String(b.title || '')));
}

export const getTrack = (id) => get('tracks', id, { strict: true });
export const trackData = (id) => get('data', id, { strict: true });

// Values from a recovered IndexedDB connection can belong to another window.
// Check their binary type without copying large buffers into this realm.
const isBuffer = (value) => Object.prototype.toString.call(value) === '[object ArrayBuffer]';

async function* readChunks(audio, signal, batchSize = 8) {
  const incomplete = () => new Error('音频数据不完整，请重新导入');
  if (!Number.isSafeInteger(audio.count) || audio.count < 1 || !audio.prefix) throw incomplete();
  let total = 0;
  for (let i = 0; i < audio.count; i += batchSize) {
    signal?.throwIfAborted();
    const keys = Array.from({ length: Math.min(batchSize, audio.count - i) }, (_, n) => `${audio.prefix}|${i + n}`);
    const batch = await getMany('audioChunks', keys, new Map(), { strict: true });
    for (const key of keys) {
      signal?.throwIfAborted();
      const bytes = batch.get(key);
      if (!isBuffer(bytes) || !bytes.byteLength) throw incomplete();
      total += bytes.byteLength;
      yield bytes;
    }
  }
  if (audio.size != null && total !== audio.size) throw incomplete();
}

/** A file read can fail when WebKit loses its database connection. Probe once
 * with the existing strict read before suggesting a repair or a reload. */
export async function playbackError(error, id) {
  if (!mediaReadFailed(error) || error.code === 'STORE_CONNECTION_LOST') {
    return error;
  }
  if (id) {
    try { await get('audio', id, { strict: true }); }
    catch (cause) {
      if (cause?.code === 'STORE_CONNECTION_LOST'
          || ['NotAllowedError', 'SecurityError', 'QuotaExceededError'].includes(cause?.name)) return cause;
      return new Error('本地存储暂时不可用，请稍后重试', { cause });
    }
  }
  return new Error(isDegraded() ? '本地存储暂时不可用，请稍后重试' : '暂时无法读取媒体，请稍后重试。', { cause: error });
}

/** A null source opens file repair. Recheck both the track and the current
 * manifest so a failed connection or a concurrent replacement cannot do that. */
export async function playbackSource(record, { shared = false, ...options } = {}) {
  const read = () => shared ? mediaSource(record.id, record.audio) : audioBlob(record.id, options);
  const source = await read();
  if (source) return source;
  if (isDegraded()) throw new Error('本地存储暂时不可用，请稍后重试');
  if (!await getTrack(record.id)) throw new Error('这条媒体已移除，请返回首页选择其他媒体');
  return read();
}

/** Read only the manifest/file handle until the native cache reports a miss. */
export async function mediaSource(id, { size } = {}) {
  const audio = await get('audio', id, { strict: true });
  if (!audio) return null;
  // A replacement can commit while a large file is being transferred. Check
  // the durable version again before the bridge publishes the temporary file.
  const verify = async () => {
    const latest = await get('audio', id, { strict: true });
    if (latest?.storage !== audio.storage || latest?.size !== audio.size ||
        latest?.prefix !== audio.prefix || latest?.file !== audio.file) {
      throw Error('媒体文件已更换，请重新打开');
    }
  };
  if (audio.storage === 'chunks-v1') {
    if (!audio.prefix || !Number.isSafeInteger(audio.count) || audio.count < 1) {
      throw Error('视频分块清单不完整，请重新导入');
    }
    return {
      cacheKey: JSON.stringify([audio.storage, audio.prefix, audio.size ?? size]),
      size: audio.size ?? size,
      chunks: (signal) => readChunks(audio, signal, 1), verify,
    };
  }
  const opfs = audio.storage === 'opfs-v1';
  const file = opfs ? await readLibraryFile(audio) : audio;
  if (!file) return null;
  if (!['[object Blob]', '[object File]'].includes(Object.prototype.toString.call(file))) {
    throw Error('视频数据格式不受支持，请重新导入');
  }
  return {
    // Legacy Blobs have no durable version marker. Never reuse by name or size alone.
    cacheKey: JSON.stringify(opfs ? [audio.storage, audio.file, file.size] : ['blob', randomId()]),
    size: file.size, verify: opfs ? verify : undefined,
    async *chunks(signal) {
      for (let offset = 0; offset < file.size; offset += MEDIA_CHUNK) {
        signal?.throwIfAborted();
        const end = Math.min(offset + MEDIA_CHUNK, file.size);
        const bytes = await file.slice(offset, end).arrayBuffer();
        if (bytes.byteLength !== end - offset) throw new DOMException('Short media read', 'NotReadableError');
        yield bytes;
      }
    },
  };
}

async function discardMediaCache(track) {
  const app = nativeApp();
  if (!app?.nativeMediaCache) return;
  try { await app.audioPlayer.discardMediaCache({ track }); }
  catch (error) { console.warn('未能清理视频缓存', error); }
}

async function migrateChunks(id, audio, signal, onMigration) {
  if (isDegraded() || !audio.size || !globalThis.navigator?.storage?.getDirectory) return null;
  const name = (await getTrack(id))?.audio?.name;
  const staged = await writeLibraryFile({ ...audio, name }, readChunks(audio, signal),
    (written) => onMigration?.(Math.floor(written / audio.size * 100)));
  if (!staged) return null;
  let published = false;
  try {
    signal?.throwIfAborted();
    const result = await replaceTrackFiles(id, { audio: staged.manifest, migrateFrom: audio });
    published = result.changed;
    if (!published) throw new Error('媒体已变更');
    return staged.file;
  } finally {
    if (!published) await discardLibraryFile(staged.manifest);
  }
}

/** The first open of a legacy track copies it once, with at most one batch in JS memory. */
export async function audioBlob(id, { signal, onMigration } = {}) {
  const audio = await get('audio', id, { strict: true });
  signal?.throwIfAborted();
  if (audio?.storage === 'opfs-v1') return readLibraryFile(audio);
  if (audio?.storage !== 'chunks-v1') return audio;
  try {
    const file = await migrateChunks(id, audio, signal, onMigration);
    if (file) return file;
  } catch (error) {
    signal?.throwIfAborted();
    // Another tab may have retired these chunks while we were copying a batch.
    const latest = await get('audio', id, { strict: true });
    if (latest?.storage !== 'chunks-v1' || latest.prefix !== audio.prefix) return audioBlob(id, { signal, onMigration });
    // A second copy needs spare quota. Never silently rebuild a large file in RAM on failure.
    if (error.name !== 'QuotaExceededError') throw error;
    if (audio.size > 64 * 1024 * 1024) {
      throw new Error('本地空间不足，原媒体已保留。请腾出至少一份媒体文件的空间再重试');
    }
  }
  // Compatibility path for older browsers, insecure origins and manifests without a size.
  const parts = [];
  for await (const bytes of readChunks(audio, signal)) parts.push(new Blob([bytes]));
  return new Blob(parts, { type: audio.type });
}

export async function transcriptBlob(id) {
  const saved = await get('transcripts', id, { strict: true });
  return isBuffer(saved) ? new Blob([saved]) : saved;
}

/** 播放页拿到的是 blob URL; 用完记得 `URL.revokeObjectURL`. */
export async function audioUrl(id) {
  const blob = await audioBlob(id);
  return blob ? URL.createObjectURL(blob) : '';
}

async function uniqueId(base) {
  const taken = new Set((await listTracks()).map((t) => t.id));
  let id = base;
  let n = 1;
  while (taken.has(id)) {
    n += 1;
    id = n <= 99 ? `${base}-${n}` : `${base}-${Math.random().toString(36).slice(2, 8)}`;
    if (n > 99) break;
  }
  return id;
}

/** 导入一个音频或视频文件; 只写库, 不做任何分析. */
export async function createTrack(file, { title = '', lang = 'ja' } = {}) {
  if (!(file instanceof Blob) || !file.size || !isMediaFile(file)) {
    throw new Error('请选择非空的音频或视频文件');
  }
  return createPreparedTrack(file, null, { title, lang, persistent: false });
}

export async function patchTrack(id, fields) {
  return updateRecord('tracks', id, (record) => {
    const next = { ...record, id, updatedAt: now() };
    // undefined 表示「这次不改」而不是「清空」—— 展开对象会把 undefined 也盖上去
    for (const [k, v] of Object.entries(fields || {})) if (v !== undefined) next[k] = v;
    return next;
  });
}

/** 分析结果落库, 并把统计回填进元数据. */
export async function saveAnalysis(id, track, { transcriptName = '', transcriptFile = null, translations = [] } = {}) {
  const record = await getTrack(id);
  if (!record) throw new Error('媒体不存在，请重新选择');
  const stats = track.stats || {};
  const audio = track.audio || {};
  const next = { ...record,
    status: track.subtitleMode === 'plain' ? 'subtitles' : 'ready',
    error: '',
    lang: (track.lang && track.lang.code) || record.lang,
    sentences: stats.sentences || (track.sentences || []).length,
    words: stats.words || 0,
    hasWordTiming: !!track.hasWordTiming,
    duration: audio.duration || record.duration,
    transcript: transcriptName ? { name: transcriptName, at: now(), missing: !transcriptFile }
      : record.transcript,
    schemaVersion: track.schemaVersion || 0,
    updatedAt: now(),
  };
  const batches = {
    data: [{ key: id, value: track, track: id }],
    tracks: [{ key: id, value: next, track: id }],
  };
  if (transcriptFile) batches.transcripts = [{ key: id, value: await transcriptFile.arrayBuffer(), track: id }];
  if (translations.length) batches.tr = translations;
  await writeBatch(batches);
  return next;
}

async function* fileChunks(file) {
  for (let p = 0; p < file.size; p += MEDIA_CHUNK) {
    yield await file.slice(p, p + MEDIA_CHUNK).arrayBuffer();
  }
}

async function discardStaged(audio) {
  if (audio?.storage === 'chunks-v1' && audio.count) {
    const keys = Array.from({ length: audio.count }, (_, i) => `${audio.prefix}|${i}`);
    await deleteRecords({ audioChunks: keys }).catch(() => {});
  } else await discardLibraryFile(audio);
}

/** Called after a strict track read, so the initial IDB availability check has completed. */
async function stageMedia(id, file, persistent, onStage) {
  if (isDegraded()) {
    if (persistent) throw new Error('本地存储不可用，无法导入数据。请使用普通浏览模式');
    // Retain a Blob reference for this session only. Never strand OPFS files without an index.
    return file;
  }
  const progress = (bytes) => onStage?.(`正在保存聆听音频… ${Math.round(bytes / file.size * 100)}%`);
  const staged = await writeLibraryFile(file, fileChunks(file), progress);
  if (staged) return staged.manifest;
  // Safari can stall preparing compound Blobs for IDB. Keep the existing ArrayBuffer format.
  const manifest = { storage: 'chunks-v1', prefix: `${id}|${randomId()}`, count: 0, type: file.type, size: file.size };
  try {
    for await (const bytes of fileChunks(file)) {
      const key = `${manifest.prefix}|${manifest.count}`;
      await writeBatch({ audioChunks: [{ key, value: bytes, track: id }] }, { persistent: true, addOnly: true });
      manifest.count++;
      progress(Math.min(manifest.count * MEDIA_CHUNK, file.size));
    }
    return manifest;
  } catch (error) {
    await discardStaged(manifest);
    throw error;
  }
}

/** Workbench callers require persistent storage; ordinary imports also allow a memory-only session. */
export async function createPreparedTrack(file, transcript, { title = '', lang = 'ja', duration = 0, onStage, persistent = true } = {}) {
  if (!(file instanceof Blob) || !file.size || !file.name) throw new Error('缺少聆听音频');
  if (transcript && (!(transcript instanceof Blob) || !transcript.size || !SUB_RE.test(transcript.name))) {
    throw new Error('缺少有效的 JSON / SRT / VTT 字幕');
  }
  const id = await uniqueId(slugId(file.name));
  const record = { id, title: (title || file.name.replace(/\.[^.]+$/, '') || id).slice(0, 200), lang,
    status: 'new', error: '', duration, sentences: 0, words: 0, hasWordTiming: false,
    audio: { name: file.name, size: file.size, type: file.type },
    transcript: transcript ? { name: transcript.name, at: now(), missing: false } : null,
    createdAt: now(), updatedAt: now() };
  const manifest = await stageMedia(id, file, persistent, onStage);
  try {
    const batches = { tracks: [{ key: id, value: record, track: id }], audio: [{ key: id, value: manifest, track: id }] };
    if (transcript) batches.transcripts = [{ key: id, value: transcript, track: id }];
    await writeBatch(batches, { addOnly: true, persistent });
    return record;
  } catch (error) {
    await discardStaged(manifest);
    throw error;
  }
}

export const SUB_EXT = ['json', 'srt', 'vtt', 'webvtt'];
export const SUB_RE = /\.(json|srt|vtt|webvtt)$/i;

/** Save a replacement subtitle before analysis so failures can retry from the player. */
export async function savePreparedTranscript(id, file, lang) {
  const record = await getTrack(id);
  if (!record) throw new Error('媒体不存在，请重新选择');
  if (!(file instanceof Blob) || !file.size || !SUB_RE.test(file.name)) throw new Error('请选择有效的 JSON、SRT 或 VTT 字幕');
  const { subtitleTrack } = await import('./subtitles.js');
  const data = await subtitleTrack({ ...record, lang: lang || record.lang }, file);
  const next = await saveAnalysis(id, data, { transcriptName: file.name, transcriptFile: file });
  await wipeTrack(id);
  return next;
}

export const missingFiles = (records) => records.flatMap((record) =>
  ['audio', 'transcript'].filter((kind) => record[kind]?.missing)
    .map((kind) => ({ id: record.id, kind, name: record[kind].name })));

/** Filename-only backups cannot disambiguate two different files with the same name. */
export function matchFiles(records, files) {
  const wanted = missingFiles(records);
  const matches = [], ambiguous = [], unmatched = [];
  const names = new Set(files.map((f) => f.name));
  for (const name of names) {
    const picked = files.filter((f) => f.name === name);
    const targets = wanted.filter((f) => f.name === name);
    if (!targets.length) unmatched.push(name);
    else if (picked.length !== 1 || targets.length !== 1) ambiguous.push(name);
    else matches.push({ ...targets[0], file: picked[0] });
  }
  return { matches, ambiguous, unmatched };
}

/** Reattach files without changing analysis, cache keys, or the track ID. */
export async function attachFiles(id, files) {
  const record = await getTrack(id);
  if (!record) throw new Error('媒体不存在，请重新选择');
  const fields = { updatedAt: now() };
  for (const kind of ['audio', 'transcript']) {
    const file = files[kind];
    if (!file) continue;
    if (!(file instanceof Blob) || !file.name || !file.size) throw new Error('请选择非空文件');
    if (kind === 'transcript' && !SUB_RE.test(file.name)) throw new Error('请选择 JSON、SRT 或 VTT 字幕');
    if (kind === 'audio' && !isMediaFile(file)) throw new Error('请选择音频或视频文件');
    fields[kind] = { name: file.name, size: file.size, type: file.type, missing: false };
  }
  if (files.transcript?.size > 64 * 1024 * 1024) throw new Error('字幕文件不能超过 64 MiB');
  const transcript = await files.transcript?.arrayBuffer();
  const audio = files.audio ? await stageMedia(id, files.audio, true) : null;
  try {
    const result = await replaceTrackFiles(id, { fields, audio, transcript });
    if (audio) await discardMediaCache(id);
    return result.record;
  } catch (error) {
    await discardStaged(audio);
    throw error;
  }
}

/** 前端读到 `<audio>` 元数据后补一次真实时长 (字幕给的只是最后一句的结束时间). */
export async function setDuration(id, seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return null;
  const record = await getTrack(id);
  if (!record || Math.abs((record.duration || 0) - value) < 0.05) return record;
  return patchTrack(id, { duration: Math.round(value * 1000) / 1000 });
}

/**
 * 播放进度落库 —— 记住上次停下的秒数, 下次打开这条音频时接着放.
 *
 * 和 `setDuration` 一样只回填元数据: 音频与分析结果都不动, 所以首页列表读到的还是
 * 同一条记录, 删音频时它跟着一起走。`positionAt` 是写入时刻, 便于以后显示
 * 「几天前听到这里」; 进度字段不参与首页排序。
 */
export async function setPosition(id, seconds) {
  const value = Number(seconds);
  if (!id || !Number.isFinite(value) || value < 0) return null;
  const record = await getTrack(id);
  if (!record) return null;
  return patchTrack(id, { position: Math.round(value * 10) / 10, positionAt: now() });
}

/*  离开播放页时进度先同步记进 localStorage: 页面可能马上被销毁或冻结, 来不及等
    IndexedDB 事务。下次打开播放页 / 回到首页时再按写入时刻合并进库, 旧的不覆盖新的。 */
const STAGED_KEY = 'linguatrack.positions.v1';

function readStaged() {
  try {
    const raw = JSON.parse(localStorage.getItem(STAGED_KEY) || '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return new Map();
    return new Map(Object.entries(raw).filter(([, e]) => e && Number.isFinite(e.position)
      && e.position >= 0 && typeof e.at === 'string'));
  } catch { return new Map(); }
}

function writeStaged(staged) {
  try {
    if (staged.size) localStorage.setItem(STAGED_KEY, JSON.stringify(Object.fromEntries(staged)));
    else localStorage.removeItem(STAGED_KEY);
  } catch { /* 存储不可用: 只剩 IndexedDB 那一次写入 */ }
}

/** 同步记下离开时的位置; 不碰 IndexedDB. */
export function stagePosition(id, seconds) {
  const value = Number(seconds);
  if (!id || !Number.isFinite(value) || value < 0) return;
  const staged = readStaged();
  staged.set(String(id), { position: Math.round(value * 10) / 10, at: now() });
  writeStaged(staged);
}

export function dropStagedPosition(id) {
  const staged = readStaged();
  if (staged.delete(String(id))) writeStaged(staged);
}

/** 把暂存的位置合并进库; 失败的条目留到下次. */
export async function flushPositions() {
  for (const [id, entry] of readStaged()) {
    try {
      await updateRecord('tracks', id, (record) => {
        if (String(record.positionAt || '') >= entry.at) return record;   // 库里的更新
        return { ...record, position: entry.position, positionAt: entry.at, updatedAt: now() };
      });
    } catch { continue; }
    // 合并期间可能又暂存了更新的位置, 只删掉合并过的那一条。
    const latest = readStaged();
    if (latest.get(id)?.at === entry.at) { latest.delete(id); writeStaged(latest); }
  }
}

/** 彻底删掉一条音频: 音频 / 分析结果 / 元数据 / 大模型缓存 / 显示配置. */
export async function removeTrack(id) {
  if (!id) return 0;
  const n = await wipeTrackAll(id);
  await discardMediaCache(id);
  dropTrackCfg(id);
  dropStagedPosition(id);
  return n;
}
