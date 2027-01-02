package app.linguatrack.mobile;

import static org.junit.Assert.*;
import android.content.*;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.os.IBinder;
import androidx.test.core.app.ActivityScenario;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.io.*;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class PlaybackServiceTest {
    private static File mediaFile(Context context) throws IOException {
        return mediaFile(context, 20000);
    }
    private static File mediaFile(Context context, int durationMs) throws IOException {
        File file = File.createTempFile("test-playback-", ".wav", context.getCacheDir());
        int samples = 8 * durationMs;
        ByteBuffer bytes = ByteBuffer.allocate(44 + samples * 2).order(ByteOrder.LITTLE_ENDIAN);
        bytes.put("RIFF".getBytes()).putInt(36 + samples * 2).put("WAVEfmt ".getBytes()).putInt(16)
            .putShort((short) 1).putShort((short) 1).putInt(8000).putInt(16000).putShort((short) 2).putShort((short) 16)
            .put("data".getBytes()).putInt(samples * 2);
        try (FileOutputStream out = new FileOutputStream(file)) { out.write(bytes.array()); }
        return file;
    }

    private final LinkedBlockingQueue<JSObject> events = new LinkedBlockingQueue<>();

    private void record(JSObject state) {
        if (!"timeupdate".equals(state.getString("event"))) events.add(state);
    }

    private JSObject expect(String event) throws InterruptedException {
        JSObject state = events.poll(5, TimeUnit.SECONDS);
        assertNotNull("Missing " + event, state);
        assertEquals(event, state.getString("event"));
        return state;
    }

    private PlaybackService prepare(ActivityScenario<MainActivity> activity, int durationMs) throws Exception {
        File file = mediaFile(InstrumentationRegistry.getInstrumentation().getTargetContext(), durationMs);
        activity.onActivity(a -> {
            PlaybackService service = PlaybackService.instance;
            service.setSink(this::record);
            service.prepare("seek-test", "Seek test", file, error -> assertNull(error));
        });
        expect("loadedmetadata");
        return PlaybackService.instance;
    }

    // Inspect the real decoder separately from the service's logical play/pause state.
    private static MediaPlayer decoder(PlaybackService service) throws Exception {
        var field = PlaybackService.class.getDeclaredField("player");
        field.setAccessible(true);
        return (MediaPlayer) field.get(service);
    }

    private static void setRate(PlaybackService service, long revision, double speed) {
        JSObject rate = new JSObject();
        rate.put("action", "rate"); rate.put("revision", revision); rate.put("rate", speed);
        service.command(rate);
    }

    @Test public void onlyTheLatestSeekCanStartPlaybackAtTheRequestedRate() throws Exception {
        try (var activity = ActivityScenario.launch(MainActivity.class)) {
            PlaybackService service = prepare(activity, 20000);
            MediaPlayer player = decoder(service);
            activity.onActivity(a -> {
                service.seek(3);
                service.play();
                service.seek(6);
                service.seek(9);
                setRate(service, 1, 1.5);
                assertFalse(player.isPlaying());
                assertEquals(9, service.position(), .01);
            });
            expect("seeking"); expect("seeking"); expect("seeking");
            assertTrue(expect("ratechange").optBoolean("seeking"));
            assertEquals(9, expect("seeked").optDouble("position"), .1);
            assertFalse(expect("play").optBoolean("seeking"));
            activity.onActivity(a -> {
                assertTrue(player.isPlaying());
                assertEquals(1.5, player.getPlaybackParams().getSpeed(), .001);
                service.seek(12);
                setRate(service, 2, 2);
                assertFalse(player.isPlaying());
                service.pause();
            });
            expect("seeking"); expect("ratechange"); expect("pause");
            assertTrue(expect("seeked").optBoolean("paused"));
            activity.onActivity(a -> assertFalse(player.isPlaying()));
        }
    }

    @Test public void focusGainDuringSeekWaitsAndPermanentLossCancelsPlay() throws Exception {
        try (var activity = ActivityScenario.launch(MainActivity.class)) {
            PlaybackService service = prepare(activity, 20000);
            MediaPlayer player = decoder(service);
            activity.onActivity(a -> service.play());
            expect("play");
            // Deliver focus changes on the seek's own looper turn to force the race.
            var field = PlaybackService.class.getDeclaredField("focusListener");
            field.setAccessible(true);
            var focus = (AudioManager.OnAudioFocusChangeListener) field.get(service);
            activity.onActivity(a -> {
                service.seek(3);
                focus.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT);
                focus.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN);
                assertFalse(player.isPlaying());
            });
            expect("seeking"); expect("pause"); expect("seeked"); expect("play");
            activity.onActivity(a -> {
                service.seek(6);
                focus.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT);
                focus.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN);
                focus.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT);
                focus.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS);
                focus.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN);
            });
            expect("seeking"); expect("pause"); expect("pause"); expect("pause");
            assertTrue(expect("seeked").optBoolean("paused"));
            activity.onActivity(a -> assertFalse(player.isPlaying()));
        }
    }

    @Test public void pauseAndReplacementCancelDeferredPlay() throws Exception {
        try (var activity = ActivityScenario.launch(MainActivity.class)) {
            PlaybackService service = prepare(activity, 20000);
            activity.onActivity(a -> { service.seek(4); service.play(); service.pause(); });
            expect("seeking"); expect("pause");
            assertTrue(expect("seeked").optBoolean("paused"));
            File replacement = mediaFile(InstrumentationRegistry.getInstrumentation().getTargetContext());
            activity.onActivity(a -> {
                service.seek(7); service.play(); service.seek(9);
                service.prepare("replacement", "Replacement", replacement, error -> assertNull(error));
            });
            expect("seeking"); expect("seeking"); expect("pause"); expect("loadedmetadata");
            activity.onActivity(a -> service.seek(5));
            expect("seeking");
            JSObject state = expect("seeked");
            assertEquals("replacement", state.getString("session"));
            assertEquals(5, state.optDouble("position"), .1);
            assertTrue(state.optBoolean("paused"));
            activity.onActivity(a -> assertFalse(service.isPlaying()));
        }
    }

    @Test public void replayWaitsForSeekCompletion() throws Exception {
        try (var activity = ActivityScenario.launch(MainActivity.class)) {
            PlaybackService service = prepare(activity, 900);
            MediaPlayer player = decoder(service);
            activity.onActivity(a -> service.play());
            expect("play"); expect("ended");
            activity.onActivity(a -> {
                service.play();
                assertFalse(player.isPlaying());
            });
            expect("seeking");
            assertEquals(0, expect("seeked").optDouble("position"), .05);
            assertFalse(expect("play").optBoolean("seeking"));

            activity.onActivity(a -> service.pause());
        }
    }

    @Test public void eofAndMidSentenceLoopsHoldPlaybackDuringSeek() throws Exception {
        try (var activity = ActivityScenario.launch(MainActivity.class)) {
            PlaybackService service = prepare(activity, 1200);
            MediaPlayer player = decoder(service);
            activity.onActivity(a -> service.seek(.35));
            expect("seeking"); expect("seeked");
            var beforeCallback = new LinkedBlockingQueue<Boolean>();
            activity.onActivity(a -> {
                service.setSink(state -> {
                    if ("seeking".equals(state.getString("event"))) {
                        // Sample after the completion handler returns, before onSeekComplete runs.
                        service.handler.postAtFrontOfQueue(() -> beforeCallback.add(player.isPlaying()));
                    }
                    record(state);
                });
                JSObject loop = new JSObject();
                loop.put("action", "loop"); loop.put("revision", 1);
                loop.put("start", .35); loop.put("end", service.duration());
                service.command(loop);
                service.play();
            });
            expect("play");
            for (int i = 0; i < 3; i++) {
                expect("seeking");
                assertEquals(Boolean.FALSE, beforeCallback.poll(5, TimeUnit.SECONDS));
                assertEquals(.35, expect("seeked").optDouble("position"), .05);
                activity.onActivity(a -> assertTrue(player.isPlaying()));
                if (i == 0) {
                    activity.onActivity(a -> {
                        JSObject loop = new JSObject();
                        loop.put("action", "loop"); loop.put("revision", 2);
                        loop.put("start", .35); loop.put("end", .68);
                        service.command(loop);
                    });
                } else if (i == 1) activity.onActivity(a -> service.setAppActive(false));
            }
            activity.onActivity(a -> { service.pause(); service.setAppActive(true); });
        }
    }

    private static class Call extends PluginCall {
        final CountDownLatch done = new CountDownLatch(1);
        String code;
        JSObject state;
        Call(String method, String session) {
            super(null, "AudioPlayer", "test", method, new JSObject());
            getData().put("session", session);
        }
        @Override public void resolve(JSObject value) { state = value; done.countDown(); }
        @Override public void reject(String message, String code, Exception error, JSObject data) {
            this.code = code; state = data == null ? null : data.getJSObject("state"); done.countDown();
        }
        void await() throws InterruptedException { assertTrue(done.await(5, TimeUnit.SECONDS)); }
    }

    @Test public void stopRejectsStateAndSeekWithTheLastConfirmedClock() throws Exception {
        var instrumentation = InstrumentationRegistry.getInstrumentation();
        try (var activity = ActivityScenario.launch(MainActivity.class)) {
            AudioPlayerPlugin[] plugin = new AudioPlayerPlugin[1];
            activity.onActivity(a -> plugin[0] = (AudioPlayerPlugin) a.getBridge().getPlugin("AudioPlayer").getInstance());
            File file = mediaFile(instrumentation.getTargetContext());
            CountDownLatch prepared = new CountDownLatch(1), sought = new CountDownLatch(1);
            String session = "stop-test";
            activity.onActivity(a -> {
                PlaybackService service = PlaybackService.instance;
                service.setSink(value -> { if ("seeked".equals(value.getString("event"))) sought.countDown(); });
                service.prepare(session, "Stop test", file, error -> {
                    assertNull(error); prepared.countDown();
                });
            });
            assertTrue(prepared.await(10, TimeUnit.SECONDS));
            activity.onActivity(a -> PlaybackService.instance.seek(10));
            assertTrue(sought.await(5, TimeUnit.SECONDS));
            Call other = new Call("state", "different-session");
            plugin[0].state(other); other.await();
            assertEquals("AUDIO_STALE", other.code); assertNull(other.state);
            activity.onActivity(a -> {
                // Stop on the same looper turn, before onSeekComplete can confirm the target.
                PlaybackService.instance.seek(16);
                PlaybackService.instance.control("stop");
            });
            Call state = new Call("state", session), seek = new Call("command", session);
            seek.getData().put("action", "seek"); seek.getData().put("revision", 1); seek.getData().put("position", 18);
            plugin[0].state(state); plugin[0].command(seek);
            for (Call call : new Call[] { state, seek }) {
                call.await();
                assertEquals("AUDIO_STALE", call.code);
                assertEquals(session, call.state.getString("session"));
                assertEquals(10, call.state.getDouble("position"), .1);
                assertFalse(call.state.getBoolean("ready"));
                assertFalse(call.state.getBoolean("seeking"));
            }
            assertFalse(file.exists());
        }
    }

    @Test public void transientFocusLossResumesUnlessPausedOrPermanentlyInterrupted() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        AudioManager audio = context.getSystemService(AudioManager.class);
        AudioManager.OnAudioFocusChangeListener other = change -> {};
        try (var activity = ActivityScenario.launch(MainActivity.class)) {
            File file = mediaFile(context);
            var events = new LinkedBlockingQueue<String>();
            activity.onActivity(a -> {
                PlaybackService service = PlaybackService.instance;
                service.setSink(state -> {
                    String event = state.getString("event");
                    if ("play".equals(event) || "pause".equals(event)) events.add(event);
                });
                service.prepare("focus-test", "Focus test", file, error -> events.add(error == null ? "ready" : error));
            });
            try {
                assertEquals("ready", events.poll(10, TimeUnit.SECONDS));
                activity.onActivity(a -> PlaybackService.instance.play());
                assertEquals("play", events.poll(5, TimeUnit.SECONDS));
                assertEquals(AudioManager.AUDIOFOCUS_REQUEST_GRANTED, audio.requestAudioFocus(other,
                    AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT));
                assertEquals("pause", events.poll(5, TimeUnit.SECONDS));
                audio.abandonAudioFocus(other);
                assertEquals("play", events.poll(5, TimeUnit.SECONDS));

                assertEquals(AudioManager.AUDIOFOCUS_REQUEST_GRANTED, audio.requestAudioFocus(other,
                    AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT));
                assertEquals("pause", events.poll(5, TimeUnit.SECONDS));
                activity.onActivity(a -> PlaybackService.instance.control("pause"));
                events.clear();
                audio.abandonAudioFocus(other);
                assertNull(events.poll(500, TimeUnit.MILLISECONDS));
                activity.onActivity(a -> {
                    assertFalse(PlaybackService.instance.isPlaying());
                    PlaybackService.instance.play();
                });
                assertEquals("play", events.poll(5, TimeUnit.SECONDS));
                assertEquals(AudioManager.AUDIOFOCUS_REQUEST_GRANTED, audio.requestAudioFocus(other,
                    AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN));
                assertEquals("pause", events.poll(5, TimeUnit.SECONDS));
                audio.abandonAudioFocus(other);
                assertNull(events.poll(500, TimeUnit.MILLISECONDS));
                activity.onActivity(a -> assertFalse(PlaybackService.instance.isPlaying()));
            } finally {
                activity.onActivity(a -> PlaybackService.instance.release());
                audio.abandonAudioFocus(other);
            }
        }
    }

    @Test public void nativeClockAndControlsContinueWithoutWebView() throws Exception {
        var instrumentation = InstrumentationRegistry.getInstrumentation();
        Context context = instrumentation.getTargetContext();
        CountDownLatch connected = new CountDownLatch(1), prepared = new CountDownLatch(1);
        PlaybackService[] service = new PlaybackService[1];
        String[] error = new String[1];
        ServiceConnection connection = new ServiceConnection() {
            @Override public void onServiceConnected(ComponentName name, IBinder binder) {
                service[0] = ((PlaybackService.LocalBinder) binder).service(); connected.countDown();
            }
            @Override public void onServiceDisconnected(ComponentName name) { }
        };
        context.startActivity(new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        assertTrue(context.bindService(new Intent(context, PlaybackService.class), connection, Context.BIND_AUTO_CREATE));
        assertTrue(connected.await(5, TimeUnit.SECONDS));
        File file = mediaFile(context);
        try {
            instrumentation.runOnMainSync(() -> service[0].prepare("test-session", "Playback test", file, message -> {
                error[0] = message; prepared.countDown();
            }));
            assertTrue(prepared.await(10, TimeUnit.SECONDS)); assertNull(error[0]);
            double[] positions = new double[3];
            instrumentation.runOnMainSync(() -> {
                service[0].play(); service[0].setAppActive(false); positions[0] = service[0].position();
            });
            Thread.sleep(700);
            instrumentation.runOnMainSync(() -> { service[0].pause(); positions[1] = service[0].position(); });
            assertTrue(positions[1] > positions[0] + .3);
            Thread.sleep(200);
            instrumentation.runOnMainSync(() -> positions[2] = service[0].position());
            assertEquals(positions[1], positions[2], .05);
            instrumentation.runOnMainSync(() -> service[0].control("play"));
            Thread.sleep(500);
            instrumentation.runOnMainSync(() -> {
                positions[2] = service[0].position(); service[0].pause(); service[0].seek(10);
            });
            assertTrue(positions[2] > positions[1] + .2);
            Thread.sleep(250);
            instrumentation.runOnMainSync(() -> { assertEquals(10, service[0].position(), .1); service[0].control("seekbackward"); });
            Thread.sleep(250);
            instrumentation.runOnMainSync(() -> { assertEquals(5, service[0].position(), .1); service[0].control("seekforward"); });
            Thread.sleep(250);
            instrumentation.runOnMainSync(() -> {
                assertEquals(10, service[0].position(), .1);
                JSObject command = new JSObject(); command.put("revision", 2); command.put("action", "rate"); command.put("rate", 1.5);
                service[0].command(command); assertEquals(1.5, service[0].rate(), .001);
                command.put("revision", 1); command.put("rate", 2); service[0].command(command);
                assertEquals(1.5, service[0].rate(), .001);
            });
        } finally {
            instrumentation.runOnMainSync(() -> service[0].release()); context.unbindService(connection);
        }
        assertFalse(file.exists());
    }
}
