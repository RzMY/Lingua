/** Only loaded for .apkg. The SQL runtime, media and ZIP creation all stay on the device. */
import { initSqlJs, Zip, ZipPassThrough } from './vendor/anki/runtime.js';
import { collectionBytes } from './anki-collection.js';
import { addTrackAudio } from './favorites-audio.js';

let sqlite;
async function loadSQLite(signal) {
  if (!sqlite) {
    const response = await fetch(new URL('js/vendor/anki/sqlite.wasm', document.baseURI), { signal });
    if (!response.ok) throw Error('无法加载本地 Anki 导出组件，请刷新后重试');
    const wasmBinary = await response.arrayBuffer();
    signal?.throwIfAborted();
    sqlite = await initSqlJs({ wasmBinary });
  }
  return sqlite;
}

export async function createDeck({ signal, progress, total }) {
  progress('正在加载 Anki 导出组件…');
  const SQL = await loadSQLite(signal);
  const chunks = [], media = {};
  let count = 0, processed = 0, size = 0;
  const zip = new Zip((error, bytes) => {
    if (error) throw error;
    size += bytes.length;
    if (size >= 0xffffffff) throw Error('Anki 文件过大，请分批导出');
    chunks.push(new Blob([bytes]));
  });
  function add(path, bytes) {
    signal?.throwIfAborted();
    const file = new ZipPassThrough(path);
    zip.add(file); file.push(bytes, true);
    return file.crc >>> 0;
  }
  function save(bytes) {
    if (count >= 65532) throw Error('Anki 音频文件过多，请分批导出');
    const index = count++, crc = add(String(index), bytes);
    media[index] = `lingua_${crc.toString(16)}_${bytes.length}.mp3`;
    return `[sound:${media[index]}]`;
  }
  return {
    addAudio: (id, group) => addTrackAudio(id, group, { signal, save,
      onEntry: () => progress(`正在处理发音 ${++processed} / ${total}`) }),
    async finish(entries) {
      const bytes = await collectionBytes(SQL, entries, { signal, progress });
      add('collection.anki2', bytes);
      add('media', new TextEncoder().encode(JSON.stringify(media)));
      zip.end();
      const missing = entries.filter((entry) => !entry.original).length;
      const fallback = entries.filter((entry) => !entry.standard).length;
      const report = [missing && `${missing} 条原文音频缺失或无法截取。`,
        fallback && `${fallback} 条标准发音使用 Anki 朗读，需设备支持对应语言。`].filter(Boolean).join('');
      return { blob: new Blob(chunks, { type: 'application/octet-stream' }), report };
    },
  };
}
