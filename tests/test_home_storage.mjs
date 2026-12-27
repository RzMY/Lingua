import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { createFakeIndexedDB } from './idb_fake.mjs';
import { encodeWav } from '../web/js/workbench-media.js';

const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../web/js/home.js', import.meta.url))],
  bundle: true, write: false, format: 'iife',
  define: { 'location.reload': 'window.requestReload' },
});
const lost = () => new DOMException('Connection to Indexed Database server lost. Refresh the page to try again', 'UnknownError');
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

async function home(t, db = createFakeIndexedDB(), libraryRecovery) {
  const dom = new JSDOM(html, { url: 'https://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  t.after(() => w.close());
  const doc = w.document;
  const find = (selector) => doc.querySelector(selector);
  const blank = find('#homeBlank');
  const visibility = (hidden) => {
    Object.defineProperty(doc, 'hidden', { configurable: true, value: hidden });
    doc.dispatchEvent(new w.Event('visibilitychange', { bubbles: true }));
  };
  const resume = async (error) => {
    visibility(true);
    db.dropConnections();
    await settle();
    db.openError = error;
    visibility(false);
    await settle();
  };
  if (!db.data.has('tracks')) db.data.set('tracks', new Map([['id', { v: { id: 'id', title: 'Lesson', position: 7.5 } }]]));
  let reloads = 0;
  w.requestReload = () => { reloads++; };
  w.indexedDB = db;
  if (libraryRecovery) w.LinguaNative = { libraryRecovery, async markReady() {} };
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  w.localStorage.setItem('linguatrack.config.v1', JSON.stringify({ experimental: 1 }));
  w.eval(outputFiles[0].text);
  await settle();
  return { w, db, find, blank, visibility, resume, action: () => blank.querySelector('button'), get reloads() { return reloads; } };
}

test('home reloads only on an explicit tap after a WebKit disconnect and recovers the saved library', async (t) => {
  const h = await home(t);
  const card = h.find('.card');
  assert.equal(card.querySelector('.card-t').textContent, 'Lesson');
  await h.resume(null);
  assert.equal(h.find('.card'), card, 'a normal reconnection retains live cards');
  await h.resume(lost());
  assert.equal(h.blank.hidden, false);
  assert.match(h.blank.textContent, /本地存储连接已断开/);
  assert.equal(h.action().textContent, '重新加载页面');
  h.visibility(true);
  h.action().click();
  h.visibility(false);
  await settle();
  assert.equal(h.reloads, 0);
  h.action().click();
  h.action().click();
  assert.equal(h.reloads, 1);

  // Another document can still see the same failure on its first open.
  const again = await home(t, h.db);
  assert.equal(again.action().textContent, '重新加载页面');
  assert.equal(again.find('#trackList .warn'), null);
  assert.equal(again.reloads, 0);
  h.db.openError = null;
  const recovered = await home(t, h.db);
  assert.equal(recovered.find('.card-t').textContent, 'Lesson');
  assert.equal(recovered.blank.hidden, true);
  assert.equal(h.db.data.get('tracks').get('id').v.position, 7.5);
  assert.equal(recovered.reloads, 0);
});

test('a stale home document replaces its disconnected factory without flashing an error or disturbing a draft', async (t) => {
  const h = await home(t);
  const card = h.find('.card');
  const errorStates = [];
  new h.w.MutationObserver(() => {
    if (!h.blank.hidden) errorStates.push(h.blank.textContent);
  }).observe(h.blank, { attributes: true, childList: true });
  const primary = h.db.open.bind(h.db);
  const fresh = { open(...args) {
    h.db.openError = null;
    return primary(...args);
  } };
  Object.defineProperty(h.w.HTMLIFrameElement.prototype, 'contentWindow', { get: () => ({ indexedDB: fresh }) });
  h.find('.card-a').click();
  h.find('.menu-i').click();
  const title = h.find('.is-renaming .card-t');
  title.textContent = 'Typing';
  await h.resume(lost());
  const frame = h.find('iframe');
  assert.ok(frame.hidden && !frame.hasAttribute('src'));
  assert.equal(h.find('.is-renaming .card-t'), title);
  assert.equal(title.textContent, 'Typing');
  title.dispatchEvent(new h.w.Event('blur'));
  await settle();
  assert.equal(h.db.data.get('tracks').get('id').v.title, 'Typing');
  await h.resume(lost());
  assert.equal(frame.isConnected, false);
  assert.equal(h.w.document.querySelectorAll('iframe').length, 1);
  assert.equal(h.find('.card'), card);
  assert.deepEqual(errorStates, []);
  assert.equal(h.reloads, 0);
});

test('ordinary failures keep their own messages and retry in the same document', async (t) => {
  const h = await home(t);
  for (const [error, message] of [
    [new DOMException('disk unavailable', 'UnknownError'), /无法读取本地数据/],
    [new DOMException(lost().message, 'SecurityError'), /权限/],
    [new DOMException('full', 'QuotaExceededError'), /空间不足/],
    [new DOMException('old', 'VersionError'), /应用已更新/],
  ]) {
    await h.resume(error);
    assert.match(h.blank.textContent, message);
    assert.equal(h.action().textContent, '重试');
    h.db.openError = null;
    h.action().click();
    await settle();
    assert.equal(h.blank.hidden, true);
    assert.equal(h.find('.card-t').textContent, 'Lesson');
  }
  assert.equal(h.reloads, 0);
});

test('a stalled foreground read times out and succeeds on retry without a page reload', async (t) => {
  const h = await home(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  h.db.holdRequest = () => true;
  h.visibility(true);
  h.visibility(false);
  await settle();
  t.mock.timers.tick(15000);
  await settle();
  assert.match(h.blank.textContent, /本地存储暂时没有响应/);
  assert.equal(h.action().textContent, '重试');
  assert.equal(h.blank.querySelectorAll('button').length, 1);
  h.action().click();
  await settle();
  t.mock.timers.tick(15000);
  await settle();
  assert.deepEqual([...h.blank.querySelectorAll('button')].map((b) => b.textContent), ['重试', '重新加载页面']);
  h.db.holdRequest = null;
  h.action().click();
  await settle();
  assert.equal(h.find('.card-t').textContent, 'Lesson');
  assert.equal(h.blank.hidden, true);
  assert.equal(h.reloads, 0);
});

test('a failed resume keeps an inline rename mounted until editing finishes', async (t) => {
  const h = await home(t);
  h.find('.card-a').click();
  h.find('.menu-i').click();
  const title = h.find('.is-renaming .card-t');
  title.textContent = 'Draft';
  await h.resume(lost());
  assert.equal(h.find('.is-renaming .card-t'), title);
  assert.equal(title.textContent, 'Draft');
  assert.equal(h.blank.hidden, true);
  assert.equal(h.reloads, 0);
  h.db.openError = null;
  title.dispatchEvent(new h.w.Event('blur'));
  await settle();
  assert.equal(h.db.data.get('tracks').get('id').v.title, 'Draft');
  assert.equal(h.blank.hidden, true);
  assert.equal(h.find('.card-t').textContent, 'Draft');
});

test('a pending import blocks reload, but its failure card does not hide recovery', async (t) => {
  const h = await home(t);
  h.db.deferOpen = true;
  h.db.dropConnections();
  await settle();
  const input = h.find('#fileAudio');
  Object.defineProperty(input, 'files', { value: [new h.w.File(['audio'], 'import.wav')] });
  input.dispatchEvent(new h.w.Event('change'));
  h.find('.sheet .btn-main').click();
  await settle();
  assert.match(h.find('#trackList').textContent, /导入中/);
  h.find('[data-go="viewFavorites"]').click();
  await settle();
  h.db.openError = lost();
  h.db.deferOpen = false;
  h.db.deferredOpens.shift()();
  await settle();
  const reload = h.find('.favorites .warn button');
  assert.equal(reload.textContent, '重新加载页面');
  h.action().click();
  assert.equal(h.reloads, 0, 'home is behind the favorites view');
  h.find('[data-go="viewHome"]').click();
  assert.match(h.find('#trackList').textContent, /导入失败/);
  assert.equal(h.blank.hidden, false);
  assert.equal(h.action().textContent, '重新加载页面');
  reload.click();
  assert.equal(h.reloads, 0);
  h.action().click();
  assert.equal(h.reloads, 1);
});

test('recovery respects workbench playback and asks before discarding temporary results', async (t) => {
  const h = await home(t);
  h.find('#navWorkbench').click();
  await settle();
  const preview = h.find('.workbench-audio');
  const picker = h.find('.workbench-file input');
  preview.pause = preview.load = () => {};
  h.w.URL.createObjectURL = () => 'blob:test';
  const file = new File([encodeWav([new Float32Array(16)])], 'test.wav');
  Object.defineProperty(picker, 'files', { value: [file] });
  picker.dispatchEvent(new h.w.Event('change'));
  h.find('.workbench-card .btn-main').click();
  await settle();
  assert.equal(preview.hidden, false);
  Object.defineProperty(preview, 'paused', { value: false, writable: true });
  await h.resume(lost());
  h.find('[data-go="viewHome"]').click();
  h.action().click();
  assert.match(h.find('#toast').textContent, /暂停工作台播放/);
  assert.equal(h.reloads, 0);
  preview.paused = true;
  h.action().click();
  assert.match(h.find('.confirm-t').textContent, /工作台/);
  h.find('.confirm-acts .btn').click();
  await settle();
  assert.equal(h.reloads, 0);
  h.action().click();
  h.find('.confirm-acts .btn-main').click();
  await settle();
  assert.equal(h.reloads, 1);
});

test('return from a player consumes a single explicit recovery action only for a visibly disconnected home', async (t) => {
  let pending = true;
  const requests = [];
  const h = await home(t, undefined, async (request) => {
    requests.push(request);
    const reload = pending;
    pending = false;
    return { reload };
  });
  const back = async () => {
    h.w.dispatchEvent(new h.w.PageTransitionEvent('pageshow', { persisted: true }));
    await settle();
  };
  await back();
  assert.equal(h.reloads, 0, 'healthy home never reloads');
  await h.resume(lost());
  await back();
  assert.equal(h.reloads, 0, 'ordinary back is not a reload request');
  pending = true;
  await back();
  assert.equal(h.reloads, 1);
  await back();
  assert.equal(h.reloads, 1);
  assert.equal(requests.length, 4);
  assert.ok(requests.every((v) => v.consume && v.home === requests[0].home && v.home.length === 36));
});
