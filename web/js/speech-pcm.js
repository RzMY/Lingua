/** Bridge wire format is little-endian Float32, independent of device byte order. */
export function speechPCMBase64(samples) {
  const view = new DataView(new ArrayBuffer(samples.length * 4));
  for (let i = 0; i < samples.length; i++) view.setFloat32(i * 4, samples[i], true);
  const bytes = new Uint8Array(view.buffer), pieces = [];
  for (let at = 0; at < bytes.length; at += 8192) pieces.push(String.fromCharCode(...bytes.subarray(at, at + 8192)));
  return btoa(pieces.join(''));
}

/** Preserve synthesized levels and keep samples inside the PCM output range. */
export function playbackSamples(samples, sampleRate) {
  if (!Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 192000 ||
      !(samples instanceof Float32Array) || !samples.length || samples.length > sampleRate * 30) {
    throw Error('语音包合成音频格式无效或超过 30 秒');
  }
  let output = samples;
  for (let i = 0; i < samples.length; i++) {
    const value = samples[i];
    if (!Number.isFinite(value)) throw Error('语音包输出采样无效');
    if (value < -1 || value > 1) {
      if (output === samples) output = samples.slice();
      output[i] = Math.max(-1, Math.min(1, value));
    }
  }
  return output;
}
