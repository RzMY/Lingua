package app.linguatrack.mobile;

import java.io.File;
import java.io.IOException;
import java.util.regex.Pattern;

/** The bridge and playback service share a process. Sweep before its first transfer only. */
final class PlaybackCache {
    private static final String DIRECTORY = "lingua-playback";
    private static final String PREFIX = DIRECTORY + "-";
    private static final Pattern COPY = Pattern.compile(PREFIX + "[0-9]+\\.[a-zA-Z0-9]{0,12}");
    private boolean initialized;

    synchronized void initialize(File cacheDir) {
        if (initialized) return;
        removeCopies(cacheDir); // Older builds wrote directly into cache/.
        removeCopies(new File(cacheDir, DIRECTORY));
        initialized = true;
    }

    private void removeCopies(File directory) {
        File[] copies = directory.listFiles((dir, name) -> COPY.matcher(name).matches());
        if (copies == null) return;
        for (File copy : copies) {
            if (copy.isFile()) copy.delete(); // Best effort, never recurse into other caches.
        }
    }

    synchronized File create(File cacheDir, String extension) throws IOException {
        initialize(cacheDir);
        File directory = new File(cacheDir, DIRECTORY);
        if (!directory.mkdir() && !directory.isDirectory()) {
            throw new IOException("无法创建播放缓存目录");
        }
        String ext = extension.replaceAll("[^a-zA-Z0-9]", "");
        if (ext.isEmpty() || ext.length() > 12) ext = "bin";
        return File.createTempFile(PREFIX, "." + ext, directory);
    }
}
