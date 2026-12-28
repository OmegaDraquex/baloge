package com.chessapp.fsrs;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;

@CapacitorPlugin(name = "FsrsOptimizer")
public class FsrsOptimizerPlugin extends Plugin {

    private Process activeProcess;
    private final Object lock = new Object();

    private File resolveBinary() {
        String nativeDir = getContext().getApplicationInfo().nativeLibraryDir;
        return new File(nativeDir, "libfsrs_opt.so");
    }

    @PluginMethod
    public void isAvailable(PluginCall call) {
        File bin = resolveBinary();
        JSObject ret = new JSObject();
        ret.put("available", bin.exists() && bin.canExecute());
        ret.put("path", bin.getAbsolutePath());
        call.resolve(ret);
    }

    @PluginMethod
    public void optimize(PluginCall call) {
        String payloadJson = call.getString("payloadJson");
        if (payloadJson == null || payloadJson.isEmpty()) {
            call.reject("Missing payloadJson");
            return;
        }
        int requestedTimeout = call.getInt("timeoutMs", 60000);
        long timeoutMs = Math.max(5000L, Math.min(120000L, requestedTimeout));

        File bin = resolveBinary();
        if (!bin.exists() || !bin.canExecute()) {
            call.reject("libfsrs_opt.so not found or not executable at " + bin.getAbsolutePath());
            return;
        }

        synchronized (lock) {
            if (activeProcess != null) {
                call.reject("FSRS optimizer is already running");
                return;
            }
        }

        Thread worker = new Thread(() -> {
            Process p = null;
            try {
                ProcessBuilder pb = new ProcessBuilder(bin.getAbsolutePath());
                pb.redirectErrorStream(false);
                p = pb.start();
                synchronized (lock) {
                    activeProcess = p;
                }

                // Drain stderr continuously so pipe buffers never deadlock
                final Process procRef = p;
                Thread stderrThread = new Thread(() -> {
                    try (InputStream err = procRef.getErrorStream()) {
                        byte[] buf = new byte[1024];
                        while (err.read(buf) != -1) {
                            // Discard stderr
                        }
                    } catch (IOException ignored) {
                    }
                }, "fsrs-opt-stderr");
                stderrThread.setDaemon(true);
                stderrThread.start();

                // Capture stdout on dedicated thread
                ByteArrayOutputStream stdoutBuf = new ByteArrayOutputStream();
                Thread stdoutThread = new Thread(() -> {
                    try (InputStream out = procRef.getInputStream()) {
                        byte[] buf = new byte[4096];
                        int n;
                        while ((n = out.read(buf)) != -1) {
                            stdoutBuf.write(buf, 0, n);
                        }
                    } catch (IOException ignored) {
                    }
                }, "fsrs-opt-stdout");
                stdoutThread.setDaemon(true);
                stdoutThread.start();

                // Write input JSON and close stdin
                try (OutputStream stdin = p.getOutputStream()) {
                    stdin.write(payloadJson.getBytes(StandardCharsets.UTF_8));
                    stdin.flush();
                } catch (IOException ignored) {
                }

                boolean finished = p.waitFor(timeoutMs, TimeUnit.MILLISECONDS);
                if (!finished) {
                    p.destroyForcibly();
                    call.reject("FSRS optimizer timed out");
                    return;
                }

                stdoutThread.join(2000L);
                String outputJson = stdoutBuf.toString(StandardCharsets.UTF_8.name()).trim();
                if (outputJson.isEmpty()) {
                    call.reject("FSRS optimizer returned empty output (exit=" + p.exitValue() + ")");
                    return;
                }

                JSObject ret = new JSObject();
                ret.put("outputJson", outputJson);
                call.resolve(ret);
            } catch (Exception e) {
                if (p != null) {
                    try {
                        p.destroyForcibly();
                    } catch (Exception ignored) {
                    }
                }
                call.reject("FSRS optimizer error: " + e.getMessage(), e);
            } finally {
                synchronized (lock) {
                    if (activeProcess == p) {
                        activeProcess = null;
                    }
                }
            }
        }, "fsrs-opt-worker");
        worker.setDaemon(true);
        worker.start();
    }

    private void killActiveProcess() {
        synchronized (lock) {
            if (activeProcess != null) {
                try {
                    activeProcess.destroyForcibly();
                } catch (Exception ignored) {
                }
                activeProcess = null;
            }
        }
    }

    @Override
    protected void handleOnPause() {
        killActiveProcess();
        super.handleOnPause();
    }

    @Override
    protected void handleOnDestroy() {
        killActiveProcess();
        super.handleOnDestroy();
    }
}
