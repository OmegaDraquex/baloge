import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import {
  type AnalyzeRequest,
  type AnalyzeResult,
  EngineAbortedError,
  type EnginePort,
  type PvLine,
} from './types.ts';
import { parseBestMoveLine, parseUciInfoLine } from './uciParser.ts';

interface NativeStockfishPlugin {
  isAvailable(): Promise<{ available: boolean; path?: string }>;
  isRunning(): Promise<{ running: boolean }>;
  start(): Promise<{ started: boolean; hashMb?: number; threads?: number }>;
  sendCommand(options: { command: string }): Promise<void>;
  stop(): Promise<void>;
  kill(): Promise<void>;
  addListener(
    eventName: 'uciLine',
    listener: (data: { line: string }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'engineStopped',
    listener: () => void,
  ): Promise<PluginListenerHandle>;
}

const StockfishNative = registerPlugin<NativeStockfishPlugin>('StockfishNative');

const HARD_CAP_MS = 15_000;
const SOFT_GRACE_MS = 1_750;
const DRAIN_TIMEOUT_MS = 1_500;

interface ActiveJob {
  jobId: number;
  lines: Map<number, PvLine>;
  multiPv: number;
  resolve: (res: AnalyzeResult) => void;
  reject: (err: Error) => void;
  softTimer: ReturnType<typeof setTimeout> | null;
  hardTimer: ReturnType<typeof setTimeout> | null;
  timedOut: boolean;
  aborted: boolean;
  abortCleanup?: () => void;
}

export class AndroidNativeStockfishEngine implements EnginePort {
  public readonly runtimeName = 'native' as const;
  public engineVersion = 'Stockfish native ARM64/x86_64';

  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private lineListener: PluginListenerHandle | null = null;
  private stoppedListener: PluginListenerHandle | null = null;
  private readyWaiters: Array<() => void> = [];
  private drainWaiters: Array<() => void> = [];
  private activeJob: ActiveJob | null = null;
  private jobCounter = 0;

  private currentMultiPv = 1;
  private currentLimitStrength = false;
  private currentUciElo = 1320;
  private currentSkillLevel = 20;

  public async isAvailable(): Promise<boolean> {
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') {
      return false;
    }
    try {
      const res = await StockfishNative.isAvailable();
      return Boolean(res.available);
    } catch {
      return false;
    }
  }

  private resetCachedOptions(): void {
    this.currentMultiPv = 1;
    this.currentLimitStrength = false;
    this.currentUciElo = 1320;
    this.currentSkillLevel = 20;
  }

  private handleEngineStopped(): void {
    this.initialized = false;
    this.resetCachedOptions();
    const drain = this.drainWaiters.splice(0);
    for (const d of drain) d();

    const job = this.activeJob;
    if (job) {
      this.clearJob(job);
      this.activeJob = null;
      job.reject(new EngineAbortedError('Native Stockfish paused by Android lifecycle'));
    }
  }

  public async init(): Promise<void> {
    if (this.initialized) {
      try {
        const running = await StockfishNative.isRunning();
        if (running.running) return;
      } catch {
        // Fall through to restart
      }
      this.initialized = false;
      this.resetCachedOptions();
    }

    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = (async () => {
      if (!this.lineListener) {
        this.lineListener = await StockfishNative.addListener('uciLine', ({ line }) => {
          this.handleLine(line);
        });
      }
      if (!this.stoppedListener) {
        this.stoppedListener = await StockfishNative.addListener('engineStopped', () => {
          this.handleEngineStopped();
        });
      }
      await StockfishNative.start();
      this.resetCachedOptions();
      await this.sendAndWaitReady(['uci']);
      this.initialized = true;
    })();

    try {
      await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  private async send(command: string): Promise<void> {
    await StockfishNative.sendCommand({ command });
  }

  private sendAndWaitReady(commands: string[], timeoutMs = 10_000): Promise<void> {
    return new Promise((resolve, reject) => {
      const onReady = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const idx = this.readyWaiters.indexOf(onReady);
        if (idx >= 0) this.readyWaiters.splice(idx, 1);
        reject(new Error('Native Stockfish readyok timeout'));
      }, timeoutMs);
      this.readyWaiters.push(onReady);
      void (async () => {
        try {
          for (const c of commands) await this.send(c);
          await this.send('isready');
        } catch (err) {
          clearTimeout(timer);
          const idx = this.readyWaiters.indexOf(onReady);
          if (idx >= 0) this.readyWaiters.splice(idx, 1);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      })();
    });
  }

  private async cancelAndDrain(): Promise<void> {
    const prev = this.activeJob;
    if (!prev) return;
    prev.aborted = true;
    this.clearJob(prev);
    this.activeJob = null;
    prev.reject(new EngineAbortedError());

    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const idx = this.drainWaiters.indexOf(done);
        if (idx >= 0) this.drainWaiters.splice(idx, 1);
        resolve();
      }, DRAIN_TIMEOUT_MS);
      this.drainWaiters.push(done);
      void StockfishNative.stop().catch(() => done());
    });

    if (this.initialized) {
      try {
        await this.sendAndWaitReady([], 3_000);
      } catch {
        this.initialized = false;
      }
    }
  }

  private handleLine(rawLine: string): void {
    const line = rawLine.trim();
    if (!line) return;

    if (line.startsWith('id name ')) {
      this.engineVersion = line.slice('id name '.length).trim() || this.engineVersion;
      return;
    }

    if (line === 'readyok') {
      const waiter = this.readyWaiters.shift();
      if (waiter) waiter();
      return;
    }

    const best = parseBestMoveLine(line);
    if (best !== undefined) {
      if (this.drainWaiters.length > 0 && !this.activeJob) {
        const d = this.drainWaiters.shift();
        if (d) d();
        return;
      }
      const job = this.activeJob;
      if (!job) return;
      this.clearJob(job);
      this.activeJob = null;
      if (job.aborted) {
        job.reject(new EngineAbortedError());
        return;
      }
      const lines = [...job.lines.values()].sort((a, b) => a.multipv - b.multipv);
      job.resolve({
        bestMove: best,
        lines,
        timedOut: job.timedOut,
        engineVersion: this.engineVersion,
      });
      return;
    }

    const job = this.activeJob;
    if (!job || job.aborted) return;

    const info = parseUciInfoLine(line);
    if (info && info.multipv <= job.multiPv) {
      const prev = job.lines.get(info.multipv);
      if (!prev || info.depth >= prev.depth) {
        job.lines.set(info.multipv, info);
      }
    }
  }

  private clearJob(job: ActiveJob): void {
    if (job.softTimer !== null) {
      clearTimeout(job.softTimer);
      job.softTimer = null;
    }
    if (job.hardTimer !== null) {
      clearTimeout(job.hardTimer);
      job.hardTimer = null;
    }
    if (job.abortCleanup) {
      job.abortCleanup();
      job.abortCleanup = undefined;
    }
  }

  private async applyOptions(req: AnalyzeRequest): Promise<void> {
    const multiPv = Math.max(1, req.multiPv ?? 1);
    const limitStrength = req.strength?.limitStrength ?? false;
    const uciElo = Math.max(1320, Math.min(3190, Math.round(req.strength?.uciElo ?? 1320)));
    const skillLevel = Math.max(0, Math.min(20, Math.round(req.strength?.skillLevel ?? 20)));

    const cmds: string[] = [];
    if (multiPv !== this.currentMultiPv) {
      cmds.push(`setoption name MultiPV value ${multiPv}`);
      this.currentMultiPv = multiPv;
    }
    if (limitStrength !== this.currentLimitStrength) {
      cmds.push(`setoption name UCI_LimitStrength value ${limitStrength ? 'true' : 'false'}`);
      this.currentLimitStrength = limitStrength;
    }
    if (limitStrength && uciElo !== this.currentUciElo) {
      cmds.push(`setoption name UCI_Elo value ${uciElo}`);
      this.currentUciElo = uciElo;
    }
    if (!limitStrength && skillLevel !== this.currentSkillLevel) {
      cmds.push(`setoption name Skill Level value ${skillLevel}`);
      this.currentSkillLevel = skillLevel;
    }

    if (cmds.length > 0) {
      await this.sendAndWaitReady(cmds);
    }
  }

  public async analyze(req: AnalyzeRequest): Promise<AnalyzeResult> {
    if (req.signal?.aborted) {
      throw new EngineAbortedError();
    }
    await this.cancelAndDrain();
    await this.init();

    try {
      await this.applyOptions(req);
    } catch (err) {
      // Transparently recover once if process died between check and command
      this.initialized = false;
      await this.init();
      await this.applyOptions(req);
      void err;
    }

    if (req.signal?.aborted) {
      throw new EngineAbortedError();
    }

    const multiPv = Math.max(1, req.multiPv ?? 1);
    const jobId = ++this.jobCounter;
    const softLimitMs = Math.max(req.movetimeMs * 3, 5_000);

    return new Promise<AnalyzeResult>((resolve, reject) => {
      const job: ActiveJob = {
        jobId,
        lines: new Map(),
        multiPv,
        resolve,
        reject,
        softTimer: null,
        hardTimer: null,
        timedOut: false,
        aborted: false,
      };
      this.activeJob = job;

      if (req.signal) {
        const onAbort = () => {
          if (this.activeJob?.jobId !== jobId) return;
          job.aborted = true;
          void StockfishNative.stop().catch(() => {});
        };
        req.signal.addEventListener('abort', onAbort, { once: true });
        job.abortCleanup = () => req.signal?.removeEventListener('abort', onAbort);
      }

      job.softTimer = setTimeout(() => {
        if (this.activeJob !== job) return;
        job.timedOut = true;
        void StockfishNative.stop().catch(() => {});
        job.hardTimer = setTimeout(() => {
          if (this.activeJob !== job) return;
          this.hardRecover(job);
        }, SOFT_GRACE_MS);
      }, softLimitMs);

      job.hardTimer = setTimeout(() => {
        if (this.activeJob !== job) return;
        this.hardRecover(job);
      }, HARD_CAP_MS);

      const posCmd =
        req.positionMovesUci && req.positionMovesUci.length > 0
          ? `position startpos moves ${req.positionMovesUci.join(' ')}`
          : req.positionMovesUci
            ? 'position startpos'
            : `position fen ${req.fen}`;
      const goCmd =
        req.depth > 0
          ? `go depth ${req.depth} movetime ${req.movetimeMs}`
          : `go movetime ${req.movetimeMs}`;

      void (async () => {
        try {
          await this.send(posCmd);
          await this.send(goCmd);
        } catch (err) {
          if (this.activeJob === job) {
            this.clearJob(job);
            this.activeJob = null;
          }
          this.initialized = false;
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      })();
    });
  }

  private hardRecover(job: ActiveJob): void {
    this.clearJob(job);
    this.activeJob = null;
    const lines = [...job.lines.values()].sort((a, b) => a.multipv - b.multipv);
    const fallbackBest = lines[0]?.pv[0] ?? null;
    this.initialized = false;
    this.resetCachedOptions();
    void StockfishNative.kill().catch(() => {});
    if (job.aborted) {
      job.reject(new EngineAbortedError());
      return;
    }
    job.resolve({
      bestMove: fallbackBest,
      lines,
      timedOut: true,
      engineVersion: this.engineVersion,
    });
  }

  public stop(): void {
    void StockfishNative.stop().catch(() => {});
  }

  public dispose(): void {
    if (this.activeJob) {
      const job = this.activeJob;
      this.clearJob(job);
      this.activeJob = null;
      job.reject(new EngineAbortedError('Engine disposed'));
    }
    this.initialized = false;
    this.resetCachedOptions();
    void StockfishNative.kill().catch(() => {});
    if (this.lineListener) {
      void this.lineListener.remove();
      this.lineListener = null;
    }
    if (this.stoppedListener) {
      void this.stoppedListener.remove();
      this.stoppedListener = null;
    }
  }
}
