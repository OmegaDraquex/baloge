package com.chessapp.fsrs;

import android.app.Activity;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

@CapacitorPlugin(name = "AllieNative")
public class AlliePlugin extends Plugin {

    private static final long MAX_HEADER_BYTES = 2L * 1024L * 1024L;
    private static final int COPY_BUFFER_BYTES = 1024 * 1024;
    private static final long PROGRESS_STEP_BYTES = 8L * 1024L * 1024L;

    private final Object procLock = new Object();
    private Process process;
    private BufferedWriter stdinWriter;
    private BufferedReader stdoutReader;
    private Thread stderrThread;
    private final ExecutorService inferExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "allie-infer");
        t.setDaemon(true);
        return t;
    });

    private File resolveBinary() {
        String nativeDir = getContext().getApplicationInfo().nativeLibraryDir;
        return new File(nativeDir, "liballie.so");
    }

    private File resolveModelDir() {
        return new File(getContext().getFilesDir(), "allie");
    }

    private File resolveModelFile() {
        return new File(resolveModelDir(), "model.safetensors");
    }

    private File resolveMetaFile() {
        return new File(resolveModelDir(), "model.meta.json");
    }

    private int computeThreads() {
        int cores = Runtime.getRuntime().availableProcessors();
        return Math.max(1, Math.min(4, cores));
    }

    @PluginMethod
    public void getModelStatus(PluginCall call) {
        File bin = resolveBinary();
        File model = resolveModelFile();
        boolean available = bin.exists() && bin.canExecute();
        boolean hasModel = model.exists() && model.length() > 1024;

        JSObject ret = new JSObject();
        ret.put("available", available);
        ret.put("hasModel", hasModel);
        if (hasModel) {
            ret.put("sizeBytes", model.length());
            JSONObject meta = readMetaJson();
            if (meta != null) {
                ret.put("fileName", meta.optString("fileName", "model.safetensors"));
                ret.put("modelSha256", meta.optString("modelSha256", ""));
                ret.put("layers", meta.optInt("layers", 0));
                ret.put("width", meta.optInt("width", 0));
            } else {
                ret.put("fileName", "model.safetensors");
            }
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void pickAndInstallModel(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        startActivityForResult(call, intent, "handleModelFilePicked");
    }

    @ActivityCallback
    private void handleModelFilePicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            JSObject ret = new JSObject();
            ret.put("cancelled", true);
            call.resolve(ret);
            return;
        }
        final Uri uri = result.getData().getData();
        Thread worker = new Thread(() -> installFromUri(call, uri), "allie-upload");
        worker.setDaemon(true);
        worker.start();
    }

    private void installFromUri(PluginCall call, Uri uri) {
        String displayName = "model.safetensors";
        long totalBytes = -1L;
        try (Cursor cursor = getContext().getContentResolver().query(uri, null, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (nameIdx >= 0) {
                    String n = cursor.getString(nameIdx);
                    if (n != null && !n.trim().isEmpty()) displayName = n;
                }
                int sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                    totalBytes = cursor.getLong(sizeIdx);
                }
            }
        } catch (Exception ignored) {
        }

        File dir = resolveModelDir();
        if (!dir.exists() && !dir.mkdirs()) {
            call.reject("Could not create app storage folder for Allie model.");
            return;
        }
        File tmpFile = new File(dir, "model.safetensors.tmp");
        if (tmpFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            tmpFile.delete();
        }

        try (InputStream rawIn = getContext().getContentResolver().openInputStream(uri)) {
            if (rawIn == null) {
                call.reject("Unable to open selected file.");
                return;
            }
            BufferedInputStream in = new BufferedInputStream(rawIn, COPY_BUFFER_BYTES);

            // 1. Validate safetensors header BEFORE copying hundreds of megabytes
            byte[] lenBytes = readExact(in, 8);
            if (lenBytes == null) {
                call.reject("File is too small to be a valid Allie model.safetensors.");
                return;
            }
            long headerLen = ByteBuffer.wrap(lenBytes).order(ByteOrder.LITTLE_ENDIAN).getLong();
            if (headerLen <= 0 || headerLen > MAX_HEADER_BYTES) {
                call.reject("Not a valid safetensors file (unexpected header size).");
                return;
            }
            byte[] headerBytes = readExact(in, (int) headerLen);
            if (headerBytes == null) {
                call.reject("Truncated safetensors header.");
                return;
            }

            JSONObject headerJson = new JSONObject(new String(headerBytes, StandardCharsets.UTF_8));
            JSONObject metadata = headerJson.optJSONObject("__metadata__");
            if (metadata == null || !metadata.has("config")) {
                call.reject("Missing Allie __metadata__.config in safetensors header.");
                return;
            }
            if (!headerJson.has("lm_head") || !headerJson.has("moves.ask")) {
                call.reject("Wrong file: select Allie model.safetensors (not look.safetensors).");
                return;
            }
            JSONObject cfg = new JSONObject(metadata.getString("config"));
            int layers = cfg.optInt("layers", 0);
            int width = cfg.optInt("width", 0);
            int experts = cfg.optInt("experts", 0);
            String modelSha256 = cfg.optString("model_sha256", "");
            if (layers <= 0 || width <= 0 || experts <= 0) {
                call.reject("Unrecognized Allie model configuration.");
                return;
            }

            // 2. Stream header + payload to app-private temp file with progress events
            long copied = 0L;
            long lastEmit = 0L;
            emitProgress(0L, totalBytes);

            try (BufferedOutputStream out = new BufferedOutputStream(new FileOutputStream(tmpFile), COPY_BUFFER_BYTES)) {
                out.write(lenBytes);
                out.write(headerBytes);
                copied += 8L + headerLen;

                byte[] buf = new byte[COPY_BUFFER_BYTES];
                int n;
                while ((n = in.read(buf)) != -1) {
                    out.write(buf, 0, n);
                    copied += n;
                    if (copied - lastEmit >= PROGRESS_STEP_BYTES) {
                        lastEmit = copied;
                        emitProgress(copied, totalBytes);
                    }
                }
                out.flush();
            }

            emitProgress(copied, totalBytes > 0 ? totalBytes : copied);

            // 3. Stop running subprocess before atomically swapping model file
            synchronized (procLock) {
                killProcessLocked();
            }
            File finalFile = resolveModelFile();
            if (finalFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                finalFile.delete();
            }
            if (!tmpFile.renameTo(finalFile)) {
                call.reject("Failed to finalize installed model file.");
                return;
            }

            JSONObject metaOut = new JSONObject();
            metaOut.put("fileName", displayName);
            metaOut.put("sizeBytes", copied);
            metaOut.put("modelSha256", modelSha256);
            metaOut.put("layers", layers);
            metaOut.put("width", width);
            writeMetaJson(metaOut);

            JSObject ret = new JSObject();
            ret.put("cancelled", false);
            ret.put("installed", true);
            ret.put("fileName", displayName);
            ret.put("sizeBytes", copied);
            ret.put("modelSha256", modelSha256);
            ret.put("layers", layers);
            ret.put("width", width);
            call.resolve(ret);
        } catch (Exception e) {
            if (tmpFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                tmpFile.delete();
            }
            call.reject("Failed to install Allie model: " + e.getMessage(), e);
        }
    }

    private void emitProgress(long bytesCopied, long totalBytes) {
        JSObject payload = new JSObject();
        payload.put("bytesCopied", bytesCopied);
        payload.put("totalBytes", totalBytes);
        int pct = totalBytes > 0 ? (int) Math.min(100L, (bytesCopied * 100L) / totalBytes) : -1;
        payload.put("percent", pct);
        notifyListeners("allieUploadProgress", payload);
    }

    private byte[] readExact(InputStream in, int len) throws IOException {
        byte[] buf = new byte[len];
        int off = 0;
        while (off < len) {
            int r = in.read(buf, off, len - off);
            if (r < 0) return null;
            off += r;
        }
        return buf;
    }

    private JSONObject readMetaJson() {
        File meta = resolveMetaFile();
        if (!meta.exists()) return null;
        try (FileInputStream fis = new FileInputStream(meta)) {
            byte[] data = new byte[(int) Math.min(meta.length(), 65536)];
            int read = fis.read(data);
            if (read <= 0) return null;
            return new JSONObject(new String(data, 0, read, StandardCharsets.UTF_8));
        } catch (Exception e) {
            return null;
        }
    }

    private void writeMetaJson(JSONObject obj) {
        try (FileOutputStream fos = new FileOutputStream(resolveMetaFile())) {
            fos.write(obj.toString().getBytes(StandardCharsets.UTF_8));
        } catch (IOException ignored) {
        }
    }

    @PluginMethod
    public void removeModel(PluginCall call) {
        synchronized (procLock) {
            killProcessLocked();
        }
        File model = resolveModelFile();
        File meta = resolveMetaFile();
        if (model.exists()) {
            //noinspection ResultOfMethodCallIgnored
            model.delete();
        }
        if (meta.exists()) {
            //noinspection ResultOfMethodCallIgnored
            meta.delete();
        }
        JSObject ret = new JSObject();
        ret.put("removed", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void playMove(PluginCall call) {
        inferExecutor.execute(() -> {
            try {
                JSArray movesArr = call.getArray("moves", new JSArray());
                int whiteElo = call.getInt("whiteElo", 600);
                int blackElo = call.getInt("blackElo", 600);
                Integer baseSec = call.getInt("baseSec");
                Integer incSec = call.getInt("incSec");
                JSArray clocksArr = call.getArray("clocksSec", new JSArray());
                double temperature = call.getDouble("temperature", 1.0);
                String botSide = call.getString("botSide", "");

                JSONObject cmd = new JSONObject();
                cmd.put("cmd", "play");
                cmd.put("moves", movesArr);
                cmd.put("whiteElo", whiteElo);
                cmd.put("blackElo", blackElo);
                cmd.put("baseSec", baseSec != null ? baseSec : JSONObject.NULL);
                cmd.put("incSec", incSec != null ? incSec : JSONObject.NULL);
                cmd.put("clocksSec", clocksArr);
                cmd.put("temperature", temperature);
                if (botSide != null && !botSide.isEmpty()) {
                    cmd.put("botSide", botSide);
                }

                String responseLine;
                synchronized (procLock) {
                    ensureProcessStartedLocked();
                    stdinWriter.write(cmd.toString());
                    stdinWriter.write('\n');
                    stdinWriter.flush();
                    responseLine = stdoutReader.readLine();
                    if (responseLine == null) {
                        killProcessLocked();
                        throw new IOException("Allie process closed unexpectedly.");
                    }
                }

                JSONObject resp = new JSONObject(responseLine);
                if (!resp.optBoolean("ok", false)) {
                    call.reject(resp.optString("error", "Allie inference failed"));
                    return;
                }
                JSObject out = new JSObject();
                out.put("move", resp.getString("move"));
                out.put("thinkTimeSec", resp.optDouble("thinkTimeSec", 0.6));
                out.put("elapsedMs", resp.optLong("elapsedMs", 0));
                JSONArray wdl = resp.optJSONArray("wdl");
                if (wdl != null) {
                    out.put("wdl", wdl);
                }
                call.resolve(out);
            } catch (Exception e) {
                synchronized (procLock) {
                    killProcessLocked();
                }
                call.reject("Allie move failed: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void scoreCandidates(PluginCall call) {
        inferExecutor.execute(() -> {
            try {
                JSArray movesArr = call.getArray("moves", new JSArray());
                int whiteElo = call.getInt("whiteElo", 1400);
                int blackElo = call.getInt("blackElo", 1400);
                JSArray candidatesArr = call.getArray("candidates", new JSArray());
                String botSide = call.getString("botSide", "");

                JSONObject cmd = new JSONObject();
                cmd.put("cmd", "score");
                cmd.put("moves", movesArr);
                cmd.put("whiteElo", whiteElo);
                cmd.put("blackElo", blackElo);
                cmd.put("candidates", candidatesArr);
                if (botSide != null && !botSide.isEmpty()) {
                    cmd.put("botSide", botSide);
                }

                String responseLine;
                synchronized (procLock) {
                    ensureProcessStartedLocked();
                    stdinWriter.write(cmd.toString());
                    stdinWriter.write('\n');
                    stdinWriter.flush();
                    responseLine = stdoutReader.readLine();
                    if (responseLine == null) {
                        killProcessLocked();
                        throw new IOException("Allie process closed unexpectedly.");
                    }
                }

                JSONObject resp = new JSONObject(responseLine);
                if (!resp.optBoolean("ok", false)) {
                    call.reject(resp.optString("error", "Allie scoring failed"));
                    return;
                }
                JSObject out = new JSObject();
                JSONObject scores = resp.optJSONObject("scores");
                out.put("scores", scores != null ? scores : new JSONObject());
                call.resolve(out);
            } catch (Exception e) {
                synchronized (procLock) {
                    killProcessLocked();
                }
                call.reject("Allie scoring failed: " + e.getMessage(), e);
            }
        });
    }

    private void ensureProcessStartedLocked() throws Exception {
        if (process != null && isProcessAlive(process) && stdinWriter != null && stdoutReader != null) {
            return;
        }
        killProcessLocked();

        File bin = resolveBinary();
        if (!bin.exists() || !bin.canExecute()) {
            throw new IOException("liballie.so not found at " + bin.getAbsolutePath());
        }
        File model = resolveModelFile();
        if (!model.exists()) {
            throw new IOException("Allie model.safetensors not installed.");
        }

        ProcessBuilder pb = new ProcessBuilder(
            bin.getAbsolutePath(),
            "--model",
            model.getAbsolutePath(),
            "--threads",
            String.valueOf(computeThreads())
        );
        pb.redirectErrorStream(false);
        Process p = pb.start();
        process = p;
        stdinWriter = new BufferedWriter(new OutputStreamWriter(p.getOutputStream(), StandardCharsets.UTF_8));
        stdoutReader = new BufferedReader(new InputStreamReader(p.getInputStream(), StandardCharsets.UTF_8));

        stderrThread = new Thread(() -> {
            try (BufferedReader err = new BufferedReader(new InputStreamReader(p.getErrorStream(), StandardCharsets.UTF_8))) {
                while (err.readLine() != null) {
                    // Drain stderr continuously
                }
            } catch (IOException ignored) {
            }
        }, "allie-stderr");
        stderrThread.setDaemon(true);
        stderrThread.start();

        String readyLine = stdoutReader.readLine();
        if (readyLine == null) {
            killProcessLocked();
            throw new IOException("Allie exited before ready handshake.");
        }
        JSONObject ready = new JSONObject(readyLine);
        if (!ready.optBoolean("ready", false)) {
            killProcessLocked();
            throw new IOException(ready.optString("error", "Allie failed to load model."));
        }
    }

    private boolean isProcessAlive(Process p) {
        try {
            p.exitValue();
            return false;
        } catch (IllegalThreadStateException running) {
            return true;
        }
    }

    private void killProcessLocked() {
        Process p = process;
        BufferedWriter w = stdinWriter;
        BufferedReader r = stdoutReader;
        process = null;
        stdinWriter = null;
        stdoutReader = null;
        if (w != null) {
            try {
                w.write("{\"cmd\":\"quit\"}\n");
                w.flush();
            } catch (IOException ignored) {
            }
            try {
                w.close();
            } catch (IOException ignored) {
            }
        }
        if (r != null) {
            try {
                r.close();
            } catch (IOException ignored) {
            }
        }
        if (p != null) {
            try {
                p.destroyForcibly();
            } catch (Exception ignored) {
            }
        }
        if (stderrThread != null) {
            stderrThread.interrupt();
            stderrThread = null;
        }
    }

    @Override
    protected void handleOnPause() {
        // Release 735 MB file mapping & KV cache when backgrounded
        synchronized (procLock) {
            killProcessLocked();
        }
        super.handleOnPause();
    }

    @Override
    protected void handleOnDestroy() {
        synchronized (procLock) {
            killProcessLocked();
        }
        inferExecutor.shutdownNow();
        super.handleOnDestroy();
    }
}
