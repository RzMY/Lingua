/** 本地截取原文与合成标准音频，统一输出单声道 MP3。 */
import { audioBlob } from './library.js';
import { audioDecodePlan, decodeMedia } from './workbench-media.js';
import { mp3ClipPlan } from './mp3-clips.js';
import { nativeApp } from './native.js';
import { randomId } from './util.js';
import { readTrackCfg } from './trackcfg.js';
import { speechLanguage } from './pronunciation-config.js';
import { selectSpeechVoice } from './pronunciation.js';
import { packId } from './voice-pack-catalog.js';
import { synthesizeVoicePack } from './voice-packs.js';
import { playbackSamples } from './speech-pcm.js';

const RATE = 24000;

// Native speech and ordinary PCM16 WAV need no installed browser decoder.
function pcm16(bytes, channels) {
  if (![1, 2].includes(channels) || bytes.byteLength % (channels * 2)) throw Error('发音数据无效');
  const view = new DataView(bytes);
  const samples = new Float32Array(bytes.byteLength / (2 * channels));
  for (let i = 0; i < samples.length; i++) {
    for (let ch = 0; ch < channels; ch++) samples[i] += view.getInt16((i * channels + ch) * 2, true) / (32768 * channels);
  }
  return samples;
}

// Decode only windows touching the selected range, including both sides of a segment boundary.
export async function clipReader(file, signal) {
  let plan;
  try { plan = await audioDecodePlan(file, { signal }); }
  catch { signal?.throwIfAborted(); } // Some small containers are supported only by the browser.
  let last, decoded;
  if (!plan) {
    try { decoded = await decodeMedia(file, { signal, sampleRate: RATE }); }
    catch {
      signal?.throwIfAborted();
      plan = await mp3ClipPlan(file, signal);
    }
  }
  return async ({ start, end }) => {
    const stop = Math.min(end, plan?.duration ?? decoded.duration);
    const length = Math.round((stop - start) * RATE);
    if (length <= 0 || length > RATE * 300) throw Error('音频片段长度无效或过长');
    if (plan?.code === 1 && plan.bits === 16 && plan.channels <= 2 && plan.sampleRate <= 48000) {
      const offset = (time) => plan.dataOffset + Math.round(time * plan.sampleRate) * plan.block;
      const bytes = await file.slice(offset(start), offset(stop)).arrayBuffer();
      return { samples: pcm16(bytes, plan.channels), sampleRate: plan.sampleRate };
    }
    const out = new Float32Array(length);
    function copy(buffer, time, duration, skip = 0) {
      const first = Math.max(0, Math.round((time - start) * RATE));
      const limit = Math.min(length, Math.round((time + duration - start) * RATE));
      const offset = Math.round((start - time + skip) * RATE) + first;
      if (offset + limit - first > buffer.length + RATE * .05) throw Error('音频片段解码不完整');
      for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
        const values = buffer.getChannelData(ch);
        for (let i = first; i < limit; i++) out[i] += (values[offset + i - first] || 0) / buffer.numberOfChannels;
      }
    }
    if (!plan) copy(decoded, 0, decoded.duration);
    else for await (const segment of plan.segments(start, stop)) {
      signal?.throwIfAborted();
      if (segment.silence) continue;
      if (last !== segment.time) {
        decoded = await decodeMedia(segment.file, { signal, sampleRate: RATE,
          channels: plan.channels, duration: segment.duration + segment.skip });
        last = segment.time;
      }
      copy(decoded, segment.time, segment.duration, segment.skip);
    }
    return { samples: out, sampleRate: RATE };
  };
}

async function standardSpeech(f, signal) {
  signal?.throwIfAborted();
  const prefs = readTrackCfg(f.track, f.lang).pronunciation;
  const lang = speechLanguage(f.lang), key = prefs.voices[lang];
  if (prefs.onlineVoices && packId(key)) return synthesizeVoicePack(key, f.text, lang, { signal });
  const native = nativeApp();
  // Web Speech and older app versions only play aloud. Never call speak() on those paths.
  if (!native?.speechExport) return null;
  const voice = selectSpeechVoice(lang, key, native.speechVoices);
  if (!voice?.localService) return null;
  const id = randomId();
  const abort = () => { void native.speechAudio.cancel({ id }).catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const { pcm, sampleRate, channels } = await native.speechAudio.speak({
      id, lang: voice.lang, voiceURI: voice.voiceURI, text: f.text, volume: 1, exportPCM: true,
    });
    signal?.throwIfAborted();
    const bytes = Uint8Array.from(atob(pcm), (s) => s.charCodeAt(0));
    return { samples: pcm16(bytes.buffer, channels), sampleRate };
  } finally { signal?.removeEventListener('abort', abort); }
}

async function mp3({ samples, sampleRate }, signal) {
  const { Mp3Encoder } = await import('./vendor/lamejs/lame.js');
  signal?.throwIfAborted();
  if (![8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000].includes(sampleRate)) {
    const Offline = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
    const ctx = new Offline(1, Math.round(samples.length * RATE / sampleRate), RATE);
    const source = ctx.createBufferSource();
    source.buffer = ctx.createBuffer(1, samples.length, sampleRate);
    source.buffer.copyToChannel(samples, 0);
    source.connect(ctx.destination); source.start();
    samples = (await ctx.startRendering()).getChannelData(0);
    sampleRate = RATE;
  }
  const encoder = new Mp3Encoder(1, sampleRate, 64), chunks = [];
  for (let i = 0; i < samples.length; i += 16384) {
    signal?.throwIfAborted();
    const input = Int16Array.from(samples.subarray(i, i + 16384), (v) =>
      Math.round(Math.max(-1, Math.min(1, v)) * (v < 0 ? 32768 : 32767)));
    chunks.push(encoder.encodeBuffer(input));
    if (i && i % 131072 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  chunks.push(encoder.flush());
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

export async function addTrackAudio(id, group, { signal, save, onEntry }) {
  let read;
  if (group.some((entry) => entry.range)) {
    try {
      const file = await audioBlob(id, { signal });
      if (file?.size) read = await clipReader(file, signal);
    } catch { signal?.throwIfAborted(); } // A missing or unsupported source must not drop its cards.
  }
  const clips = new Map(), voices = new Map();
  for (const entry of [...group].sort((a, b) => (a.range?.start || 0) - (b.range?.start || 0))) {
    signal?.throwIfAborted();
    onEntry();
    const { favorite: f, range } = entry;
    if (read && range) {
      const key = range.start + '-' + range.end;
      if (!clips.has(key)) {
        let bytes;
        try { bytes = await mp3(await read(range), signal); }
        catch { signal?.throwIfAborted(); }
        clips.set(key, bytes && save(bytes));
      }
      entry.original = clips.get(key);
    }
    const key = f.lang + '\x00' + f.text;
    if (!voices.has(key)) {
      let bytes;
      try {
        const speech = await standardSpeech(f, signal);
        if (speech) {
          speech.samples = playbackSamples(speech.samples, speech.sampleRate);
          bytes = await mp3(speech, signal);
        }
      } catch { signal?.throwIfAborted(); } // Anki TTS is the fallback for unrenderable voices.
      voices.set(key, bytes && save(bytes));
    }
    entry.standard = voices.get(key);
  }
}
