/** Long MP3s exceed the whole-file decoder's PCM budget. Index MPEG Layer III
 * frames in small reads, including VBR streams, and decode only selected windows. */
const rates = [44100, 48000, 32000];
const mpeg1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const mpeg2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

function frame(bytes, i) {
  const version = (bytes[i + 1] >> 3) & 3, full = version === 3;
  if (bytes[i] !== 0xff || (bytes[i + 1] & 0xe6) !== 0xe2 || version === 1) return null;
  const rate = rates[(bytes[i + 2] >> 2) & 3] / (full ? 1 : version === 2 ? 2 : 4);
  const bitrate = (full ? mpeg1 : mpeg2)[bytes[i + 2] >> 4];
  if (!rate || !bitrate) return null;
  const samples = full ? 1152 : 576;
  return { rate, samples, channels: bytes[i + 3] >> 6 === 3 ? 1 : 2,
    size: Math.floor(samples * 125 * bitrate / rate) + ((bytes[i + 2] >> 1) & 1) };
}

export async function mp3ClipPlan(file, signal) {
  const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
  let at = 0;
  if (String.fromCharCode(...head.subarray(0, 3)) === 'ID3') {
    at = 10 + head.subarray(6, 10).reduce((n, b) => n * 128 + (b & 127), 0);
  }
  let first, skip = 0;
  const offsets = [];
  while (at + 4 <= file.size) {
    signal?.throwIfAborted();
    const base = at, bytes = new Uint8Array(await file.slice(base, base + 512 * 1024).arrayBuffer());
    while (at - base + 4 <= bytes.length) {
      const header = frame(bytes, at - base);
      if (!header || at + header.size > file.size || (first && header.rate !== first.rate)) break;
      if (!first) {
        first = header;
        const sideInfo = first.samples === 1152 ? [17, 32] : [9, 17];
        const p = 4 + sideInfo[first.channels - 1];
        const tag = String.fromCharCode(...bytes.subarray(p, p + 4));
        if (tag === 'Xing' || tag === 'Info') {
          // The seek header isn't played. Include LAME encoder and decoder delay when supplied.
          const flags = bytes[p + 7];
          const ext = p + 8 + (flags & 1 ? 4 : 0) + (flags & 2 ? 4 : 0) + (flags & 4 ? 100 : 0) + (flags & 8 ? 4 : 0);
          if (ext + 24 <= header.size && /^(LAME|Lavc|Lavf)/.test(String.fromCharCode(...bytes.subarray(ext, ext + 4)))) {
            skip = 529 + bytes[ext + 21] * 16 + (bytes[ext + 22] >> 4);
          }
          at += header.size; continue;
        }
      }
      if (offsets.length >= 2000000) throw Error('MP3 时间索引过长');
      offsets.push(at); at += header.size;
    }
    if (at - base + 4 <= bytes.length) break; // trailing tags or invalid packet
  }
  if (offsets.length < 2) throw Error('无法提取 MP3 片段');
  const { rate, samples, channels } = first;
  const duration = (offsets.length * samples - skip) / rate;
  return { channels, duration, async *segments(from, to) {
    for (let time = Math.floor(from / 12) * 12; time < Math.min(to, duration); time += 12) {
      signal?.throwIfAborted();
      // Earlier packets supply the Layer III bit reservoir and resampling context.
      const start = Math.max(0, Math.floor((time * rate + skip) / samples) - 12);
      const end = Math.ceil(((time + 12) * rate + skip) / samples) + 2;
      yield { file: file.slice(offsets[start], offsets[end] ?? at, 'audio/mpeg'), time,
        skip: time + (skip - start * samples) / rate, duration: Math.min(12, duration - time) };
    }
  } };
}
