package com.canopy.nav;

import android.os.Build;
import android.os.StatFs;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Collections;
import java.util.Iterator;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;

/** App-private, bounded random reads for PMTiles. Filesystem's readFile would
 * transfer the entire archive through the JS bridge for every viewport. */
@CapacitorPlugin(name = "PackFiles")
public class PackFilesPlugin extends Plugin {
    private static final int BUFFER_BYTES = 64 * 1024;
    private static final long PROGRESS_INTERVAL_MS = 100L;
    private static final String DOWNLOAD_PATH_RE =
            "(canopy-bundles|canopy-downloads)/([a-zA-Z0-9_-]+/)*[a-zA-Z0-9][a-zA-Z0-9_.-]*";

    private final ExecutorService downloadExecutor = Executors.newFixedThreadPool(2);
    private final Set<HttpURLConnection> activeConnections =
            Collections.newSetFromMap(new ConcurrentHashMap<>());
    private volatile boolean destroyed = false;

    @Override
    protected void handleOnDestroy() {
        destroyed = true;
        for (HttpURLConnection conn : activeConnections) {
            try {
                conn.disconnect();
            } catch (Exception ignored) {
                // Best-effort disconnect on teardown.
            }
        }
        activeConnections.clear();
        downloadExecutor.shutdownNow();
        super.handleOnDestroy();
    }
    @PluginMethod
    public void readRange(PluginCall call) {
        String path = call.getString("path", "");
        Double offset = call.getDouble("offset", -1.0);
        Integer length = call.getInt("length", -1);
        if (!path.matches("canopy-bundles/[a-zA-Z0-9_-]+/[a-zA-Z0-9][a-zA-Z0-9_.-]*")
                || offset < 0 || offset != Math.floor(offset) || length < 0 || length > 4 * 1024 * 1024) {
            call.reject("Invalid artifact range"); return;
        }
        try {
            File file = new File(getContext().getFilesDir(), path);
            try (RandomAccessFile reader = new RandomAccessFile(file, "r")) {
                reader.seek(offset.longValue());
                int size = (int) Math.max(0, Math.min(length, reader.length() - offset.longValue()));
                byte[] bytes = new byte[size]; reader.readFully(bytes);
                JSObject result = new JSObject(); result.put("data", Base64.encodeToString(bytes, Base64.NO_WRAP)); call.resolve(result);
            }
        } catch (Exception error) { call.reject("Could not read map artifact", error); }
    }

    @PluginMethod
    public void getFreeSpace(PluginCall call) {
        try {
            File filesDir = getContext().getFilesDir();
            StatFs statFs = new StatFs(filesDir.getAbsolutePath());
            JSObject result = new JSObject();
            result.put("bytes", statFs.getAvailableBytes());
            call.resolve(result);
        } catch (Exception error) {
            call.reject("Could not read free space", error);
        }
    }

    @PluginMethod
    public void downloadToFile(PluginCall call) {
        final String urlString = call.getString("url", "");
        final String path = call.getString("path", "");
        final JSObject headers = call.getObject("headers");
        final Double maxBytesObj = call.getDouble("maxBytes");
        final long maxBytes = (maxBytesObj != null && maxBytesObj > 0)
                ? maxBytesObj.longValue()
                : 2L * 1024 * 1024 * 1024;

        if (urlString == null || (!urlString.startsWith("https://") && !urlString.startsWith("http://"))) {
            call.reject("Invalid download URL");
            return;
        }
        if (path == null || path.contains("..") || !path.matches(DOWNLOAD_PATH_RE)) {
            call.reject("Invalid download path");
            return;
        }

        final File filesDir = getContext().getFilesDir();
        final File targetFile = new File(filesDir, path);
        try {
            String baseCanonical = filesDir.getCanonicalPath() + File.separator;
            String targetCanonical = targetFile.getCanonicalPath();
            if (!targetCanonical.startsWith(baseCanonical)) {
                call.reject("Invalid download path");
                return;
            }
        } catch (Exception error) {
            call.reject("Invalid download path", error);
            return;
        }

        if (destroyed || downloadExecutor.isShutdown()) {
            call.reject("Plugin destroyed");
            return;
        }

        try {
            downloadExecutor.execute(() -> streamDownload(call, urlString, path, headers, targetFile, maxBytes));
        } catch (RejectedExecutionException error) {
            call.reject("Download rejected", error);
        }
    }

    private void streamDownload(
            PluginCall call,
            String urlString,
            String path,
            JSObject headers,
            File targetFile,
            long maxBytes) {
        if (destroyed) {
            call.reject("Download cancelled");
            return;
        }
        HttpURLConnection conn = null;
        File parent = targetFile.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) {
            call.reject("Could not create destination directory");
            return;
        }
        File partFile = new File(parent, targetFile.getName() + "." + UUID.randomUUID() + ".part");
        boolean completed = false;
        try {
            URL url = new URL(urlString);
            String protocol = url.getProtocol();
            if (!"https".equalsIgnoreCase(protocol) && !"http".equalsIgnoreCase(protocol)) {
                call.reject("Unsupported URL protocol");
                return;
            }
            conn = (HttpURLConnection) url.openConnection();
            activeConnections.add(conn);
            if (destroyed) {
                call.reject("Download cancelled");
                return;
            }
            conn.setConnectTimeout(15_000);
            conn.setReadTimeout(30_000);
            conn.setInstanceFollowRedirects(false);
            if (headers != null) {
                Iterator<String> keys = headers.keys();
                while (keys.hasNext()) {
                    String key = keys.next();
                    String val = headers.getString(key);
                    if (val != null) {
                        conn.setRequestProperty(key, val);
                    }
                }
            }

            int status = conn.getResponseCode();
            if (status >= 300 && status < 400) {
                call.reject("Redirects are not allowed (HTTP " + status + ")");
                return;
            }
            if (status < 200 || status >= 300) {
                call.reject("HTTP " + status);
                return;
            }

            long total = readContentLength(conn);
            if (total > maxBytes) {
                call.reject("Download exceeds the size limit (" + total + " > " + maxBytes + " bytes)");
                return;
            }
            if (total > 0) {
                // Free-space precheck before streaming gigabytes into a full disk.
                try {
                    StatFs statFs = new StatFs(parent.getAbsolutePath());
                    if (statFs.getAvailableBytes() < total) {
                        call.reject("Not enough free space for this download");
                        return;
                    }
                } catch (Exception ignored) {
                    // Precheck is advisory; the streaming cap below still applies.
                }
            }
            long received = 0L;
            long lastEmitMs = 0L;
            byte[] buffer = new byte[BUFFER_BYTES];

            try (InputStream in = new BufferedInputStream(conn.getInputStream());
                 OutputStream out = new BufferedOutputStream(new FileOutputStream(partFile))) {
                int read;
                while ((read = in.read(buffer)) != -1) {
                    if (destroyed || Thread.currentThread().isInterrupted()) {
                        call.reject("Download cancelled");
                        return;
                    }
                    received += read;
                    if (received > maxBytes) {
                        call.reject("Download exceeds the size limit");
                        return;
                    }
                    out.write(buffer, 0, read);
                    long now = System.currentTimeMillis();
                    if (now - lastEmitMs >= PROGRESS_INTERVAL_MS) {
                        lastEmitMs = now;
                        emitProgress(path, received, total);
                    }
                }
                out.flush();
            }

            if (!partFile.renameTo(targetFile)) {
                call.reject("Could not finalize downloaded file");
                return;
            }
            completed = true;
            emitProgress(path, received, total > 0 ? total : received);

            JSObject result = new JSObject();
            result.put("bytes", received);
            result.put("received", received);
            result.put("total", total > 0 ? total : received);
            result.put("path", path);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("Download failed", error);
        } finally {
            if (!completed && partFile.exists()) {
                // Best-effort cleanup of partial temp file on failure.
                //noinspection ResultOfMethodCallIgnored
                partFile.delete();
            }
            if (conn != null) {
                activeConnections.remove(conn);
                conn.disconnect();
            }
        }
    }

    private void emitProgress(String path, long received, long total) {
        JSObject progress = new JSObject();
        progress.put("path", path);
        progress.put("received", received);
        progress.put("total", total);
        notifyListeners("downloadProgress", progress);
    }

    private static long readContentLength(HttpURLConnection conn) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            return conn.getContentLengthLong();
        }
        String raw = conn.getHeaderField("Content-Length");
        if (raw == null) {
            return -1L;
        }
        try {
            return Long.parseLong(raw.trim());
        } catch (NumberFormatException e) {
            return -1L;
        }
    }
}
