/** 在本地合并快照和已缓存的讲解。不请求模型，不写回收藏。 */
import { get } from './store.js';
import { Track } from './track.js';
import { readFavoriteContent } from './favorite-learning.js';
import { favoriteAudioRange } from './pronunciation.js';
import { sourceSpec } from './langs.js';
import { fmtTime } from './util.js';

const join = (values, separator = ' · ') => values.filter(Boolean).join(separator);
const lines = (values, format) => (values || []).map(format).join('\n');

// Most single-word clips start and end within the same second.
function sourceTime(seconds) {
  const ms = Math.round(seconds * 1000);
  return fmtTime(ms / 1000) + '.' + String(ms % 1000).padStart(3, '0');
}

export function favoriteFields(f) {
  const info = f.learning || {};
  const lang = sourceSpec(f.lang);
  const roman = lang.layers?.roman === '原形' && f.roman === f.lemma ? '' : f.roman;
  return {
    原文: f.text, 注音: f.reading, 转写: roman, 释义: f.gloss, 词性: f.pos, 细分词性: info.posDetail,
    原形: f.lemma, 原形转写: info.lemmaRoman, 活用: info.conj, 语素拆解: info.parts,
    原句: f.kind === 'word' ? f.context : '', 译文: f.translation, 词义讲解: f.explanation,
    相关词组与形式: lines(info.forms, (v) => join([v.text, v.gloss], ' — ')),
    句子拆解: lines(info.words, (w) => join([w.text, w.reading, w.roman !== w.lemma && w.roman, w.pos, w.posDetail,
      w.lemma && '原形 ' + w.lemma, w.lemmaRoman, w.conj, w.parts])),
    大模型讲解: lines(info.explanations, (v) => join([v.question, v.answer], '\n')),
    学习笔记: f.note, 来源: join([f.title, sourceTime(f.start) + '–' + sourceTime(f.end)]),
    语言: lang.name, 目标语言: f.targetLang, 类型: f.kind === 'word' ? '单词' : '句子',
    学习状态: f.mastered ? '已掌握' : '待复习',
  };
}

function plainExport(items, format) {
  if (format === 'json') return new Blob([JSON.stringify(items, null, 2)], { type: 'application/json' });
  const fields = items.map(favoriteFields);
  if (format === 'csv') {
    // Quote every cell, including embedded newlines. Neutralize spreadsheet formulas.
    const cell = (v = '') => '"' + (/^\s*[=+\-@]/.test(v) ? "'" : '') + v.replaceAll('"', '""') + '"';
    const rows = [Object.keys(fields[0]), ...fields.map(Object.values)];
    return new Blob(['\ufeff', rows.map((row) => row.map(cell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
  }
  const flat = (s) => s.replace(/[\r\n\t]+/g, ' ').trim();
  const rows = fields.map(({ 原文, ...rest }) => {
    const back = Object.entries(rest).filter(([, value]) => value).map(([key, value]) => key + ' ' + flat(value));
    return flat(原文) + '\t' + back.join(' ｜ ');
  });
  return new Blob([rows.join('\n')], { type: 'text/plain;charset=utf-8' });
}

export async function exportFavorites(items, format, { signal, progress = () => {} } = {}) {
  if (!items.length) throw Error('请先选择收藏');
  if (!['apkg', 'json', 'txt', 'csv'].includes(format)) throw Error('不支持的导出格式');
  signal?.throwIfAborted();
  const name = `Lingua-收藏-${new Date().toISOString().replace(/[:.]/g, '-')}.${format}`;
  const groups = new Map(), entries = items.map((favorite) => ({ favorite }));
  for (const entry of entries) {
    const key = entry.favorite.track;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  const anki = format === 'apkg' ? await import('./favorites-anki.js') : null;
  const deck = anki && await anki.createDeck({ signal, progress, total: items.length });
  let done = 0;
  // One track and its media at a time, while retaining the user's sort order for the cards.
  for (const [id, group] of groups) {
    signal?.throwIfAborted();
    const data = await get('data', id, { strict: true });
    const track = data ? Track.fromData(data) : null;
    const record = deck && await get('tracks', id, { strict: true });
    for (const entry of group) {
      signal?.throwIfAborted();
      progress(`正在整理收藏 ${++done} / ${items.length}`);
      const { favorite, location } = await readFavoriteContent(entry.favorite, track);
      entry.favorite = favorite;
      if (deck) entry.fields = favoriteFields(favorite);
      if (record && !record.audio?.missing) {
        const { range, wordRange } = favoriteAudioRange(favorite, track, location, track?.duration || record.duration);
        entry.range = range;
        entry.sentenceAudio = favorite.kind === 'word' && !wordRange;
      }
    }
    if (deck) await deck.addAudio(id, group);
  }
  signal?.throwIfAborted();
  if (deck) return { name, ...await deck.finish(entries) };
  return { name, blob: plainExport(entries.map((entry) => entry.favorite), format), report: '' };
}
