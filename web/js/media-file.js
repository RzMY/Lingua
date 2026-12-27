/** Persistent originals live in a separate OPFS directory from workbench scratch files. */
import { randomId } from './util.js';

const LIBRARY = 'lingua-library';
export const MEDIA_CHUNK = 1024 * 1024;

async function storageRoot() {
  const storage = globalThis.navigator?.storage;
  if (!storage?.getDirectory) throw new Error('当前环境无法访问本地媒体文件，请使用支持 OPFS 的浏览器');
  return storage.getDirectory();
}

async function libraryDirectory(create = false) {
  return (await storageRoot()).getDirectoryHandle(LIBRARY, { create });
}

function playbackFile(file, { size, type }) {
  if (size && !file.size) throw new DOMException('Empty file snapshot', 'NotReadableError');
  if (!size || file.size !== size) throw new Error('媒体文件大小不符，请重新导入');
  // OPFS infers the MIME type from the extension. A slice can override it without reading bytes.
  return type && type !== file.type ? file.slice(0, size, type) : file;
}

export async function readLibraryFile(manifest) {
  const root = await storageRoot();
  let handle;
  try {
    const dir = await root.getDirectoryHandle(LIBRARY);
    handle = await dir.getFileHandle(manifest.file);
  } catch (error) {
    // Only a failed name lookup indicates absence. A stale handle, unavailable
    // root or failed snapshot must be reopened, not reported as a lost original.
    if (error.name === 'NotFoundError') return undefined;
    throw error;
  }
  return playbackFile(await handle.getFile(), manifest);
}

/** Only discard unpublished files, or superseded ones after the IDB transaction commits. */
export async function discardLibraryFile(manifest) {
  if (manifest?.storage !== 'opfs-v1') return;
  try { await (await libraryDirectory()).removeEntry(manifest.file); }
  catch (error) {
    if (error.name !== 'NotFoundError') console.warn('未能清理本地媒体文件', error);
  }
}

/** Return null only when OPFS cannot be opened. Do not retry a partial write in a different store. */
export async function writeLibraryFile({ name, size, type }, chunks, onStage) {
  const extension = /\.[a-z0-9]{1,10}$/i.exec(name || '')?.[0] || '';
  const manifest = { storage: 'opfs-v1', file: randomId() + extension, size, type };
  let dir, handle, stream;
  try {
    dir = await libraryDirectory(true);
    handle = await dir.getFileHandle(manifest.file, { create: true });
    stream = await handle.createWritable();
  } catch (error) {
    if (handle) await dir.removeEntry(manifest.file).catch(() => {});
    if (error.name === 'QuotaExceededError') throw error;
    return null;
  }
  try {
    let written = 0;
    for await (const bytes of chunks) {
      await stream.write(bytes);
      written += bytes.byteLength;
      onStage?.(written);
    }
    await stream.close();
    stream = null;
    const file = playbackFile(await handle.getFile(), manifest);
    return { manifest, file };
  } catch (error) {
    if (stream) await stream.abort().catch(() => {});
    await dir.removeEntry(manifest.file).catch(() => {});
    throw error;
  }
}

/** Temporary disk-backed media, with bounded Blob parts where OPFS is unavailable. */
export async function mediaWriter(name, type, signal) {
  let directory, handle, stream, tempName;
  const parts = [];
  try {
    if (navigator.storage?.getDirectory) {
      directory = await navigator.storage.getDirectory();
      tempName = 'lingua-media-' + randomId();
      handle = await directory.getFileHandle(tempName, { create: true });
      stream = await handle.createWritable();
    }
  } catch {
    if (directory && tempName) await directory.removeEntry(tempName).catch(() => {});
    directory = handle = stream = null;
  }
  const release = async () => {
    if (directory) { await directory.removeEntry(tempName).catch(() => {}); directory = null; }
  };
  return {
    async write(blob) {
      for (let p = 0; p < blob.size; p += MEDIA_CHUNK) {
        signal?.throwIfAborted();
        // Flatten slice graphs before storage; never hand IndexedDB references to the video.
        const bytes = await blob.slice(p, p + MEDIA_CHUNK).arrayBuffer();
        signal?.throwIfAborted();
        if (stream) await stream.write(bytes);
        else parts.push(new Blob([bytes]));
      }
    },
    async finish() {
      signal?.throwIfAborted();
      if (stream) { await stream.close(); stream = null; }
      const file = new File(handle ? [await handle.getFile()] : parts, name, { type });
      parts.length = 0;
      return { file, release };
    },
    async abort() {
      if (stream) await stream.abort().catch(() => {});
      parts.length = 0; await release();
    },
  };
}

export async function materializeMedia(file, { signal, onStage = () => {} } = {}) {
  const writer = await mediaWriter(file.name, file.type, signal);
  try {
    for (let p = 0; p < file.size; p += MEDIA_CHUNK) {
      onStage(`正在整理音频文件… ${Math.round(p / file.size * 100)}%`);
      await writer.write(file.slice(p, p + MEDIA_CHUNK));
    }
    const result = await writer.finish();
    if (signal?.aborted) { await result.release(); signal.throwIfAborted(); }
    return result;
  } catch (err) { await writer.abort(); throw err; }
}
