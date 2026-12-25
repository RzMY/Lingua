/** Anki 的兼容牌组格式，schema 11，UTF-8 字段使用 U+001F 分隔。 */
import { hash53 } from './util.js';
import { renderMarkdown } from './md.js';
import { sourceSpec } from './langs.js';

const DECK = 1724568010100;
const schema = `
CREATE TABLE col (id integer PRIMARY KEY, crt integer NOT NULL, mod integer NOT NULL, scm integer NOT NULL,
  ver integer NOT NULL, dty integer NOT NULL, usn integer NOT NULL, ls integer NOT NULL, conf text NOT NULL,
  models text NOT NULL, decks text NOT NULL, dconf text NOT NULL, tags text NOT NULL);
CREATE TABLE notes (id integer PRIMARY KEY, guid text NOT NULL, mid integer NOT NULL, mod integer NOT NULL,
  usn integer NOT NULL, tags text NOT NULL, flds text NOT NULL, sfld integer NOT NULL, csum integer NOT NULL,
  flags integer NOT NULL, data text NOT NULL);
CREATE TABLE cards (id integer PRIMARY KEY, nid integer NOT NULL, did integer NOT NULL, ord integer NOT NULL,
  mod integer NOT NULL, usn integer NOT NULL, type integer NOT NULL, queue integer NOT NULL, due integer NOT NULL,
  ivl integer NOT NULL, factor integer NOT NULL, reps integer NOT NULL, lapses integer NOT NULL, left integer NOT NULL,
  odue integer NOT NULL, odid integer NOT NULL, flags integer NOT NULL, data text NOT NULL);
CREATE TABLE revlog (id integer PRIMARY KEY, cid integer NOT NULL, usn integer NOT NULL, ease integer NOT NULL,
  ivl integer NOT NULL, lastIvl integer NOT NULL, factor integer NOT NULL, time integer NOT NULL, type integer NOT NULL);
CREATE TABLE graves (usn integer NOT NULL, oid integer NOT NULL, type integer NOT NULL);
CREATE INDEX ix_notes_usn ON notes(usn);
CREATE INDEX ix_cards_usn ON cards(usn);
CREATE INDEX ix_revlog_usn ON revlog(usn);
CREATE INDEX ix_cards_nid ON cards(nid);
CREATE INDEX ix_cards_sched ON cards(did,queue,due);
CREATE INDEX ix_revlog_cid ON revlog(cid);
CREATE INDEX ix_notes_csum ON notes(csum);`;

const css = `
.card { font: 18px/1.6 -apple-system, "Segoe UI", sans-serif; text-align: left; color: #222b20; background: #f8f9f4; }
.card.nightMode, .nightMode .card { color: #e2e9da; background: #20251e; }
.lt { max-width: 38em; margin: 0 auto; padding: 12px; overflow-wrap: anywhere; }
.lt-head { text-align: center; margin-top: 1em; }
.lt-title { font-size: 1.6em; font-weight: 700; line-height: 1.4; margin: .45em 0; }
.lt-meta, .lt-label { opacity: .72; font-size: .78em; }
.lt-sound { display: inline-block; margin: 0 8px; font-size: .85em; }
.lt-sound .replay-button { vertical-align: middle; }
.lt-answer { border-top: 1px solid rgba(128,140,115,.35); margin-top: 1.2em; padding-top: .6em; }
.lt-section { margin: .8em 0; }
.lt-label { display: block; font-weight: bold; }
.lt-gloss { font-size: 1.2em; font-weight: 600; }
.lt-note { padding: .7em 1em; border-radius: 12px; background: rgba(112,152,75,.14); }
.lt p, .lt pre { margin: .3em 0; white-space: pre-wrap; }
.lt h2, .lt h3, .lt h4, .lt h5 { font-size: 1em; margin: .6em 0 .2em; }
.lt ul, .lt ol { padding-left: 1.4em; }`;

// Only trusted template markup can create media references or Anki directives.
const clean = (v) => String(v ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
const escape = (v) => clean(v).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('[', '&#91;').replace(/\r\n?|\n/g, '<br>');

function explanations(values) {
  const block = document.createElement('div');
  for (const { question, answer } of values) {
    if (question) {
      const q = document.createElement('strong'); q.textContent = clean(question); block.append(q);
    }
    block.append(renderMarkdown(clean(answer)));
  }
  return block.innerHTML.replaceAll('[', '&#91;');
}

function localeFor(code) {
  try {
    const locale = new Intl.Locale(code.replaceAll('_', '-')).maximize();
    if (/^[a-z]{2,8}$/.test(locale.language) && /^[A-Z]{2}$/.test(locale.region)) {
      return locale.language + '_' + locale.region;
    }
  } catch { /* 非标准语言标识不能插入模板。 */ }
  return '';
}

function model(id, locale, fields, f, mod) {
  const qfmt = `<div class="lt lt-head"><div class="lt-meta">{{语言}} · {{类型}}</div>
    <div class="lt-title" dir="auto">{{原文}}</div>
    {{#原文发音}}<div class="lt-sound">{{音频类型}} {{原文发音}}</div>{{/原文发音}}
    {{#标准发音}}<div class="lt-sound">标准发音 {{标准发音}}</div>{{/标准发音}}
    ${locale ? `{{^标准发音}}<div class="lt-sound">标准发音 {{tts ${locale}:原文}}</div>{{/标准发音}}` : ''}
  </div>`;
  const layers = sourceSpec(f.lang).layers || {};
  const labels = { 注音: layers.read || '注音', 转写: layers.roman || '转写' };
  const sections = fields.slice(1, fields.indexOf('来源')).map((key) => {
    const style = key === '释义' ? 'lt-gloss' : key === '学习笔记' ? 'lt-note' : '';
    const label = escape(labels[key] || key).replaceAll('{', '&#123;').replaceAll('}', '&#125;');
    return `{{#${key}}}<div class="lt-section ${style}"><span class="lt-label">${label}</span>{{${key}}}</div>{{/${key}}}`;
  }).join('\n');
  const afmt = `{{FrontSide}}<div id="answer" class="lt lt-answer">${sections}
    <div class="lt-meta">{{来源}} · {{学习状态}}{{#目标语言}} · 译文 {{目标语言}}{{/目标语言}}</div></div>`;
  return { id, name: 'Lingua 收藏 · ' + (locale || '其他'), type: 0, mod, usn: -1, sortf: 0, did: DECK, css,
    latexPre: '', latexPost: '', latexsvg: false, req: [[0, 'any', [0]]],
    flds: fields.map((name, ord) => ({ name, ord, sticky: false, rtl: false, font: 'Arial', size: 18, media: [] })),
    tmpls: [{ name: '词句回想', ord: 0, qfmt, afmt, bqfmt: '', bafmt: '', did: null }] };
}

function metadata(db, models, count, now) {
  const conf = { nextPos: count + 1, curDeck: DECK, activeDecks: [DECK], curModel: Object.values(models)[0].id,
    schedVer: 1, sortType: 'noteFld', sortBackwards: false, addToCur: true, dueCounts: true, estTimes: true };
  const deck = { id: DECK, name: 'Lingua 收藏', mod: Math.floor(now / 1000), usn: -1, desc: '', dyn: 0,
    conf: 1, collapsed: false, browserCollapsed: false, extendNew: 0, extendRev: 0,
    lrnToday: [0, 0], revToday: [0, 0], newToday: [0, 0], timeToday: [0, 0] };
  const preset = { id: 1, name: 'Default', mod: 0, usn: 0, maxTaken: 60, autoplay: true, timer: 0, replayq: true,
    new: { bury: false, delays: [1, 10], initialFactor: 2500, ints: [1, 4, 0], order: 1, perDay: 20 },
    rev: { bury: false, ease4: 1.3, ivlFct: 1, maxIvl: 36500, perDay: 200, hardFactor: 1.2 },
    lapse: { delays: [10], leechAction: 1, leechFails: 8, minInt: 1, mult: 0 } };
  db.run("INSERT INTO col VALUES (1,?,?,?,11,0,0,0,?,?,?,?,'{}')", [
    Math.floor(now / 1000), now, now, JSON.stringify(conf), JSON.stringify(models),
    JSON.stringify({ [DECK]: deck }), JSON.stringify({ 1: preset }),
  ]);
}

async function checksum(text) {
  // Anki recalculates this index on import. WebCrypto is unavailable on HTTP LAN pages.
  if (!globalThis.crypto?.subtle) return 0;
  const bytes = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(clean(text)));
  return new DataView(bytes).getUint32(0);
}

export async function collectionBytes(SQL, entries, { signal, progress }) {
  const db = new SQL.Database(), models = {}, now = Date.now(), mod = Math.floor(now / 1000);
  try {
    db.run(schema + 'BEGIN;');
    const note = db.prepare("INSERT INTO notes VALUES (?,?,?,?,-1,?,?,?,?,0,'')");
    const card = db.prepare("INSERT INTO cards VALUES (?,?,?,0,?,-1,0,0,?,0,0,0,0,0,0,0,0,'')");
    try {
      for (const [i, entry] of entries.entries()) {
        signal?.throwIfAborted();
        if (i % 50 === 0) {
          progress(`正在生成 Anki 卡片 ${i + 1} / ${entries.length}`);
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        const { favorite: f, fields, original, standard, sentenceAudio } = entry;
        const data = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, escape(value)]));
        if (f.learning?.explanations?.length) data.大模型讲解 = explanations(f.learning.explanations);
        data.原文发音 = original || '';
        data.标准发音 = standard || '';
        data.音频类型 = original ? (sentenceAudio ? '原句发音' : '原文发音') : '';
        const locale = localeFor(f.lang);
        const mid = 1700000000000 + parseInt(hash53(locale), 36) % 10000000000;
        models[mid] ||= model(mid, locale, Object.keys(data), f, mod);
        const id = now + i, guid = 'lt' + hash53(f.id);
        const tags = ` Lingua ${fields.类型} ${fields.学习状态} `;
        note.run([id, guid, mid, mod, tags, Object.values(data).join('\x1f'), clean(f.text), await checksum(f.text)]);
        card.run([id, id, DECK, mod, i + 1]);
      }
    } finally { note.free(); card.free(); }
    metadata(db, models, entries.length, now);
    db.run('COMMIT');
    return db.export();
  } finally { db.close(); }
}
