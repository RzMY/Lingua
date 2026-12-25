package app.linguatrack.mobile;

import static org.junit.Assert.*;
import android.content.Context;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import com.getcapacitor.*;
import java.io.File;
import java.util.UUID;
import java.util.concurrent.*;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class SpeechAudioPluginTest {
    static class Call extends PluginCall {
        final CountDownLatch done = new CountDownLatch(1);
        JSObject result; String error, code;
        Call(String method, JSObject data) { super(null, "SpeechAudio", UUID.randomUUID().toString(), method, data); }
        @Override public void resolve(JSObject data) { result = data; done.countDown(); }
        @Override public void resolve() { done.countDown(); }
        @Override public void reject(String message, String code) { error = message; this.code = code; done.countDown(); }
        void await() throws InterruptedException { assertTrue("Native call timed out", done.await(50, TimeUnit.SECONDS)); }
    }
    static Call speech() {
        JSObject data = new JSObject(); data.put("id", UUID.randomUUID().toString()); data.put("text", "Hello! It is a lovely day.");
        data.put("lang", "en-US"); data.put("volume", 1.0); return new Call("speak", data);
    }
    static Call externalPCM() {
        int rate = 16000;
        java.nio.ByteBuffer bytes = java.nio.ByteBuffer.allocate(rate * 4).order(java.nio.ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < rate; i++) bytes.putFloat((float) (.1 * Math.sin(2 * Math.PI * 1000 * i / rate)));
        JSObject data = new JSObject(); data.put("id", UUID.randomUUID().toString()); data.put("sampleRate", rate);
        data.put("pcm", android.util.Base64.encodeToString(bytes.array(), android.util.Base64.NO_WRAP));
        return new Call("playPCM", data);
    }
    @Test public void externalPcmUsesMediaPlaybackAndCancelsOnlyItsOwnId() throws Exception {
        try (ActivityScenario<MainActivity> activity = ActivityScenario.launch(MainActivity.class)) {
            SpeechAudioPlugin[] plugin = new SpeechAudioPlugin[1];
            activity.onActivity(a -> plugin[0] = (SpeechAudioPlugin) a.getBridge().getPlugin("SpeechAudio").getInstance());
            Call capabilities = new Call("capabilities", new JSObject()); plugin[0].capabilities(capabilities); capabilities.await();
            assertTrue(capabilities.result.getBool("externalPCM"));
            for (int i = 0; i < 2; i++) {
                Call call = externalPCM(); plugin[0].playPCM(call); call.await(); assertNull(call.error);
            }
            Call old = externalPCM(); plugin[0].playPCM(old);
            Call next = externalPCM(); plugin[0].playPCM(next); old.await(); assertEquals("SPEECH_CANCELLED", old.code);
            JSObject id = new JSObject(); id.put("id", old.getString("id"));
            Call stale = new Call("cancel", id); plugin[0].cancel(stale); stale.await(); next.await(); assertNull(next.error);
            Call stopped = externalPCM(); plugin[0].playPCM(stopped);
            id = new JSObject(); id.put("id", stopped.getString("id"));
            Call cancel = new Call("cancel", id); plugin[0].cancel(cancel); cancel.await(); stopped.await(); assertEquals("SPEECH_CANCELLED", stopped.code);
            Call malformed = externalPCM(); malformed.getData().put("pcm", "AA==");
            plugin[0].playPCM(malformed); malformed.await(); assertEquals("SPEECH_FORMAT", malformed.code);
        }
    }
    @Test public void systemTtsRendersRepeatedlyAndCancellationCleansTheSession() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        try (ActivityScenario<MainActivity> activity = ActivityScenario.launch(MainActivity.class)) {
            SpeechAudioPlugin[] plugin = new SpeechAudioPlugin[1];
            activity.onActivity(a -> plugin[0] = (SpeechAudioPlugin) a.getBridge().getPlugin("SpeechAudio").getInstance());
            assertNotNull(plugin[0]);
            Call capabilities = new Call("capabilities", new JSObject()); plugin[0].capabilities(capabilities); capabilities.await();
            assertNull(capabilities.error); assertTrue(capabilities.result.getBool("pcmVolume"));
            assertTrue("Test device needs installed system voices", capabilities.result.getJSONArray("voices").length() > 0);
            for (int i = 0; i < 3; i++) {
                Call call = speech(); plugin[0].speak(call); call.await(); assertNull(call.error);
            }
            Call old = speech(); plugin[0].speak(old);
            Call replacement = speech(); plugin[0].speak(replacement); old.await(); assertEquals("SPEECH_CANCELLED", old.code);
            JSObject oldId = new JSObject(); oldId.put("id", old.getString("id"));
            Call staleCancel = new Call("cancel", oldId); plugin[0].cancel(staleCancel); staleCancel.await();
            replacement.await(); assertNull(replacement.error);
            Call stopped = speech(); plugin[0].speak(stopped);
            JSObject id = new JSObject(); id.put("id", stopped.getString("id"));
            Call cancel = new Call("cancel", id); plugin[0].cancel(cancel); cancel.await(); stopped.await(); assertEquals("SPEECH_CANCELLED", stopped.code);
            File[] files = context.getCacheDir().listFiles((dir, name) -> name.startsWith("lingua-speech-"));
            assertNotNull(files); assertEquals("Synthesis files must be deleted", 0, files.length);
        }
    }
}
