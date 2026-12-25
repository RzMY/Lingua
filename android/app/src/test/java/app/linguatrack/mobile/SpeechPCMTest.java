package app.linguatrack.mobile;

import static org.junit.Assert.*;
import java.nio.*;
import org.junit.Test;

public class SpeechPCMTest {
    @Test public void preservesLevelsAndClampsOnlyOutsideThePcmRange() {
        float[] input = {-2, -.25f, 0, .001f, .5f, 2};
        assertArrayEquals(new short[] {-32768, -8192, 0, 33, 16384, 32767}, SpeechPCM.render(input, 16000, 1, 1));
        assertArrayEquals(new short[] {8192, -4096}, SpeechPCM.render(new float[] {.5f, -.25f}, 48000, 2, .5));
        assertArrayEquals(new short[input.length], SpeechPCM.render(input, 16000, 1, 0));
    }

    @Test public void enginePcmFormatsDecodeAndInvalidDataIsRejected() {
        assertArrayEquals(new float[] {-1, 0, 127 / 128f}, SpeechPCM.decode(new byte[] {0, (byte) 128, (byte) 255}, 3, 16000, 1), 0);
        ByteBuffer s16 = ByteBuffer.allocate(6).order(ByteOrder.nativeOrder()); s16.putShort((short) -32768).putShort((short) 0).putShort((short) 16384);
        assertArrayEquals(new float[] {-1, 0, .5f}, SpeechPCM.decode(s16.array(), 2, 16000, 1), 0);
        ByteBuffer f32 = ByteBuffer.allocate(8).order(ByteOrder.nativeOrder()); f32.putFloat(.25f).putFloat(-.5f);
        assertArrayEquals(new float[] {.25f, -.5f}, SpeechPCM.decode(f32.array(), 4, 48000, 2), 0);
        assertThrows(IllegalArgumentException.class, () -> SpeechPCM.decode(new byte[3], 2, 16000, 1));
        assertThrows(IllegalArgumentException.class, () -> SpeechPCM.render(new float[] {Float.NaN}, 16000, 1, 1));
        assertThrows(IllegalArgumentException.class, () -> SpeechPCM.render(new float[] {1}, 16000, 2, 1));
        for (double gain : new double[] {Double.NaN, Double.POSITIVE_INFINITY, -.1, 1.1})
            assertThrows(IllegalArgumentException.class, () -> SpeechPCM.render(new float[] {1}, 16000, 1, gain));
    }
}
