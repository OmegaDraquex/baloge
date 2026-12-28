package com.chessapp.fsrs;

import android.app.ActivityManager;
import android.content.Context;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.nio.charset.StandardCharsets;

@CapacitorPlugin(name = "StockfishNative")
public class StockfishPlugin extends Plugin {

    private Process process;
    private BufferedWriter stdinWriter;
    private Thread stdoutThread;
    private Thread stderrThread;
    private final Object lock = new Object();

    private File resolveBinary() {
        String nativeDir = getContext().getApplicationInfo().nativeLibraryDir;
        return new File(nativeDir, "libstockfish.so");
    }

    private int computeHashMb() {
        try {
            ActivityManager am = (ActivityManager) getContext().getSystemService(Context.ACTIVITY_SERVICE);
            if (am != null) {
                ActivityManager.MemoryInfo info = new ActivityManager.MemoryInfo();
                am.getMemoryInfo(info);
                long totalMb = info.totalMem / (1024L * 1024L);
                if (totalMb >= 6000) return 64;
                if (totalMb >= 3000) return 32;
            }
        } catch (Exception ignored) {
        }
        return 16;
    }

    private int computeThreads() {
        int cores = Runtime.getRuntime().availableProcessors();
        return Math.max(1, Math.min(2, cores - 2));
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
    public void isRunning(PluginCall call) {
        synchronized (lock) {
            JSObject ret = new JSObject();
            ret.put("running", process != null && isProcessAlive(process));
            call.resolve(ret);
        }
    }

    @PluginMethod
    public void start(PluginCall call) {
        synchronized (lock) {
            if (process != null && isProcessAlive(process)) {
                JSObject ret = new JSObject();
                ret.put("started", true);
                ret.put("hashMb", computeHashMb());
                ret.put("threads", computeThreads());
                call.resolve(ret);
                return;
            }

            File bin = resolveBinary();
            if (!bin.exists() || !bin.canExecute()) {
                call.reject("libstockfish.so not found or not executable at " + bin.getAbsolutePath());
                return;
            }

            try {
                ProcessBuilder pb = new ProcessBuilder(bin.getAbsolutePath());
                pb.redirectErrorStream(false);
                Process p = pb.start();
                process = p;
                stdinWriter = new BufferedWriter(
                    new OutputStreamWriter(p.getOutputStream(), StandardCharsets.UTF_8)
                );

                stdoutThread = new Thread(() -> {
                    try (BufferedReader reader = new BufferedReader(
                        new InputStreamReader(p.getInputStream(), StandardCharsets.UTF_8)
                    )) {
                        String line;
                        while ((line = reader.readLine()) != null) {
                            JSObject payload = new JSObject();
                            payload.put("line", line);
                            notifyListeners("uciLine", payload);
                        }
                    } catch (IOException ignored) {
                    } finally {
                        boolean wasCurrent = false;
                        synchronized (lock) {
                            if (process == p) {
                                process = null;
                                stdinWriter = null;
                                wasCurrent = true;
                            }
                        }
                        if (wasCurrent) {
                            notifyListeners("engineStopped", new JSObject());
                        }
                    }
                }, "sf-stdout");
                stdoutThread.setDaemon(true);
                stdoutThread.start();

                // Drain stderr continuously so pipe buffer never deadlocks
                stderrThread = new Thread(() -> {
                    try (BufferedReader reader = new BufferedReader(
                        new InputStreamReader(p.getErrorStream(), StandardCharsets.UTF_8)
                    )) {
                        while (reader.readLine() != null) {
                            // Discard diagnostic stderr
                        }
                    } catch (IOException ignored) {
                    }
                }, "sf-stderr");
                stderrThread.setDaemon(true);
                stderrThread.start();

                int hashMb = computeHashMb();
                int threads = computeThreads();
                writeLineLocked("uci");
                writeLineLocked("setoption name Threads value " + threads);
                writeLineLocked("setoption name Hash value " + hashMb);

                JSObject ret = new JSObject();
                ret.put("started", true);
                ret.put("hashMb", hashMb);
                ret.put("threads", threads);
                call.resolve(ret);
            } catch (Exception e) {
                killProcessLocked();
                call.reject("Failed to launch Stockfish subprocess: " + e.getMessage(), e);
            }
        }
    }

    @PluginMethod
    public void sendCommand(PluginCall call) {
        String cmd = call.getString("command");
        if (cmd == null || cmd.trim().isEmpty()) {
            call.reject("Missing command");
            return;
        }
        synchronized (lock) {
            if (process == null || !isProcessAlive(process) || stdinWriter == null) {
                call.reject("Stockfish process is not running");
                return;
            }
            try {
                writeLineLocked(cmd);
                call.resolve();
            } catch (IOException e) {
                call.reject("Failed to write command: " + e.getMessage(), e);
            }
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        synchronized (lock) {
            if (process != null && isProcessAlive(process) && stdinWriter != null) {
                try {
                    writeLineLocked("stop");
                } catch (IOException ignored) {
                }
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void kill(PluginCall call) {
        synchronized (lock) {
            killProcessLocked();
        }
        call.resolve();
    }

    private void writeLineLocked(String cmd) throws IOException {
        if (stdinWriter == null) return;
        stdinWriter.write(cmd);
        stdinWriter.write('\n');
        stdinWriter.flush();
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
        boolean hadProcess = process != null;
        Process p = process;
        BufferedWriter w = stdinWriter;
        process = null;
        stdinWriter = null;
        if (w != null) {
            try {
                w.write("stop\nquit\n");
                w.flush();
            } catch (IOException ignored) {
            }
            try {
                w.close();
            } catch (IOException ignored) {
            }
        }
        if (p != null) {
            try {
                p.destroyForcibly();
            } catch (Exception ignored) {
            }
        }
        if (stdoutThread != null) {
            stdoutThread.interrupt();
            stdoutThread = null;
        }
        if (stderrThread != null) {
            stderrThread.interrupt();
            stderrThread = null;
        }
        if (hadProcess) {
            notifyListeners("engineStopped", new JSObject());
        }
    }

    @Override
    protected void handleOnPause() {
        // Stop/kill subprocess when backgrounded so ActivityManagerService does not kill app
        synchronized (lock) {
            killProcessLocked();
        }
        super.handleOnPause();
    }

    @Override
    protected void handleOnDestroy() {
        synchronized (lock) {
            killProcessLocked();
        }
        super.handleOnDestroy();
    }
}
