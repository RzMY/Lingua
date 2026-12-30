package app.linguatrack.mobile;

import static org.junit.Assert.*;
import java.io.File;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class PlaybackCacheTest {
    @Rule public TemporaryFolder cache = new TemporaryFolder();

    @Test public void startupRemovesOnlyGeneratedPlaybackFiles() throws Exception {
        File legacy = cache.newFile("lingua-playback-8477784732719338784.mp4");
        File unrelated = cache.newFile("lingua-playback-notes.mp4");
        File directory = cache.newFolder("lingua-playback-123.m4a");
        File nested = new File(directory, legacy.getName());
        assertTrue(nested.createNewFile());
        File partial = new PlaybackCache().create(cache.getRoot(), "m4a");
        assertEquals("lingua-playback", partial.getParentFile().getName());
        assertFalse(legacy.exists());
        File other = new File(partial.getParentFile(), "other.mp4");
        assertTrue(other.createNewFile());

        new PlaybackCache().initialize(cache.getRoot());
        assertFalse(partial.exists());
        assertTrue(unrelated.exists());
        assertTrue(nested.exists());
        assertTrue(other.exists());
    }

    @Test public void pluginRecreationPreservesActiveTransfersUntilProcessRestart() throws Exception {
        PlaybackCache process = new PlaybackCache();
        File active = process.create(cache.getRoot(), "mp4");
        process.initialize(cache.getRoot());
        File uploading = process.create(cache.getRoot(), "m4a");
        assertTrue(active.isFile());
        assertTrue(uploading.isFile());

        new PlaybackCache().initialize(cache.getRoot());
        assertFalse(active.exists());
        assertFalse(uploading.exists());
    }
}
