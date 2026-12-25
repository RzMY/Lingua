/** 批量勾选和详情导出共用格式面板，复用当前浮层以保留笔记草稿。 */
import { el, fmtSize, fmtTime } from './util.js';
import { button, buttonBar } from './rows.js';
import { openSheet } from './sheet.js';
import { errorMessage } from './errors.js';
import { saveFile } from './native.js';

export function openFavoriteExport(items, total) {
  let formats, scrollTop = 0, shown = 0;
  const selected = new Set();
  const list = el('div', 'fav-export-list');
  const count = el('span');
  const all = button('全选', { onPick: () => {
    if (selected.size === items.length) selected.clear();
    else for (const f of items) selected.add(f.id);
    list.querySelectorAll('input').forEach((input) => { input.checked = selected.has(input.value); });
    update();
  } });
  const more = button('加载更多', { onPick: load });
  const next = button('下一步', { main: true, onPick: () => {
    scrollTop = view.body.scrollTop;
    formats = showExportFormats(view, items.filter((f) => selected.has(f.id)), { onBack: () => {
      formats = null;
      view.title.textContent = '选择导出条目';
      view.body.replaceChildren(list, more);
      view.foot.replaceChildren(bar); view.foot.hidden = false;
      view.body.scrollTop = scrollTop;
      next.focus({ preventScroll: true });
    } });
  } });
  const bar = buttonBar(all, count, next);
  bar.classList.add('fav-export-bar');
  const view = openSheet('选择导出条目', list, {
    cls: 'sheet-tall', footer: bar,
    onBeforeClose: () => { if (formats) { formats.back(); return false; } },
    onClose: () => { formats?.dispose(); window.removeEventListener('pagehide', view.close); },
  });
  window.addEventListener('pagehide', view.close);
  if (items.length < total) list.append(el('p', 'fav-meta', `仅显示筛选结果，共 ${items.length} 条`));
  view.body.append(more);
  function update() {
    count.textContent = `已选 ${selected.size} / ${items.length}`;
    all.textContent = selected.size === items.length ? '取消全选' : '全选';
    next.disabled = !selected.size;
  }
  function load() {
    for (const f of items.slice(shown, shown + 60)) {
      const row = el('label', 'fav-export-row');
      const input = el('input'); input.type = 'checkbox'; input.value = f.id;
      input.checked = selected.has(f.id);
      input.addEventListener('change', () => {
        if (input.checked) selected.add(f.id); else selected.delete(f.id);
        update();
      });
      const text = el('span'), title = el('b', null, f.text); title.lang = f.lang;
      text.append(title, el('small', null, [f.kind === 'word' ? '单词' : '句子',
        f.kind === 'word' ? f.context : f.translation, f.title, fmtTime(f.start)].filter(Boolean).join(' · ')));
      row.append(input, text); list.append(row); shown++;
    }
    more.hidden = shown === items.length;
  }
  load(); update();
}

const formats = [
  ['apkg', 'Anki'],
  ['txt', 'TXT'],
  ['csv', 'CSV'],
  ['json', 'JSON'],
];

export function showExportFormats(view, items, { draft, onBack }) {
  let format = 'apkg', controller;
  const panel = el('div', 'fav-export-options');
  panel.setAttribute('role', 'radiogroup'); panel.setAttribute('aria-label', '导出格式');
  const summary = items.length === 1 ? items[0].text : `已选择 ${items.length} 条收藏`;
  panel.append(el('p', 'fav-export-summary', draft ? '含笔记草稿 · ' + summary : summary));
  const status = el('p', 'fav-export-status'); status.setAttribute('role', 'status');
  for (const [value, label] of formats) {
    const row = el('label', 'fav-export-row');
    const input = el('input'); input.type = 'radio'; input.name = 'favorite-format'; input.value = value;
    input.checked = value === format;
    input.addEventListener('change', () => { format = value; status.textContent = ''; });
    row.append(input, el('b', null, label)); panel.append(row);
  }
  function dispose() {
    controller?.abort();
    view.foot.hidden = true;
    view.foot.replaceChildren();
  }
  function back() { dispose(); onBack(); }
  const start = button('开始导出', { main: true, onPick: async () => {
    if (controller) return;
    controller = new AbortController();
    const { signal } = controller;
    const progress = (text) => { if (!signal.aborted) status.textContent = text; };
    panel.inert = true; start.disabled = true; cancel.textContent = '取消';
    progress('正在准备导出…');
    try {
      const { exportFavorites } = await import('./favorites-export.js');
      signal.throwIfAborted();
      const { blob, name, report } = await exportFavorites(items, format, { signal, progress });
      signal.throwIfAborted();
      progress('正在保存文件…');
      await saveFile(blob, name, signal);
      progress(`已导出 ${items.length} 条收藏（${fmtSize(blob.size)}）。${report}`);
    } catch (error) {
      progress('导出失败，' + errorMessage(error, '请重试'));
    } finally {
      controller = null;
      panel.inert = false; start.disabled = false; cancel.textContent = '返回';
    }
  } });
  const cancel = button('返回', { onPick: back });
  const bar = buttonBar(cancel, start);
  bar.classList.add('fav-export-bar');
  view.title.textContent = '选择导出格式';
  view.body.replaceChildren(panel); view.body.scrollTop = 0;
  view.foot.replaceChildren(status, bar); view.foot.hidden = false;
  panel.querySelector('input').focus({ preventScroll: true });
  return { back, dispose };
}
