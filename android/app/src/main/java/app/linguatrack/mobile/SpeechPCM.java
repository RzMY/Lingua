package app.linguatrack.mobile;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/** Validate TTS audio and convert it to signed 16-bit playback samples. */
final class SpeechPCM {
    private static void validate(float[] samples, int rate, int channels) {
        if (rate < 8000 || rate > 192000 || channels < 1 || channels > 2 || samples.length == 0
            || samples.length % channels != 0 || samples.length > rate * channels * 30) {
            throw new IllegalArgumentException("合成音频格式无效或过长");
        }
        for (float sample : samples) if (!Float.isFinite(sample)) throw new IllegalArgumentException("音频采样无效");
    }
    static short[] render(float[] samples, int rate, int channels, double gain) {
        validate(samples, rate, channels);
        if (!Double.isFinite(gain) || gain < 0 || gain > 1) throw new IllegalArgumentException("发音音量无效");
        short[] out = new short[samples.length];
        for (int i = 0; i < samples.length; i++) {
            double scaled = Math.max(-1, Math.min(1, samples[i] * gain));
            out[i] = (short) Math.round(scaled * (scaled < 0 ? 32768 : 32767));
        }
        return out;
    }
    /** Android TTS raw PCM uses native byte order. Encoding constants match AudioFormat. */
    static float[] decode(byte[] bytes, int encoding, int rate, int channels) {
        int width = encoding == 3 ? 1 : encoding == 2 ? 2 : encoding == 4 ? 4 : 0;
        if (width == 0 || bytes.length == 0 || channels < 1 || channels > 2 || rate < 8000 || rate > 192000
            || bytes.length % (width * channels) != 0 || bytes.length / width > rate * channels * 30) {
            throw new IllegalArgumentException("此语音引擎输出的音频格式不受支持");
        }
        ByteBuffer buffer = ByteBuffer.wrap(bytes).order(ByteOrder.nativeOrder());
        float[] samples = new float[bytes.length / width];
        for (int i = 0; i < samples.length; i++) samples[i] = encoding == 3 ? ((buffer.get() & 255) - 128) / 128f
            : encoding == 2 ? buffer.getShort() / 32768f : buffer.getFloat();
        validate(samples, rate, channels);
        return samples;
    }
}
