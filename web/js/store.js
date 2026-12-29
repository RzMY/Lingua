/**
 * IndexedDB —— 前端是唯一的数据持有者.
 *
 * 前后端分离后, 后端不存任何东西, 所以这里既要放**大模型缓存** (译文 / 单词卡片 /
 * 讲解对话), 也要放**媒体库** (本地文件清单或分块 / 分析结果 / 曲目元数据)。两类分开:
 *
 * * `CACHE_STORES` —— 可以随时清掉, 清了只是重新烧 token;
 * * `LIB_STORES`   —— 用户的资产, 只有显式删除音频时才动。
 *
 * 两条硬要求照旧: 各环节都缓存, 避免重复运算与重复调用; 各音频之间数据隔离 ——
 * 缓存键一律以 `trackId|` 开头, 值里带 `track` 字段做索引, 删一条音频能把它的东西
 * 整片清掉, 不会误伤别的音频。
 *
 * IndexedDB 不可用时退化成内存 Map, 只允许临时导入小文件, 首页提示刷新后数据会丢失。
 *
 * 所有事务都经 `transact` 登记。页面进入往返缓存 (bfcache) 时, WebKit 不会中止该文档
 * 里没结束的事务: success 事件停在冻结的任务队列里, 事务不提交也不释放锁, 同源其他
 * 页面的读写只能一直排队。所以 `pagehide(persisted)` 时中止进行中的事务并暂停新事务,
 * `pageshow` 后整体重跑; 事务长时间没有任何进展就中止并报错, 不让读写无限挂起。
 */

import { discardLibraryFile } from './media-file.js';

const DB_NAME = 'linguatrack';
const DB_VER = 6;
const STALL_MS = 15000;            // 事务这么久没有进展就放弃 (只在页面可见时计时)
const READ_FAIL = '本地数据读取失败，请重试';
const WRITE_FAIL = '本地数据保存失败，请重试';

/** 大模型缓存 (键 = `trackId|…`). */
export const CACHE_STORES = ['tr', 'word', 'chat', 'kv'];
/** 音频库 (键 = trackId): 元数据 / 音频 / 分析结果 / 字幕原件. */
export const LIB_STORES = ['tracks', 'audio', 'audioChunks', 'data', 'transcripts'];
/** 收藏是独立的用户资产, 删除源媒体或清缓存时保留。 */
// Downloadable voices are device assets, independent of lessons, caches and JSON backups.
export const STORES = [...CACHE_STORES, ...LIB_STORES, 'favorites', 'voicePacks', 'voicePackMeta'];

const mem = new Map(STORES.map((s) => [s, new Map()]));
let degraded = false;
let conn = null, current = null;   // 打开中或已打开的连接 Promise / 已打开的连接
let recoveryFrame = null;
let canDegrade = true;             // 一旦连过库或确认服务故障, 本页后续只能重连原库
const MEMORY = Symbol('memory');   // transact 的结果: 本次走内存降级
const REPLAY = Symbol('replay');   // 事务被页面冻结打断, 恢复后重跑

export const isDegraded = () => degraded;

// WebKit can report an internal server error on the open in flight when
// Networking exits. The *next* open identifies whether the connection was lost.
const serverError = (error) => error?.name === 'UnknownError'
  && /\bAn internal error was encountered in the Indexed Database server\b/i.test(error.message);

// 只标记明确的断连，保留原生异常和出错阶段供诊断；是否重载由界面决定。
function storeFailure(cause, phase) {
  if (cause?.name !== 'UnknownError' || !/\bConnection to Indexed Database server lost\b/i.test(cause.message)) {
    return cause;
  }
  return Object.assign(new Error(cause.message, { cause }), {
    name: cause.name, code: 'STORE_CONNECTION_LOST', phase,
  });
}

function busy(phase) {
  const error = new Error('本地存储暂时没有响应，请稍后重试');
  error.name = 'StoreBusyError';
  error.phase = phase;
  return error;
}
// ---------------------------------------------------------------- 页面生命周期

let frozen = false, epoch = 0;
let thawWaiters = [];
const live = new Map();            // 进行中的事务 -> 中止并转为重跑
const dogs = new Set();            // 正在计时的停滞检测

const thawed = () => new Promise((resolve) => { thawWaiters.push(resolve); });

if (typeof addEventListener === 'function') {
  addEventListener('pagehide', (event) => {
    // persisted=false 时文档随即销毁, 浏览器自己会中止事务。
    if (!event.persisted) return;
    frozen = true;
    epoch++;
    for (const interrupt of [...live.values()]) interrupt();
  });
  addEventListener('pageshow', () => {
    if (!frozen) return;
    frozen = false;
    const waiters = thawWaiters;
    thawWaiters = [];
    for (const resolve of waiters) resolve();
  });
}
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  // 后台时进程可能被挂起, 计时器回到前台立即触发; 只统计页面可见的时间。
  document.addEventListener('visibilitychange', () => {
    for (const dog of dogs) dog.sync();
  });
}

const isHidden = () => typeof document !== 'undefined' && !!document.hidden;

/** 停滞检测: `poke` 重新计时, 超过 ms 没有进展就调用 onStall. */
function watchdog(ms, onStall) {
  let timer = 0, stopped = !ms;
  const clear = () => { if (timer) { clearTimeout(timer); timer = 0; } };
  const arm = () => {
    clear();
    if (stopped || isHidden()) return;
    timer = setTimeout(() => {
      timer = 0;
      if (stopped) return;
      stopped = true;
      dogs.delete(dog);
      onStall();
    }, ms);
  };
  const dog = {
    poke: arm,
    sync: arm,
    stop() { stopped = true; clear(); dogs.delete(dog); },
  };
  if (!stopped) { dogs.add(dog); arm(); }
  return dog;
}

// ---------------------------------------------------------------- 连接

function forget(db) {
  if (db && current !== db) return;
  current = null;
  conn = null;
}

function retire(db) {
  forget(db);
  try { db?.close(); } catch { /* 连接已经关闭 */ }
}

function openDatabase(factory, recovering = false) {
  return new Promise((resolve, reject) => {
    const request = factory.open(DB_NAME, DB_VER);
    let abandoned = false;
    // 被其他页面的旧连接挡住 (blocked) 时继续等待, 超时才放弃, 不再当成存储不可用。
    const dog = watchdog(STALL_MS, () => { abandoned = true; reject(busy('open')); });
    request.onupgradeneeded = (event) => {
      // A partitioned or otherwise empty recovery context is not the user's library.
      if (abandoned || (recovering && !event.oldVersion)) { request.transaction.abort(); return; }
      const db = request.result;
      // 升级只新增 store: v2 音频库, v3 字幕原件, v4 音频分块, v5 收藏。
      for (const name of STORES) {
        if (db.objectStoreNames.contains(name)) continue;
        const os = db.createObjectStore(name);
        os.createIndex('track', 'track', { unique: false });
      }
    };
    request.onsuccess = () => {
      dog.stop();
      const db = request.result;
      if (abandoned) { db.close(); return; }
      resolve(db);
    };
    request.onerror = () => { dog.stop(); reject(request.error || new Error('open failed')); };
  });
}

// After a WebKit storage-process exit even a new open() on the document's
// IDBFactory can be permanently disconnected. A blank same-origin document
// has a fresh factory. Keep it alive for the connection, without navigating
// the player, interrupting playback or touching drafts on the home page.
async function openConnection() {
  try { return await openDatabase(indexedDB); }
  catch (cause) {
    if (serverError(cause)) {
      canDegrade = false;
      if (frozen) throw cause;
      try { return await openDatabase(indexedDB); }
      catch (next) {
        // An aborted probe doesn't mean the caller cancelled the original operation.
        if (next?.name !== 'AbortError') cause = next;
      }
    }
    const error = storeFailure(cause, 'open');
    if (error?.code !== 'STORE_CONNECTION_LOST') throw error;
    canDegrade = false;
    if (frozen || !globalThis.document?.body) throw error;
    recoveryFrame?.remove();
    recoveryFrame = null;
    const frame = document.createElement('iframe');
    frame.hidden = true;
    try {
      document.body.append(frame);
      const db = await openDatabase(frame.contentWindow.indexedDB, true);
      recoveryFrame = frame;
      return db;
    } catch {
      frame.remove();
      throw error;
    }
  }
}

// Share recovery with all pending transactions.
function connect() {
  if (conn) return conn;
  const startedAt = epoch;
  const attempt = openConnection().then((db) => {
    db.onversionchange = () => retire(db);
    db.onclose = () => forget(db);
    canDegrade = false;
    if (conn === attempt) current = db;
    return db;
  }).catch((error) => {
    if (conn === attempt) conn = null;
    // An aborted first open is transient. Later operations must reopen the same library.
    if (error?.name === 'AbortError') canDegrade = false;
    if (canDegrade && startedAt === epoch && error?.name !== 'StoreBusyError') degraded = true;
    throw error;
  });
  conn = attempt;
  return attempt;
}

// ---------------------------------------------------------------- 事务

/**
 * 在一个事务里运行 setup, 返回结果; 降级时返回 MEMORY, 由调用方改用内存 Map。
 *
 * setup(transaction, ctx) 同步发出请求, 返回 `() => 结果` (事务提交后读取), 或在请求
 * 回调里调用 `ctx.done(结果)` 提前给出读结果。`ctx.request` 登记成功回调并计入进展;
 * `ctx.fail` 中止事务并以该错误结束; `ctx.undo` 登记事务未提交时要撤销的副作用。
 * 被页面冻结打断的事务在 pageshow 后整体重跑, 所以 setup 必须可以重复执行。
 */
async function transact(stores, mode, setup, { timeoutMs = STALL_MS, fallback = READ_FAIL } = {}) {
  let retried = false;
  for (;;) {
    if (degraded) return MEMORY;
    if (frozen) { await thawed(); continue; }
    const startedAt = epoch;
    let db;
    try { db = await connect(); }
    catch (error) {
      if (degraded) return MEMORY;
      if (startedAt !== epoch) continue;            // 打开过程被页面冻结打断, 恢复后再试
      throw error;
    }
    if (frozen) continue;
    let outcome;
    try { outcome = await once(db, stores, mode, setup, timeoutMs, fallback); }
    catch (error) {
      // 连接被版本变更或存储进程重启断开: 换一个连接重试一次。
      if (!retried && (error?.name === 'InvalidStateError' || error?.name === 'UnknownError')) {
        retried = true;
        retire(db);
        continue;
      }
      throw storeFailure(error, 'transaction');
    }
    if (outcome !== REPLAY) return outcome;
  }
}

function once(db, stores, mode, setup, timeoutMs, fallback) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(stores, mode);
    const undo = [];
    let settled = false, failure, read = null;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      dog.stop();
      live.delete(transaction);
      settle(value);
    };
    const tryAbort = () => {
      try { transaction.abort(); return true; }
      catch { return false; }                      // 已在提交, 等它自己结束
    };
    // 撤销登记过的副作用; 撤销本身失败时返回那个错误。
    const rollback = () => {
      let error;
      for (const fn of undo.splice(0).reverse()) {
        try { fn(); } catch (err) { error ||= err; }
      }
      return error;
    };
    const dog = watchdog(timeoutMs, () => {
      if (settled || !tryAbort()) return;
      const error = rollback();
      retire(db);
      finish(reject, error || busy('transaction'));
    });
    // pagehide: 立刻中止, 释放锁, 页面恢复后由 transact 重跑。
    live.set(transaction, () => {
      if (settled || !tryAbort()) return;
      const error = rollback();
      if (error) finish(reject, error);
      else finish(resolve, REPLAY);
    });
    transaction.oncomplete = () => {
      dog.stop();
      live.delete(transaction);
      if (settled || !read) return;
      try { finish(resolve, read()); }
      catch (error) { finish(reject, error); }
    };
    transaction.onabort = () => {
      const error = rollback();
      finish(reject, error || failure || transaction.error || new Error(fallback));
    };
    const ctx = {
      request(req, onSuccess) {
        req.onsuccess = (event) => {
          if (settled) return;
          dog.poke();
          if (!onSuccess) return;
          try { onSuccess(req.result, event); }
          catch (error) { ctx.fail(error); }
        };
        return req;
      },
      done(value) { finish(resolve, value); },
      fail(error) {
        if (settled) return;
        failure ||= error;
        if (!tryAbort()) finish(reject, failure);
      },
      undo(fn) { if (typeof fn === 'function') undo.push(fn); },
    };
    try {
      const out = setup(transaction, ctx);
      if (typeof out === 'function') read = out;
    } catch (error) { ctx.fail(error); }
  });
}
// ---------------------------------------------------------------- 读写

/** strict 读取失败时抛错; 非 strict 的缓存读取失败按未命中处理. */
export async function get(store, key, { strict = false } = {}) {
  let row;
  try {
    row = await transact(store, 'readonly', (t, ctx) => {
      ctx.request(t.objectStore(store).get(key), (value) => ctx.done(value));
    });
  } catch (error) {
    if (strict) throw error;
    return undefined;
  }
  if (row === MEMORY) return mem.get(store).get(key);
  return row == null ? undefined : row.v;
}

/** 一次拿多把 key; 命中的写进 out (Map), 返回 out. */
export async function getMany(store, keys, out = new Map(), { strict = false } = {}) {
  if (!keys.length) return out;
  let hits;
  try {
    hits = await transact(store, 'readonly', (t, ctx) => {
      const os = t.objectStore(store), found = new Map();
      for (const k of keys) {
        ctx.request(os.get(k), (row) => { if (row != null && row.v !== undefined) found.set(k, row.v); });
      }
      return () => found;
    });
  } catch (error) {
    if (strict) throw error;
    return out;
  }
  if (hits === MEMORY) {
    const bag = mem.get(store);
    for (const k of keys) if (bag.has(k)) out.set(k, bag.get(k));
    return out;
  }
  for (const [k, v] of hits) out.set(k, v);
  return out;
}

/** 取一个 store 里的全部值 (音频库列表用). */
export async function values(store, { strict = false } = {}) {
  let rows;
  try {
    rows = await transact(store, 'readonly', (t, ctx) => {
      const req = t.objectStore(store).getAll();
      ctx.request(req, () => ctx.done(req.result));
    });
  } catch (error) {
    if (strict) throw error;
    return [];
  }
  if (rows === MEMORY) return [...mem.get(store).values()];
  return (rows || []).map((row) => row && row.v).filter((v) => v !== undefined);
}

/** 缓存写入: 失败只是下次重算, 不打断调用方. 用户资产走 writeBatch / updateRecord. */
export async function put(store, key, value, track = '') {
  try {
    const out = await transact(store, 'readwrite', (t, ctx) => {
      ctx.request(t.objectStore(store).put({ v: value, track, at: Date.now() }, key));
      return () => true;
    }, { fallback: WRITE_FAIL });
    if (out === MEMORY) mem.get(store).set(key, value);
  } catch { /* 缓存写入失败不影响功能 */ }
}

export async function del(store, key) {
  try {
    const out = await transact(store, 'readwrite', (t, ctx) => {
      ctx.request(t.objectStore(store).delete(key));
      return () => true;
    }, { fallback: WRITE_FAIL });
    if (out === MEMORY) mem.get(store).delete(key);
  } catch { /* 尽力删除; 用户资产的删除走 wipeTrackAll */ }
}

/** Explicit asset deletion must report transaction failures. */
export async function deleteRecords(batches) {
  const names = Object.keys(batches);
  const out = await transact(names, 'readwrite', (t, ctx) => {
    for (const name of names) for (const key of batches[name]) ctx.request(t.objectStore(name).delete(key));
    return () => undefined;
  }, { fallback: '本地数据删除失败，请重试' });
  if (out === MEMORY) for (const name of names) for (const key of batches[name]) mem.get(name).delete(key);
}

/** Remove a voice and its shared model only after the last style, in one transaction.
 * Inspect small completion markers, never load model buffers just to delete them.
 */
export async function deleteVoiceAssets(id, sharedKey) {
  const out = await transact(['voicePacks', 'voicePackMeta'], 'readwrite', (t, ctx) => {
    const meta = t.objectStore('voicePackMeta'), assets = t.objectStore('voicePacks');
    let sharedRemoved = false;
    ctx.request(meta.getAll(), (rows) => {
      const other = rows.some((row) => row.v?.id !== id && row.v?.group === sharedKey);
      ctx.request(assets.delete(id)); ctx.request(meta.delete(id));
      if (!other) { ctx.request(assets.delete(sharedKey)); ctx.request(meta.delete(sharedKey)); sharedRemoved = true; }
    });
    return () => sharedRemoved;
  }, { fallback: '语音包删除失败，请重试' });
  if (out !== MEMORY) return out;
  const meta = mem.get('voicePackMeta'), assets = mem.get('voicePacks');
  const other = [...meta.values()].some((row) => row.id !== id && row.group === sharedKey);
  meta.delete(id); assets.delete(id);
  if (!other) { meta.delete(sharedKey); assets.delete(sharedKey); }
  return !other;
}
/** Backup reads must fail explicitly and share one consistent transaction. */
export async function snapshot(names) {
  const out = await transact(names, 'readonly', (t, ctx) => {
    const rows = Object.fromEntries(names.map((name) => [name, []]));
    for (const name of names) {
      const request = t.objectStore(name).openCursor();
      ctx.request(request, (cursor) => {
        if (!cursor) return;
        const row = cursor.value;
        if (!row || !Object.hasOwn(row, 'v')) { ctx.fail(new Error('读取备份数据失败')); return; }
        rows[name].push({ key: cursor.key, value: row.v, track: row.track || '', at: row.at || 0 });
        cursor.continue();
      });
    }
    return () => rows;
  }, { fallback: '读取备份数据失败' });
  if (out !== MEMORY) return out;
  return Object.fromEntries(names.map((name) => [name,
    [...mem.get(name)].map(([key, value]) => ({
      key, value: structuredClone(value), track: String(key).split('|')[0], at: 0,
    })),
  ]));
}

/** beforeCommit is synchronous and may return a rollback for localStorage changes. */
export async function writeBatch(batches, { addOnly = false, persistent = false, beforeCommit, timeoutMs = STALL_MS } = {}) {
  const names = Object.keys(batches);
  if (!names.length) throw new Error('没有指定存储区');
  const out = await transact(names, 'readwrite', (t, ctx) => {
    for (const name of names) {
      const os = t.objectStore(name);
      for (const row of batches[name]) {
        const value = { v: row.value, track: row.track || '', at: row.at ?? Date.now() };
        ctx.request(addOnly ? os.add(value, row.key) : os.put(value, row.key));
      }
    }
    // Keep localStorage writes inside an active transaction, after every IDB write succeeds.
    ctx.request(t.objectStore(names[0]).get('__backup_commit__'), () => {
      if (beforeCommit) ctx.undo(beforeCommit());
    });
    return () => undefined;
  }, { timeoutMs, fallback: WRITE_FAIL });
  if (out !== MEMORY) return;
  if (persistent) throw new Error('本地存储不可用，无法导入数据。请使用普通浏览模式');
  const next = new Map();
  for (const name of names) {
    const bag = new Map(mem.get(name));
    for (const row of batches[name]) {
      if (addOnly && bag.has(row.key)) throw new Error('数据已存在，请重新导入');
      if (name === 'audio' && row.value instanceof Blob) {
        let bytes = row.value.size;
        for (const [key, media] of bag) if (key !== row.key) bytes += media?.size || 0;
        if (bytes > 64 * 1024 * 1024) throw new Error('本地存储不可用，临时媒体合计不能超过 64 MiB。请使用普通浏览模式');
      }
      bag.set(row.key, structuredClone(row.value));
    }
    next.set(name, bag);
  }
  if (beforeCommit) beforeCommit();
  for (const [name, bag] of next) mem.set(name, bag);
}

/** Publish already-staged media. Repair merges into the latest track. Migration only swaps
 * the exact manifest it copied. Both retire the old chunks in the same transaction.
 */
export async function replaceTrackFiles(id, { fields, audio, transcript, migrateFrom }) {
  const names = [];
  if (fields) names.push('tracks');
  if (audio) names.push('audio', 'audioChunks');
  if (transcript) names.push('transcripts');
  const result = await transact(names, 'readwrite', (t, ctx) => {
    let record, previous, changed = false;
    const putFile = (name, v) => ctx.request(t.objectStore(name).put({ v, track: id, at: Date.now() }, id));
    if (fields) ctx.request(t.objectStore('tracks').get(id), (row) => {
      if (!row) throw new Error('媒体不存在，请重新选择');
      record = { ...row.v, ...fields };
      putFile('tracks', record);
    });
    if (transcript) putFile('transcripts', transcript);
    if (audio) ctx.request(t.objectStore('audio').get(id), (row) => {
      const old = row?.v;
      if (migrateFrom && (old?.storage !== 'chunks-v1' || old.prefix !== migrateFrom.prefix)) return;
      previous = old;
      putFile('audio', audio);
      changed = true;
      if (old?.storage === 'chunks-v1') {
        const chunks = t.objectStore('audioChunks');
        for (let i = 0; i < old.count; i++) ctx.request(chunks.delete(`${old.prefix}|${i}`));
      }
    });
    return () => ({ record, previous, changed });
  }, { fallback: WRITE_FAIL });
  if (result === MEMORY) throw new Error('本地存储不可用，无法导入数据。请使用普通浏览模式');
  await discardLibraryFile(result.previous);
  return result;
}

/** Read and change an existing record in ONE transaction; change must be synchronous.
 * Separate get/put transactions can lose a rename when a player writes its old title
 * back with a new position. IndexedDB serializes this transaction across documents.
 * Returning the same object from change skips the write.
 */
export async function updateRecord(store, key, change, { timeoutMs = STALL_MS } = {}) {
  const out = await transact(store, 'readwrite', (t, ctx) => {
    const os = t.objectStore(store);
    let next = null;
    ctx.request(os.get(key), (row) => {
      if (!row) return;
      next = change(row.v);
      if (next !== row.v) ctx.request(os.put({ ...row, v: next, at: Date.now() }, key));
    });
    return () => next;
  }, { timeoutMs, fallback: WRITE_FAIL });
  if (out !== MEMORY) return out;
  const bag = mem.get(store);
  if (!bag.has(key)) return null;
  const next = change(structuredClone(bag.get(key)));
  bag.set(key, structuredClone(next));
  return next;
}

/** 原子地新增、修改或删除用户记录。change(null) 表示未命中, 返回 null 表示删除。
 * 与缓存 put/del 不同, 等待事务提交并把失败交给界面处理。
 */
export async function mutateRecord(store, key, change) {
  const out = await transact(store, 'readwrite', (t, ctx) => {
    const os = t.objectStore(store);
    let next;
    ctx.request(os.get(key), (row) => {
      next = change(row?.v ?? null);
      if (next === null) { if (row) ctx.request(os.delete(key)); }
      else if (next !== row?.v) ctx.request(os.put({ v: next, track: next.track || '', at: Date.now() }, key));
    });
    return () => next;
  }, { fallback: WRITE_FAIL });
  if (out !== MEMORY) return out;
  const bag = mem.get(store);
  const next = change(structuredClone(bag.get(key) ?? null));
  if (next === null) bag.delete(key);
  else bag.set(key, structuredClone(next));
  return next;
}
/** 删掉某条音频的**大模型缓存** (不动音频本体); 返回删除条数. */
export const wipeTrack = (track) => removeTrackData(track, CACHE_STORES);

/** 删掉某条音频的全部数据 (音频 / 分析结果 / 元数据 / 缓存). */
export const wipeTrackAll = (track) => removeTrackData(track, [...CACHE_STORES, ...LIB_STORES]);

async function removeTrackData(track, stores) {
  if (!track) return 0;
  // One transaction avoids a partially deleted library and waits for durable completion.
  // Older stores can lack the track index or contain rows without its indexed field.
  const out = await transact(stores, 'readwrite', (t, ctx) => {
    let count = 0, media;
    for (const store of stores) {
      const os = t.objectStore(store);
      const deleted = new Set();
      const remove = (key) => {
        if (deleted.has(key)) return;
        deleted.add(key); os.delete(key); count++;
      };
      // Capture the actual file being removed, serialized with repairs and migrations.
      // Reading a legacy Blob reference does not read its bytes. Never fetch audioChunks.
      if (store === 'audio') ctx.request(os.get(track), (row) => { media = row?.v; });
      ctx.request(os.getKey(track), (key) => { if (key !== undefined) remove(key); });
      const cursors = [os.openKeyCursor(IDBKeyRange.bound(track + '|', track + '|\uffff'))];
      if (os.indexNames.contains('track')) cursors.push(os.index('track').openKeyCursor(IDBKeyRange.only(track)));
      for (const request of cursors) {
        ctx.request(request, (cursor) => {
          if (!cursor) return;
          remove(cursor.primaryKey); cursor.continue();
        });
      }
    }
    return () => ({ count, media });
  }, { fallback: '删除未完成，请重试' });
  if (out !== MEMORY) {
    await discardLibraryFile(out.media);
    return out.count;
  }
  let count = 0;
  for (const store of stores) {
    const bag = mem.get(store);
    for (const key of [...bag.keys()]) {
      if (key === track || String(key).startsWith(track + '|')) { bag.delete(key); count++; }
    }
  }
  return count;
}

/** 每个 store 的条数, 设置页里显示. */
export async function stats() {
  const out = await transact(STORES, 'readonly', (t, ctx) => {
    const counts = {};
    for (const store of STORES) {
      ctx.request(t.objectStore(store).count(), (n) => { counts[store] = n || 0; });
    }
    return () => counts;
  });
  if (out !== MEMORY) return out;
  return Object.fromEntries(STORES.map((store) => [store, mem.get(store).size]));
}

/** 只清大模型缓存; 音频库不动. */
export async function clearAll() {
  const out = await transact(CACHE_STORES, 'readwrite', (t, ctx) => {
    for (const store of CACHE_STORES) ctx.request(t.objectStore(store).clear());
    return () => undefined;
  }, { fallback: '缓存清空失败，请重试' });
  if (out === MEMORY) for (const store of CACHE_STORES) mem.get(store).clear();
}

/** 浏览器给这个源的存储配额与已用量 (拿不到就返回 0). */
export async function usage() {
  try {
    const est = await navigator.storage.estimate();
    return { used: est.usage || 0, quota: est.quota || 0 };
  } catch {
    return { used: 0, quota: 0 };
  }
}
