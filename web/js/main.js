/**
 * 播放页装配 —— 取记录 → (没分析过就先送去分析) → 建阅读区 → 接上翻译/词卡/讲解.
 *
 * 这里只做「一次性」的事: 查询节点、装配对象、绑定事件。与播放进度有关的每帧
 * 工作全部在 engine.js 的那一个 rAF 循环里, 所以本文件没有任何定时器,
 * 也不监听 timeupdate。
 *
 * 媒体、track.json 和翻译缓存来自浏览器本地媒体库 (library.js),
 * 只有「把字幕变成 track.json」这一步会去问分析后端 (`POST /api/analyze`)。所以
 * 除了那一次请求, 整个播放页离线可用。
 *
 * 三条大模型线在这儿汇合:
 *
 * * **翻译**: `trackCfg.tr` 打开后才创建请求; 译文到达 → `Reader.setTranslation`
 *   → `VirtualList.invalidate` 只重量受影响的几行。
 * * **词卡**: 点词先 seek, 再按开关暂停播放并弹卡片。
 * * **讲解**: 工具条的「讲解」开 2/3 屏对话框; 长按句子仍是本地逐词拆解, 打开时均暂停播放。
 *   学习面板全部关闭后, 仅恢复打开前正在播放的媒体。
 */

import { $, clamp, debounce, el, fmtTime, fmtSize, icon, isIOS, locate, rafOnce, toast } from './util.js';
import { enterView } from './motion.js';
import { Track } from './track.js';
import { Metrics } from './metrics.js';
import { Reader } from './reader.js';
import { BlindReadProgress } from './blind-read.js';
import { DelayedRevealProgress } from './delayed-reveal.js';
import { VirtualList } from './virtual.js';
import { Engine } from './engine.js';
import { setupPlayer } from './player.js';
import { AudioChangedError, mediaKind, retryMediaRead } from './media.js';
import { setupVideo } from './video-player.js';
import { setupAudioPip } from './audio-pip.js';
import { initSettings, setSetting, settings } from './settings.js';
import { initTrackCfg, setTrackCfg, trackCfg } from './trackcfg.js';
import { config, loadConfig } from './config.js';
import { nativeApp, nativeReady } from './native.js';
import { sourceLangs } from './langs.js';
import { createExplain, openSpeedSheet, openTrackSheet } from './ui.js';
import { closeSheet, openSheet, sheetOpen } from './sheet.js';
import { analyze } from './api.js';
import { errorMessage } from './errors.js';
import { playbackSource, playbackError, flushPositions, getTrack, patchTrack, saveAnalysis, setDuration, setPosition,
  stagePosition, trackData, transcriptBlob, savePreparedTranscript, SUB_EXT, SUB_RE } from './library.js';
import { isDegraded } from './store.js';
import { plainTrack } from './subtitles.js';
import { createTranslator } from './translate.js';
import { closeWordCard, isCardOpen, openWordCard, stopWordPronunciation } from './card.js';
import { chatOpen, closeChat, openChat } from './chat.js';
import { actionRow, button, buttonBar, group, segRow, switchRow } from './rows.js';
import { prepareSubtitleEdit, saveSubtitleEdit, sentenceAnalyzed, subtitleEditDefaults } from './subtitle-edit.js';
import { openSubtitleEditor } from './subtitle-edit-ui.js';
import { getFavorite, favoritePosition } from './favorites.js';

const FOLLOW_ALIGN = 0.30;
const LONG_PRESS = 460;                        // ms: 长按打开逐词拆解
const REPEAT_LABEL = ['重复', '单句', '全部'];
const HOT_BACK = 2;                            // 视口上方也顺手补几句译文
const HOT_AHEAD = 8;
let entryFavorite = null;
const SWEEP_DELAY = 1600;                      // ms: 视口翻完再后台补全篇

const dom = {
  app: $('app'), videoStage: $('videoStage'),
  topbar: document.querySelector('.topbar'),
  scroller: $('scroller'), viewport: $('viewport'), readerState: $('readerState'),
  setup: $('setup'),
  btnBack: $('btnBack'), btnDisplay: $('btnDisplay'),
  btnFiles: $('btnFiles'),
  player: $('player'), seek: $('seek'), seekFill: $('seekFill'), seekThumb: $('seekThumb'),
  timeNow: $('timeNow'), timeTotal: $('timeTotal'),
  btnPin: $('btnPin'), btnExplain: $('btnExplain'), btnRepeat: $('btnRepeat'),
  btnSpeed: $('btnSpeed'), speedText: $('speedText'),
  btnPlay: $('btnPlay'), playText: $('playText'),
  blindControls: $('blindControls'), btnBlindPlay: $('btnBlindPlay'),
  btnShadow: $('btnShadow'), hint: $('hint'),
  modeButtons: [...document.querySelectorAll('.play-mode')],
};

// The engine's historic `audio` name refers to the one active HTMLMediaElement.
let audio = $('audio');
const metrics = new Metrics($('probe'));
let track = null, reader = null, vlist = null;
let blindProgress = null;
let delayedProgress = null;
let player = null;
let translator = null, sweepTimer = 0;
let record = null;                 // 当前音频的库记录 (library.js)
let objUrl = '';                   // Web 媒体地址或原生会话标识，只有 attachWebMedia 管理自己的 Blob URL
let videoReady = false;
let videoPlayer = null;
let audioPip = null;
let setupOnBack = null;
let readerScrollTop = 0;
let editingSubtitle = false;
let restoreFailed = false;
let pageActive = true, pageCached = false, pageEpoch = 0;
window.addEventListener('pagehide', (event) => {
  pageActive = false;
  pageCached = event.persisted;
  pageEpoch++;
});
window.addEventListener('pageshow', () => { pageActive = true; pageCached = false; });

function syncVideoLayout() {
  const visible = videoReady && dom.setup.hidden;
  dom.app.classList.toggle('has-video', visible);
  dom.videoStage.hidden = !visible;
  videoPlayer?.syncLayout();
  if (!dom.setup.hidden) dom.btnBack.setAttribute('aria-label', setupOnBack ? '返回设置' : '返回播放');
  else if (!videoPlayer) dom.btnBack.setAttribute('aria-label', '返回首页');
  syncFollowAlign();
}

function syncFollowAlign() {
  // Compact overlays leave more room below the active sentence for its extra layers.
  engine.followAlign = dom.app.classList.contains('has-video')
    && dom.app.classList.contains('is-immersive') ? 0.08 : FOLLOW_ALIGN;
  if (vlist && dom.setup.hidden) {
    const single = dom.app.classList.contains('is-immersive');
    if (vlist.followSingle !== single) {
      vlist.followSingle = single;
      vlist.update(true);
    }
  }
}

const engine = new Engine({ audio, reader: null, vlist: null, scroller: dom.scroller, dom });
const explain = createExplain({
  explainPanel: $('explainPanel'), explainPreview: $('explainPreview'), explainBody: $('explainBody'),
  explainTitle: $('explainTitle'),
}, { metrics, onEdit: editSubtitle, onChat: showChat, onReturn: openExplain,
  onClose: () => player?.overlays.close('explain') });

// ---------------------------------------------------------------- 空态 / 提示

function showState(title, hint) {
  const box = dom.readerState;
  box.textContent = '';
  box.append(el('b', null, title));
  if (hint) box.append(el('span', null, hint));
  box.hidden = false;
}

function clearState() {
  dom.readerState.hidden = true;
  dom.readerState.textContent = '';
}

// ---------------------------------------------------------------- 送去分析

/**
 * 还没分析过的音频先停在这一屏: 选字幕 → 选源语言 → 交给分析后端 → 落库 → 进阅读区.
 *
 * 分析后端是无状态的: 它不认识这条音频, 也不保存任何东西 —— 请求带上字幕原文和几个
 * 参数, 换回一份 track.json, 由浏览器负责存。
 */
function showSetup(onBack = null) {
  // 字幕管理与阅读区共用滚动容器。补文件后可能在管理页内再次调用 showSetup。
  if (dom.setup.hidden) readerScrollTop = dom.scroller.scrollTop;
  setupOnBack = onBack;
  player?.overlays.reset();
  audio.pause();
  engine.setSuspended(true);
  engine.noteUserScroll();
  explain.close();
  closeWordCard();
  closeChat();
  clearState();
  dom.viewport.hidden = true;
  dom.player.hidden = true;
  const title = record.title || record.id;
  document.title = title + ' · Lingua';

  const box = dom.setup;
  box.textContent = '';
  box.hidden = false;
  box.removeAttribute('aria-busy');

  const head = el('div', 'setup-h');
  syncVideoLayout();
  const emblem = el('span', 'setup-emblem');
  emblem.append(icon('i-doc'));
  const intro = el('div');
  intro.append(el('h1', null, '导入字幕'));
  head.append(emblem, intro);
  box.append(head);

  const fields = el('fieldset', 'setup-fields');
  const card = el('div', 'setup-card');
  const label = el('div', 'setup-section');
  label.append(el('span', 'setup-step', '01'), el('h2', null, '选择字幕'));
  card.append(label);
  fields.append(card);
  box.append(fields);

  const flags = { estimate: false, split: true, merge: true };
  let lang = record.lang || config.importLang || 'ja';
  const analysisOptions = el('details', 'setup-options');
  const summary = el('summary');
  const summaryCopy = el('span');
  summaryCopy.append(el('b', null, '分析选项'));
  summary.append(icon('i-tune', 'ic ic-sm'), summaryCopy, icon('i-chev-d', 'ic ic-sm setup-chevron'));
  analysisOptions.append(summary, group(
    switchRow('自动拆句', '按标点拆分字幕',
      () => (flags.split ? 1 : 0), (v) => { flags.split = !!v; }),
    switchRow('合并分词', '合并缩写与连字符词',
      () => (flags.merge ? 1 : 0), (v) => { flags.merge = !!v; }),
    switchRow('估算词级时间戳', '按字数分配时间，可能与实际发音不同步',
      () => (flags.estimate ? 1 : 0), (v) => { flags.estimate = !!v; }),
  ));

  const input = el('input');
  input.type = 'file';
  //  iOS 上按扩展名过滤会把 .srt / .vtt 一起灰掉 (见 util.isIOS), 只能不给 accept,
  //  让用户在 Files 里随便挑, 再由下面的后缀校验兜住。
  if (!isIOS()) input.accept = SUB_EXT.map((e) => '.' + e).join(',');
  input.hidden = true;
  input.setAttribute('aria-label', '选择字幕文件');
  const name = el('b', 'setup-file', '选择或拖入字幕文件');
  const fileHint = el('span', 'setup-file-hint', '支持 SRT、VTT、WebVTT、JSON');
  const fileCopy = el('span', 'setup-file-copy');
  fileCopy.append(name, fileHint);
  const fileIcon = el('span', 'setup-file-icon');
  fileIcon.append(icon('i-doc'));
  const choose = el('button', 'setup-pick');
  choose.type = 'button';
  choose.setAttribute('aria-label', '选择字幕文件');
  choose.append(fileIcon, fileCopy, icon('i-plus', 'ic ic-sm'));
  choose.addEventListener('click', () => input.click());
  card.append(input, choose);

  const languageCard = el('div', 'setup-card');
  const languageLabel = el('div', 'setup-section');
  languageLabel.append(el('span', 'setup-step', '02'), el('h2', null, '设置字幕语言'));
  languageCard.append(languageLabel, group(
    segRow('源语言', '', () => lang, (v) => { lang = v; },
      sourceLangs().map((l) => [l.code, l.name]), { wrap: true })), analysisOptions);
  fields.append(languageCard);

  const bar = el('div', 'setup-bar');
  bar.append(el('i'));
  bar.hidden = true;
  const log = el('pre', 'setup-log');
  log.hidden = true;
  log.setAttribute('role', 'log');
  log.setAttribute('aria-live', 'polite');

  const go = button('开始分析', { main: true, glyph: 'i-check', onPick: () => start() });
  go.disabled = true;
  const only = button('只导入字幕', { glyph: 'i-doc', onPick: () => start(false) });
  only.disabled = true;
  const bottom = buttonBar(only, go);
  bottom.classList.add('setup-actions');
  fields.append(bottom);
  box.append(bar, log);
  dom.scroller.scrollTop = 0;
  enterView(box);

  let file = null, busy = false;
  function selectFile(picked, saved = false) {
    if (!picked || busy) return;
    if (!SUB_RE.test(picked.name)) {
      toast('请选择 SRT、VTT、WebVTT 或 JSON 字幕文件');
      return;
    }
    file = picked;
    name.textContent = file.name;
    fileHint.textContent = `${fmtSize(file.size)}${saved ? ' · 已保存' : ''}`;
    choose.classList.add('has-file');
    choose.setAttribute('aria-label', '更换字幕文件：' + file.name);
    choose.lastElementChild.querySelector('use').setAttribute('href', '#i-check');
    go.disabled = false;
    only.disabled = false;
  }
  transcriptBlob(record.id).then((saved) => {
    if (!saved || file || !name.isConnected || box.hidden) return;
    selectFile(new File([saved], record.transcript?.name || 'transcript.json', { type: saved.type }), true);
  }).catch(() => { if (name.isConnected) toast('已保存的字幕读取失败，请重新选择文件'); });
  input.addEventListener('change', () => {
    const picked = (input.files || [])[0] || null;
    // 没给 accept 的那条路 (iOS) 靠这里挡住选错的文件, 后缀集合与后端一致
    selectFile(picked);
    input.value = '';
  });
  card.addEventListener('dragover', (event) => {
    event.preventDefault();
    if (!busy) choose.classList.add('is-dragging');
  });
  card.addEventListener('dragleave', (event) => {
    if (!card.contains(event.relatedTarget)) choose.classList.remove('is-dragging');
  });
  card.addEventListener('drop', (event) => {
    event.preventDefault();
    choose.classList.remove('is-dragging');
    const files = event.dataTransfer?.files;
    if (files?.length > 1) { toast('一次请选择一个字幕文件'); return; }
    selectFile(files?.[0]);
  });

  const write = (text) => {
    log.hidden = false;
    log.textContent += text + '\n';
    log.scrollTop = log.scrollHeight;
  };

  async function start(withAnalysis = true) {
    if (!file || busy) return;
    busy = true;
    fields.disabled = true;
    box.setAttribute('aria-busy', 'true');
    go.disabled = true;
    choose.disabled = true;
    only.disabled = true;
    dom.btnBack.disabled = true;
    bar.hidden = false;
    bar.classList.add('is-busy');
    log.textContent = '';
    write(withAnalysis ? '正在分析字幕…' : '正在导入字幕…');
    try {
      if (!withAnalysis) {
        record = await savePreparedTranscript(record.id, file, lang);
        updateFileState();
        await openTrack();
        return;
      }
      const dur = record.duration || (Number.isFinite(audio.duration) ? audio.duration : 0);
      const resp = await analyze(file, {
        lang,
        id: record.id,
        title: record.title,
        duration: dur,
        split: flags.split,
        merge: flags.merge,
        estimate: flags.estimate,
      });
      if (!resp.track || !Array.isArray(resp.track.sentences)) throw new Error('未收到字幕分析结果，请重试');
      record = await saveAnalysis(record.id, resp.track, { transcriptName: file.name, transcriptFile: file });
      updateFileState();
      write('分析完成，正在加载…');
      await openTrack();
    } catch (err) {
      const msg = errorMessage(err, withAnalysis ? '字幕分析失败，请重试' : '字幕导入失败，请重试');
      write(msg);
      // 之前已经分析过的就别把状态打回失败, 用户还能「先看现有内容」
      if (!['ready', 'subtitles'].includes(record.status)) {
        try { record = (await patchTrack(record.id, { status: 'failed', error: msg })) || record; }
        catch (saveError) { toast(errorMessage(saveError, '无法保存分析状态，请重试')); }
      }
    } finally {
      go.disabled = false;
      choose.disabled = false;
      only.disabled = false;
      dom.btnBack.disabled = false;
      busy = false;
      fields.disabled = false;
      box.removeAttribute('aria-busy');
      bar.classList.remove('is-busy');
      bar.hidden = true;
    }
  }
}

// ---------------------------------------------------------------- 载入曲目

/** OPFS 文件引用或兼容格式的 Blob 直接挂到当前媒体元素, 共用字幕时间轴. */
function videoSource(track, options) {
  const shared = nativeApp()?.nativeMediaCache && /\.mp4$/i.test(track.audio?.name) && track.audio.size >= 64 * 1024 * 1024;
  return playbackSource(track, { ...options, shared });
}

async function attachAudio() {
  dom.btnPlay.disabled = true;
  // An unfinished first upload has no clock to restore. Keep the caller
  // waiting so openTrack still runs exactly once after a cached return.
  for (;;) {
    if (pageCached) await new Promise(resolve => window.addEventListener('pageshow', resolve, { once: true }));
    if (!pageActive) throw new DOMException('Page changed', 'AbortError');
    // Native callbacks pending at navigation may never reach this document.
    // Stop waiting for them as well as cancelling the underlying file reads.
    const controller = new AbortController();
    let leave;
    const interrupted = new Promise(resolve => { leave = () => { controller.abort(); resolve(); }; });
    window.addEventListener('pagehide', leave, { once: true });
    try { await Promise.race([attachSource(controller.signal), interrupted]); }
    catch (error) { if (!controller.signal.aborted) throw error; }
    finally { window.removeEventListener('pagehide', leave); }
    if (!controller.signal.aborted) return;
  }
}

async function attachSource(signal) {
  let previous = -1;
  const options = { signal, onMigration: (percent) => {
    signal.throwIfAborted();
    if (percent !== previous) showState(`正在迁移本地媒体… ${percent}%`, '首次打开需要复制旧分块，请保持页面打开');
    previous = percent;
  } };
  const read = audio.nativeAudio && mediaKind(record.audio) === 'video' ? videoSource : playbackSource;
  await retryMediaRead(async () => {
    signal.throwIfAborted();
    const source = await read(record, options);
    signal.throwIfAborted();
    if (!audio.nativeAudio) { attachWebMedia(source); return; }
    showState('正在加载…');
    if (source) {
      previous = -1;
      await audio.attach(source, record, (written, total) => {
        signal.throwIfAborted();
        const percent = Math.floor(written / total * 100);
        if (percent === previous) return;
        if (source.cacheKey) showState(`正在准备本地视频… ${percent}%`, '首次打开需要建立缓存，请保持页面打开');
        else showState(`正在准备视频音轨… ${percent}%`, '请保持页面打开');
        previous = percent;
      });
      signal.throwIfAborted();
      audio.playbackRate = settings.rate || 1;
      objUrl = audio.mediaUrl || audio.src;
    } else {
      await audio.release();
      signal.throwIfAborted();
      markMediaMissing();
    }
    clearState();
    updateFileState();
  });
}

function markMediaMissing() {
  player.suspendProgress(true);
  objUrl = '';
  if (track) track.audioUrl = '';
  record = { ...record, audio: { ...record.audio, missing: true } };
  videoReady = false;
  syncVideoLayout();
  updateFileState();
}

function attachWebMedia(blob) {
  const next = blob ? URL.createObjectURL(blob) : '';
  if (objUrl) URL.revokeObjectURL(objUrl);
  objUrl = next;
  if (!next) {
    markMediaMissing();
    audio.removeAttribute('src');
    audio.load();
    return;
  }
  audio.src = next;
  // Request video data immediately, including on a paused first visit.
  if (videoPlayer) audio.load();
  audio.preservesPitch = true;
  audio.playbackRate = settings.rate || 1;
  updateFileState();
}

/** Registered after the progress saver so pagehide records the live clock before load() resets it. */
function bindSourceLifecycle() {
  if (audio.nativeAudio) {
    window.addEventListener('pagehide', () => {
      player.suspendProgress(true);
      objUrl = '';
      if (track) track.audioUrl = '';
      updateFileState();
    });
    audio.addEventListener('loadedmetadata', () => {
      objUrl = audio.mediaUrl || audio.src;
      if (track) track.audioUrl = objUrl;
      player.suspendProgress(false);
      updateFileState();
    });
    return;
  }
  let saved = null, generation = 0;
  window.addEventListener('pagehide', (event) => {
    generation++;
    if (!objUrl) return;
    if (event.persisted) saved ??= {
      time: player.positionReady ? (audio.ended ? 0 : audio.currentTime) : null, rate: audio.playbackRate,
    };
    player.suspendProgress(true);
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    URL.revokeObjectURL(objUrl);
    objUrl = '';
    if (track) track.audioUrl = '';
    updateFileState();
  });
  window.addEventListener('pageshow', async (event) => {
    if (!event.persisted || !saved) return;
    const current = ++generation;
    try {
      const file = await retryMediaRead(() => playbackSource(record));
      if (current !== generation) return;
      attachWebMedia(file);
      if (track) track.audioUrl = objUrl;
      if (!file) { saved = null; return; }
      audio.playbackRate = saved.rate;
      audio.addEventListener('loadedmetadata', () => {
        if (current !== generation) return;
        if (saved.time !== null) audio.currentTime = saved.time;
        saved = null;
        player.suspendProgress(false);
        engine.kick();
      }, { once: true });
    } catch (error) {
      if (current === generation) await showPlaybackError(error, { restore: true });
    }
  });
}

function updateFileState() {
  // A later history visit may recover after a failed restore, or another
  // document may have supplied the missing original in the meantime.
  if (objUrl && record?.audio?.missing) record = { ...record, audio: { ...record.audio, missing: false } };
  if (restoreFailed && (objUrl || record?.audio?.missing)) {
    restoreFailed = false;
    dom.viewport.hidden = false;
    if (track) showTrackState();
    else showState('正在加载…');
  }
  dom.btnFiles.hidden = !record || (!record.audio?.missing && !record.transcript?.missing);
  dom.btnPlay.disabled = !objUrl;
  dom.btnPlay.title = objUrl ? '' : '请先补充音频或视频文件';
  syncBlindControls();
}

async function repairFiles() {
  if (!record) return;
  let openFileRepair;
  try { ({ openFileRepair } = await import('./backup-ui.js')); }
  catch (error) { toast(errorMessage(error, '文件管理加载失败，请重试')); return; }
  openFileRepair([record], {
    onUpdate: async (updated) => {
      record = updated;
      if (!!videoPlayer !== (mediaKind(record.audio) === 'video')) {
        // A replacement may change media kind. Rebind all listeners on a fresh page.
        location.reload();
        return;
      }
      if (!objUrl && !record.audio?.missing) {
        await attachAudio();
        if (objUrl) player.suspendProgress(false);
      }
      if (track) track.audioUrl = objUrl;
      updateFileState();
    },
    onClose: () => { if (!dom.setup.hidden) showSetup(setupOnBack); },
  });
}

/**
 * 按 id 从浏览器库里取记录 —— 这一步没有任何网络请求.
 * @param {string} id
 * @param {boolean} forceSetup 从首页菜单点「重新分析」进来的
 */
async function load(id, forceSetup) {
  showState('正在加载…');
  await flushPositions();            // 上次离开时暂存的进度先合并, 续播位置才是新的
  record = await getTrack(id);
  if (!record) {
    if (isDegraded()) throw new Error('本地存储暂时不可用，请稍后重试');
    dom.player.hidden = true;
    showState('媒体不存在', '请返回首页选择或重新导入');
    return false;
  }
  const isVideo = mediaKind(record.audio) === 'video';
  audio = isVideo ? $('video') : $('audio');
  if (audio === $('audio') && nativeApp()?.audioPlayer) {
    const { NativeAudio } = await import('./native-audio.js');
    audio = new NativeAudio(nativeApp().audioPlayer, playbackSource, () => player.positionReady);
  }
  if (isVideo && nativeApp()?.nativeVideoAudio) {
    const { NativeVideo } = await import('./native-video.js');
    audio = new NativeVideo(nativeApp().audioPlayer, $('video'), videoSource, () => player.positionReady);
  }
  engine.audio = audio;
  audio.addEventListener('play', stopWordPronunciation);
  audio.addEventListener('timeupdate', () => engine.backgroundTick());
  player = setupPlayer({ audio, engine, dom, savePosition: setPosition, stagePosition, onSourceError: showPlaybackError });
  bindSourceLifecycle();
  if (isVideo) {
    videoPlayer = setupVideo({ app: dom.app, video: $('video'), media: audio, engine, toggle: () => player.toggle(),
      onLayout: () => relayout(false), overlayOpen: () => sheetOpen() || chatOpen() || isCardOpen(),
      openSettings: openDisplay });
    dom.btnDisplay.setAttribute('aria-label', '视频设置');
    dom.btnDisplay.querySelector('use').setAttribute('href', '#i-tune');
    audioPip = videoPlayer.audioPip;
  } else {
    const button = $('btnAudioPip');
    audioPip = setupAudioPip({ media: audio, engine, app: dom.app,
      onStateChange: () => {
        button.hidden = !audioPip.supported();
        button.setAttribute('aria-busy', String(audioPip.isBusy()));
        button.setAttribute('aria-pressed', String(audioPip.isActive()));
        button.setAttribute('aria-label', audioPip.isActive() ? '关闭字幕画中画' : '字幕画中画');
      } });
    button.hidden = !audioPip.supported();
    button.addEventListener('click', () => audioPip.toggle());
  }
  wireTools();
  (isVideo ? $('video') : audio).addEventListener('loadedmetadata', () => {
    videoReady = isVideo && $('video').videoWidth > 0 && $('video').videoHeight > 0;
    syncVideoLayout();
  });
  // 显示层开关要在算高度之前写进 <html>, 免得首帧闪一下; 语言先用记录里的,
  // track.json 载入后再按它自述的 features 精修一次 (见 apply)
  initTrackCfg(record.id, record.lang, null, onTrackCfg);
  videoPlayer?.apply();
  await attachAudio();
  if (forceSetup) {
    if (record.status === 'failed' && record.error) toast(errorMessage(record.error, '上次字幕分析失败，请重试'));
    showSetup();
    return false;
  }
  return openTrack();
}

async function openTrack({ reuse = false } = {}) {
  setupOnBack = null;
  dom.setup.hidden = true;
  dom.viewport.hidden = restoreFailed;
  syncVideoLayout();
  dom.setup.textContent = '';
  dom.player.hidden = false;
  if (!audio.paused) audio.pause();
  if (reuse && track) {
    // 仅退出字幕管理，继续使用原阅读区、媒体时钟和播放状态。
    dom.scroller.scrollTop = readerScrollTop;
    relayout(false);
    wantVisible();
  } else {
    showState('正在加载…');
    apply(await readTrack());
  }
  // A transcript can finish after a failed history restore. Keep its retry action.
  if (!restoreFailed) showTrackState();
  engine.setSuspended(false);
  // Immersive video uses transforms to center these elements; preserve that layout.
  enterView(dom.scroller, 'fade');
  enterView(dom.player, 'fade');
  return true;
}

async function readTrack() {
  let data = await trackData(record.id);
  if (!data || !Array.isArray(data.sentences)) {
    const saved = await transcriptBlob(record.id);
    if (saved) {
      try {
        record = await savePreparedTranscript(record.id,
          new File([saved], record.transcript?.name || 'transcript.json'), record.lang);
        data = await trackData(record.id);
      } catch (err) { toast(errorMessage(err, '字幕加载失败，请重新导入')); }
    }
    data ||= plainTrack(record);
  }
  return Track.fromData(data, objUrl);
}

/** 用新曲目重建阅读区: Reader / VirtualList / Translator 都是一曲一份. */
function apply(next) {
  player?.overlays.reset();
  const savedPlace = entryFavorite && next.S ? favoritePosition(entryFavorite, next) : null;
  const sameMedia = track?.id === next.id && !savedPlace;
  if (sameMedia && Number.isFinite(audio.duration)) next.duration = audio.duration;
  track = next;
  document.documentElement.dataset.subtitleMode = next.raw.subtitleMode || 'analyzed';
  const title = (record && record.title) || next.title;
  next.title = title;
  document.title = title + ' · Lingua';
  setSetting('track', next.id);
  // 这条音频到底支持哪些显示层, 由 track.json 自述的 features 说了算
  initTrackCfg(next.id, next.lang, next.features, onTrackCfg);
  videoPlayer?.apply();

  explain.close();
  closeWordCard();
  closeChat();
  dom.viewport.textContent = '';
  dom.scroller.scrollTop = 0;
  reader = new Reader(dom.viewport, next, metrics);
  blindProgress = new BlindReadProgress(next, trackCfg.blindRead);
  delayedProgress = new DelayedRevealProgress(next);
  syncBlindRead();
  vlist = new VirtualList(dom.scroller, dom.viewport, reader, metrics);
  vlist.followSingle = dom.app.classList.contains('is-immersive');
  engine.reader = reader;
  engine.vlist = vlist;
  explain.setTrack(next);

  if (translator) translator.stop();
  translator = createTranslator(next, {
    lang: trackCfg.lang,
    onApply: applyTranslations,
    onError: (msg) => toast('翻译失败：' + msg),
  });

  dom.timeNow.textContent = fmtTime(audio.currentTime);
  dom.timeTotal.textContent = fmtTime(next.duration);
  dom.seek.setAttribute('aria-valuemax', (next.duration || 0).toFixed(1));

  metrics.sync(dom.viewport.clientWidth);
  vlist.reset(next.S);
  vlist.update(true);
  engine.attach(next, { sameMedia });
  paintRepeat();
  paintSpeed();
  paintShadow(engine.shadow, engine.shadowS, engine.speakUntil);
  // 同一媒体换字幕不重新续播，也不打断尚未完成的首次定位。
  if (!sameMedia) {
    player.setTrack({ id: next.id, title, position: record?.position, startAt: savedPlace?.time });
    if (!objUrl) player.suspendProgress(true);
  }
  if (entryFavorite && next.S) {
    toast(savedPlace ? '已定位到收藏原文' : '字幕已变更，未找到收藏原文；收藏内容仍保留');
    entryFavorite = null;
  }
  dom.btnPin.disabled = !next.S;
  dom.btnExplain.disabled = !next.S || next.raw.subtitleMode === 'plain';
  syncTranslate();
}

function showTrackState() {
  if (track.S) clearState();
  else {
    showState('');
    dom.readerState.append(button('导入字幕', { main: true, glyph: 'i-doc', onPick: () => showSetup() }));
  }
}

// ---------------------------------------------------------------- 翻译

/*  译文是异步补齐的: 一批到达 → 写进 DOM → 只重量这几行 → 让引擎重新算滚动位置.
    translate.js 已经把结果攒到一帧一批, 这里不再节流。                      */

function applyTranslations(batch) {
  if (!reader) return;
  const list = [];
  for (const [i, text] of batch) if (reader.setTranslation(i, text, translator.lang)) {
    list.push(i);
  }
  if (list.length) { videoPlayer?.refreshPip?.(); audioPip?.refresh(); }   // 小窗里的译文跟着补齐
  if (list.length) void explain.refreshTranslation();
  if (!list.length || !vlist) return;
  if (document.documentElement.dataset.tr === '0') return;   // 没显示译文, 高度不变
  if (!dom.setup.hidden) { pendingForce = true; return; }   // 阅读区恢复可见后再量译文高度
  vlist.invalidate(list);
  engine.markScrollDirty();
}

/** 视口内优先翻; 滚动与句子切换都会触发, 140ms 合并一次. */
const wantVisible = debounce(() => {
  if (!dom.setup.hidden || !translator || !vlist || !trackCfg.tr) return;
  const st = dom.scroller.scrollTop;
  const vh = dom.scroller.clientHeight;
  //  焦点句 = 正在朗读的那句 (没在放就是视口第一句): 队列从它往后出队,
  //  于是听到哪儿就先翻哪儿之后的, 而不是每次都从整曲第一句重新排。
  translator.setFocus(curIndex());
  translator.want(vlist.indexAt(st) - HOT_BACK, vlist.indexAt(st + vh) + HOT_AHEAD);
}, 140);

/** 开关/语言变化后重新对齐翻译器状态. */
function syncTranslate() {
  if (!translator || editingSubtitle) return;
  translator.setEnabled(!!trackCfg.tr, trackCfg.lang);
  if (sweepTimer) { clearTimeout(sweepTimer); sweepTimer = 0; }
  if (!trackCfg.tr) return;
  wantVisible();
  sweepTimer = setTimeout(() => { sweepTimer = 0; if (translator) translator.sweep(); }, SWEEP_DELAY);
}

// ---------------------------------------------------------------- 重排

/*  字号/显示层/窗口宽度变化后, 句子高度全都变了: 重新量一遍 CSS,
    重算全部预测高度, 并把当前句留在原来的视觉位置。               */

let pendingForce = false;

const runRelayout = rafOnce(() => {
  if (!dom.setup.hidden || !track || !vlist || engine.presentationHidden) return;
  const force = pendingForce;
  pendingForce = false;
  syncFollowAlign();
  const changed = metrics.sync(dom.viewport.clientWidth);
  if (!changed && !force) { engine.markScrollDirty(); return; }
  const active = reader.activeS;
  const keepActive = active >= 0 && engine.follow;
  vlist.remeasure(keepActive ? active : vlist.indexAt(dom.scroller.scrollTop),
    keepActive ? engine.followAlign : 0);
  if (keepActive) engine.scrollToActive();
  else engine.markScrollDirty();
});

function relayout(force) {
  pendingForce = pendingForce || !!force;
  runRelayout();
}

/** Immersive subtitles are one non-wrapping line; follow the spoken word horizontally. */
const followSubtitleX = rafOnce(() => {
  if (!videoPlayer || !engine.follow || !dom.app.classList.contains('is-immersive')) return;
  const word = dom.scroller.querySelector('.s.is-active .w.is-cur');
  if (!word) return;
  const wr = word.getBoundingClientRect();
  const sr = dom.scroller.getBoundingClientRect();
  const pad = 24;
  if (wr.left < sr.left + pad) dom.scroller.scrollLeft -= sr.left + pad - wr.left;
  else if (wr.right > sr.right - pad) dom.scroller.scrollLeft += wr.right - (sr.right - pad);
});

// ---------------------------------------------------------------- 阅读区交互

function restartTranslator() {
  translator?.stop();
  translator = createTranslator(track, { lang: trackCfg.lang, onApply: applyTranslations,
    onError: (msg) => toast('翻译失败：' + msg) });
  syncTranslate();
}

async function editSubtitle(i, { onBack } = {}) {
  if (editingSubtitle) return;
  editingSubtitle = true;
  const original = track, lang = trackCfg.lang;
  translator?.stop();
  player.overlays.open('subtitle-edit');
  let closed = false, transferred = false;
  const finish = ({ dismissed } = {}) => {
    editingSubtitle = false;
    if (track === original) restartTranslator();
    if (dismissed && !sheetOpen() && track === original && pageActive && !engine.suspended) onBack?.();
    player.overlays.close('subtitle-edit');
  };
  openSheet('修改字幕', el('p', 'field-hint', '正在读取字幕…'), { cls: 'sheet-sentence', onClose: (reason) => {
    if (!transferred) { closed = true; finish(reason); }
  } });
  try {
    const defaults = await subtitleEditDefaults(original, i, lang);
    if (closed || track !== original) return;
    transferred = true;
    openSubtitleEditor(defaults, { onClose: finish, onSave: async (values, hooks) => {
      const prepared = await prepareSubtitleEdit(original, i, { ...values, lang }, hooks);
      hooks.signal.throwIfAborted();
      hooks.onCommit();
      record = await saveSubtitleEdit(original, prepared);
      const live = original.sentences;
      Object.assign(original, Track.fromData(prepared.data, objUrl));
      original.sentences.forEach((s, at) => {
        s.translation = at === i ? prepared.translation : live[at].translation;
        s.translationLang = at === i ? lang : live[at].translationLang;
      });
      const anchor = vlist.indexAt(dom.scroller.scrollTop);
      document.documentElement.dataset.subtitleMode = original.raw.subtitleMode;
      initTrackCfg(original.id, original.lang, original.features, onTrackCfg);
      blindProgress = new BlindReadProgress(original, trackCfg.blindRead);
      delayedProgress = new DelayedRevealProgress(original);
      syncBlindRead();
      reader.clearAll();
      reader.cache.clear();
      metrics.sync(dom.viewport.clientWidth);
      vlist.remeasure(anchor, 0);
      engine.refreshTrack();
      explain.setTrack(original);
      dom.btnExplain.disabled = original.raw.subtitleMode === 'plain';
      videoPlayer?.refreshPip?.();
      audioPip?.refresh();
      updateFileState();
      toast('字幕已保存');
    } });
  } catch (error) {
    if (!closed) { closeSheet(); toast(errorMessage(error, '字幕读取失败，请重试')); }
  }
}

let stuck = false;
const press = { id: -1, x: 0, y: 0, i: -1, timer: 0 };
let pressFired = false;

function curIndex() {
  if (reader && reader.activeS >= 0) return reader.activeS;
  return vlist ? vlist.indexAt(dom.scroller.scrollTop) : 0;
}

function seekWord(i, j) {
  if (!track) return;
  const s = track.sentences[i];
  const w = s && s.words[j];
  engine.seekSentence(i, s && s.wordTiming && w && w.start != null ? w.start : null);
  engine.kick();
}

/** 点词: 先 seek, 再按开关暂停播放并弹释义卡片. */
function onReaderClick(e) {
  if (!track) return;
  if (pressFired) { pressFired = false; return; }
  const art = e.target.closest('.s');
  if (!art) return;
  const i = +art.dataset.i;
  if (reader.delayed && e.target.closest('[data-blind="hidden"], .s-tr')) return;
  if (e.target.closest('.s-tr') && reader.revealTranslation(i)) {
    setTrackCfg('blindRead', blindProgress.snapshot(true));
    return;
  }
  const chip = e.target.closest('.w');
  if (!chip) { engine.seekSentence(i, null); engine.kick(); return; }
  const j = +chip.dataset.j;
  if (reader.revealWord(i, j)) {
    setTrackCfg('blindRead', blindProgress.snapshot(true));
    return;
  }
  seekWord(i, j);
  const w = track.sentences[i] && track.sentences[i].words[j];
  if (trackCfg.card && w && w.pos !== 'punct' && sentenceAnalyzed(track, track.sentences[i])) {
    player.overlays.open('word');
    openWordCard({ track, i, j, lang: trackCfg.lang,
      getAudioBlob: audio.sourceBlob ? () => audio.sourceBlob : undefined,
      onClose: () => player.overlays.close('word') });
  }
}

function cancelPress() {
  if (press.timer) { clearTimeout(press.timer); press.timer = 0; }
}

function onPressStart(e) {
  if (e.button > 0 || e.isPrimary === false) return;
  cancelPress();
  if (e.target.closest('[data-blind="hidden"]')) { pressFired = false; return; }
  const art = e.target.closest('.s');
  if (!art) return;
  cancelPress();
  pressFired = false;
  press.id = e.pointerId;
  press.x = e.clientX;
  press.y = e.clientY;
  press.i = +art.dataset.i;
  press.timer = setTimeout(() => {
    press.timer = 0;
    pressFired = true;
    openExplain(press.i);
    if (navigator.vibrate) { try { navigator.vibrate(12); } catch { /* 忽略 */ } }
  }, LONG_PRESS);
}

function onPressMove(e) {
  if (!press.timer || e.pointerId !== press.id) return;
  if (Math.abs(e.clientX - press.x) > 8 || Math.abs(e.clientY - press.y) > 8) {
    pressFired = true;
    cancelPress();
  }
}

function wireReader() {
  const sc = dom.scroller;
  sc.addEventListener('scroll', () => {
    engine.onScroll();
    // A queued follow-scroll can arrive just after a paused video press begins.
    // Pointer movement and wheel still cancel an intentional subtitle gesture.
    if (!videoPlayer || !audio.paused) cancelPress();
    wantVisible();
    const on = sc.scrollTop > 2;
    if (on !== stuck) { stuck = on; dom.topbar.classList.toggle('is-stuck', on); }
  }, { passive: true });
  sc.addEventListener('wheel', cancelPress, { passive: true });
  for (const ev of ['touchstart', 'pointerdown']) {
    sc.addEventListener(ev, (event) => {
      // A reveal-only tap must not start the manual-scroll hold and skip the next cue.
      // Actual wheel/touch movement still cancels follow through the handlers below.
      if (event.target.closest('[data-blind="hidden"]')) return;
      engine.noteUserScroll();
    }, { passive: true });
  }
  for (const ev of ['wheel', 'touchmove']) {
    sc.addEventListener(ev, () => engine.noteUserScroll({ unpin: true }), { passive: true });
  }
  sc.addEventListener('pointerdown', (event) => {
    // Scrollbar dragging is manual scrolling too; ordinary subtitle taps retain follow.
    const rect = sc.getBoundingClientRect();
    if (sc.offsetWidth > sc.clientWidth && event.clientX >= rect.left + sc.clientWidth) {
      engine.noteUserScroll({ unpin: true });
    }
  }, { passive: true });
  sc.addEventListener('keydown', (event) => {
    if (event.target.closest('input, textarea, select, button, [contenteditable]')) return;
    if (['PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) {
      engine.noteUserScroll({ unpin: true });
    }
  });
  new ResizeObserver(() => relayout(false)).observe(sc);
  let activityPip = false, nativeActive = true;
  const syncPresentation = () => {
    engine.setPresentationHidden(document.hidden || !nativeActive || activityPip);
    if (!engine.presentationHidden) relayout(false);
  };
  document.addEventListener('visibilitychange', syncPresentation);
  window.addEventListener('native-app-state', ({ detail }) => { nativeActive = detail.active; syncPresentation(); });
  window.addEventListener('native-pip', ({ detail }) => {
    if (typeof detail.active !== 'boolean') return;
    activityPip = detail.active; syncPresentation();
  });
  syncPresentation();

  dom.viewport.addEventListener('click', onReaderClick);
  dom.viewport.addEventListener('keydown', (event) => {
    if (!event.target.closest('.w[data-blind], .s-tr[data-blind]') || !['Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    pressFired = false;
    onReaderClick(event);
  });
  dom.viewport.addEventListener('pointerdown', onPressStart);
  dom.viewport.addEventListener('pointermove', onPressMove);
  dom.viewport.addEventListener('pointerup', cancelPress);
  dom.viewport.addEventListener('pointercancel', cancelPress);
  dom.viewport.addEventListener('contextmenu', (event) => {
    const art = event.target.closest('.s');
    if (!art) return;
    event.preventDefault();
    if (event.target.closest('[data-blind="hidden"]')) return;
    if (!press.timer && !pressFired) openExplain(+art.dataset.i);
  });
}

// ---------------------------------------------------------------- 工具行

/** 长按打开的本地逐词拆解 (不调模型). */
function openExplain(i, state) {
  if (!track?.S || !pageActive || engine.suspended) return;
  const at = i >= 0 ? i : curIndex();
  if (explain.isOpen) return;
  player.overlays.open('explain');
  explain.open(at, state);
  engine.markScrollDirty();
  if (engine.follow) engine.scrollToActive();
}

/** 工具条的「讲解」: 2/3 屏对话框, 流式讲解当前句. */
function toggleChat() {
  if (!track?.S || track.raw.subtitleMode === 'plain') return;
  if (chatOpen()) { closeChat(); return; }
  showChat(curIndex());
}

function showChat(i, { onBack } = {}) {
  if (!track?.sentences[i]) return;
  const original = track;
  player.overlays.open('chat');
  dom.btnExplain.setAttribute('aria-pressed', 'true');
  openChat({
    track, i, lang: trackCfg.lang,
    onClose: ({ dismissed } = {}) => {
      dom.btnExplain.setAttribute('aria-pressed', 'false');
      if (dismissed && track === original && pageActive && !engine.suspended) onBack?.();
      player.overlays.close('chat');
    },
  });
}

/** Topbar and the immersive toolbar share one settings entry. */
function openDisplay() {
  if (track) openTrackSheet(track, { translator, video: videoPlayer,
    onSubtitles: () => { closeSheet(); showSetup(openDisplay); } });
}

function paintRepeat() {
  const mode = engine.repeat;
  dom.btnRepeat.setAttribute('aria-pressed', mode ? 'true' : 'false');
  dom.btnRepeat.querySelector('.tool-t').textContent = REPEAT_LABEL[mode];
  dom.btnRepeat.querySelector('use').setAttribute('href', mode === 1 ? '#i-repeat1' : '#i-repeat');
}

function paintSpeed() {
  const r = audio.playbackRate;
  const one = Math.abs(r - 1) < 0.01;
  dom.speedText.textContent = one ? '速度' : r + 'x';
  dom.btnSpeed.setAttribute('aria-pressed', one ? 'false' : 'true');
}

let hintText = '';

/** 跟读状态机的界面反馈 (按钮已隐藏, 逻辑留着备用). */
function paintShadow(kind, i, until) {
  dom.btnShadow.setAttribute('aria-pressed', kind === 'off' ? 'false' : 'true');
  const total = track ? track.S : 0;
  let text = '';
  if (kind === 'listen') text = `跟读 ${i + 1}/${total} · 播放示范`;
  else if (kind === 'speak' || kind === 'tick') {
    const left = Math.max(0, Math.ceil((until - performance.now()) / 1000));
    text = `跟读 ${i + 1}/${total} · 请跟读，剩余 ${left} 秒`;
  }
  if (text === hintText) return;
  hintText = text;
  dom.hint.textContent = text;
  const hide = !text;
  if (dom.hint.hidden !== hide) { dom.hint.hidden = hide; engine.markScrollDirty(); }
}

function wireTools() {
  engine.onFollowChange = (on) => dom.btnPin.setAttribute('aria-pressed', String(on));
  dom.btnPin.addEventListener('click', () => {
    if (!track) return;
    const on = !engine.follow;
    engine.setFollow(on);
    toast(on ? '已开启字幕跟随' : '已关闭字幕跟随');
  });

  dom.btnExplain.addEventListener('click', toggleChat);

  dom.btnRepeat.addEventListener('click', () => {
    if (!track) return;
    engine.setRepeat((engine.repeat + 1) % 3);
    paintRepeat();
    toast(['已关闭循环播放', '单句循环', '全部循环'][engine.repeat]);
  });

  dom.btnSpeed.addEventListener('click', () => openSpeedSheet(audio, (rate) => {
    audio.playbackRate = rate;
    setSetting('rate', rate);
    paintSpeed();
    closeSheet();
  }));

  dom.btnDisplay.addEventListener('click', openDisplay);
  audio.addEventListener('ratechange', paintSpeed);

  engine.onCursor = (s, w, changed) => {
    if (changed) {
      wantVisible();
      if (engine.follow && dom.app.classList.contains('is-immersive')) dom.scroller.scrollLeft = 0;
    }
    followSubtitleX();
  };
  engine.onShadowState = paintShadow;

  //  字幕给的时长只到最后一句结束, 真实时长要等浏览器读完音频头; 回写库里,
  //  首页的列表就能显示准确的时长, 下次再分析也能把它当参数带给后端。
  audio.addEventListener('loadedmetadata', async () => {
    if (!record) return;
    try {
      const updated = await setDuration(record.id, audio.duration);
      if (updated) record = updated;
    } catch (error) { console.warn('Media duration was not saved', error); }
    if (track && Number.isFinite(audio.duration)) {
      track.duration = audio.duration;
      dom.timeTotal.textContent = fmtTime(audio.duration);
      dom.seek.setAttribute('aria-valuemax', audio.duration.toFixed(1));
    }
  });

  dom.closeOverlays = () => {
    if (isCardOpen()) { closeWordCard(); return; }
    if (chatOpen()) { closeChat(); return; }
    if (sheetOpen()) { closeSheet(); return; }
    if (explain.isOpen) { explain.close(); engine.markScrollDirty(); return; }
    if (engine.shadow !== 'off') engine.setShadow(false);
  };
}

/** 全局设置回调; `layout` 表示句子高度会变, 需要整表重排. */
function onSetting(key, value, layout) {
  if (key === 'rate') { audio.playbackRate = value; paintSpeed(); }
  if (layout) relayout(true);
  else engine.kick();
}

/** 本条音频的配置回调. */
function onTrackCfg(key, value, layout) {
  if (key === 'blindRead') { syncBlindRead(); return; }
  audioPip?.refresh();
  if (key === 'lang') void explain.refreshTranslation();
  if (key === 'video') { videoPlayer?.apply(); return; }
  if (key === 'tr' || key === 'lang') { syncTranslate(); videoPlayer?.refreshPip?.(); }
  if (layout) relayout(true);
  else engine.kick();
}

// ---------------------------------------------------------------- 启动

function syncBlindRead() {
  const delayed = !!trackCfg.blindRead.delayed;
  const enabled = trackCfg.blindRead.enabled || delayed;
  delayedProgress?.setTime(engine.scrubbing ? engine.scrubTime : audio.currentTime);
  reader?.setBlindRead(enabled, delayed ? delayedProgress : blindProgress, delayed);
  dom.blindControls.hidden = !enabled;
  dom.blindControls.classList.toggle('is-delayed', delayed);
  dom.blindControls.setAttribute('aria-label', delayed ? '延迟揭晓控制' : '盲读控制');
  syncBlindControls();
  for (const button of dom.modeButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.mode ===
      (delayed ? 'delayed' : trackCfg.blindRead.enabled ? 'blind' : 'read')));
  }
  engine.kick();
}

function syncBlindControls() {
  for (const button of dom.blindControls.querySelectorAll('button')) {
    const action = button.dataset.blindAction;
    const sentenceOnly = action === 'reveal' || action === 'hide';
    button.hidden = sentenceOnly && !!trackCfg.blindRead.delayed;
    const needsSentence = sentenceOnly || action === 'prev' || action === 'next';
    button.disabled = (needsSentence && !track?.S) || (!sentenceOnly && !objUrl);
  }
}

function onBlindControl(event) {
  const button = event.target.closest('[data-blind-action]');
  if (!button || button.disabled || button.hidden
    || !(trackCfg.blindRead.enabled || trackCfg.blindRead.delayed) || !track) return;
  const action = button.dataset.blindAction;
  // Read the media clock so rapid actions also work before the next render frame.
  const i = Math.max(0, locate(track.sStart, track.S, audio.currentTime + .004, reader?.activeS));
  if (action === 'reveal' || action === 'hide') {
    if (reader?.setSentenceRevealed(i, action === 'reveal')) {
      setTrackCfg('blindRead', blindProgress.snapshot(true));
    }
  } else if (action === 'prev' || action === 'next') {
    engine.seekSentence(clamp(i + (action === 'prev' ? -1 : 1), 0, track.S - 1));
  }
}

async function boot() {
  loadConfig();
  initSettings(onSetting);
  dom.blindControls.addEventListener('click', onBlindControl);
  for (const button of dom.modeButtons) {
    button.addEventListener('click', () => {
      if (!blindProgress || !dom.setup.hidden) return;
      setTrackCfg('blindRead', { ...blindProgress.snapshot(button.dataset.mode === 'blind'),
        ...(button.dataset.mode === 'delayed' ? { delayed: true } : {}) });
    });
  }
  wireReader();
  nativeReady(); // A valid entry point is ready before network or large media reads.
  dom.btnBack.addEventListener('click', async () => {
    if (!dom.setup.hidden) {
      const onBack = setupOnBack;
      await openTrack({ reuse: true });
      onBack?.();
      return;
    }
    if (videoPlayer?.isImmersive()) { void videoPlayer.leaveHorizontal(); return; }
    if (history.length > 1) history.back();
    else location.href = new URLSearchParams(location.search).has('favorite') ? 'index.html#favorites' : 'index.html';
  });
  window.addEventListener('native-back', (event) => {
    if (dom.setup.hidden) return;
    event.preventDefault();
    dom.btnBack.click();
  });

  const q = new URLSearchParams(location.search);
  const id = q.get('track') || settings.track;
  if (q.has('favorite')) {
    try {
      const favorite = await getFavorite(q.get('favorite'));
      if (favorite?.track === id) entryFavorite = favorite;
    } catch (error) { toast(errorMessage(error, '收藏读取失败')); }
  }
  if (!id) {
    dom.player.hidden = true;
    showState('未选择媒体', '请返回首页选择或导入音频、视频');
    return;
  }
  await load(id, q.get('setup') === '1');
  dom.btnFiles.addEventListener('click', repairFiles);
  if (record?.audio?.missing && q.get('setup') !== '1') repairFiles();

  // 本地字体加载完再校一次度量: 字体一换, 所有宽度都要重量.
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => relayout(true));
}

async function showPlaybackError(error, { restore = false } = {}) {
  if (!pageActive || error instanceof AudioChangedError) return;
  if (error?.code === 'MEDIA_MISSING') {
    markMediaMissing();
    return;
  }
  const epoch = pageEpoch;
  const query = new URLSearchParams(location.search);
  const failure = await playbackError(error, record?.id || query.get('track'));
  if (epoch !== pageEpoch) return;
  console.error('Player load failed', error, failure);
  if (restore) {
    restoreFailed = true;
    dom.viewport.hidden = true;
  }
  dom.btnPlay.disabled = true;
  showState('播放器加载失败', failure?.name === 'AbortError' ? '本地数据读取中断' : errorMessage(failure, '请稍后重试'));
  const disconnected = failure?.code === 'STORE_CONNECTION_LOST';
  const retry = button(disconnected ? '重新加载播放页' : '重试', {
    main: true, glyph: 'i-refresh', onPick: () => {
      if (!pageActive || document.hidden || !retry.isConnected || retry.disabled || sheetOpen() || editingSubtitle) return;
      retry.disabled = true;
      location.reload();
    },
  });
  dom.readerState.append(retry);
  if (!disconnected) return;
  const home = query.get('home');
  const recover = home && history.length > 1 && nativeApp()?.libraryRecovery;
  const action = button(recover ? '返回首页并重新加载' : '返回首页', {
    onPick: async () => {
      if (!pageActive || document.hidden || !action.isConnected || action.disabled || sheetOpen() || editingSubtitle) return;
      const before = pageEpoch;
      action.disabled = true;
      if (recover) {
        try { await recover({ home }); }
        catch { /* The home page still offers its own manual reload. */ }
      }
      action.disabled = false;
      if (before !== pageEpoch || document.hidden) return;
      if (history.length > 1) history.back();
      else location.replace('index.html');
    },
  });
  dom.readerState.append(action);
}

boot().catch(showPlaybackError);

// 带 ?debug 时挂一个只读句柄, 方便在控制台里看内部状态 (高度表/游标/翻译进度)
if (new URLSearchParams(location.search).has('debug')) {
  window.LT = {
    engine, metrics, relayout,
    get track() { return track; },
    get reader() { return reader; },
    get vlist() { return vlist; },
    get translator() { return translator; },
  };
}
