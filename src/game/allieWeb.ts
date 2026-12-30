import type { Color } from '../core/types.ts';
import type {
  AllieInstallResult,
  AllieModelStatus,
  AlliePlayResult,
  AllieUploadProgress,
} from './allieOpponent.ts';

interface PendingCall {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  onProgress?: (p: AllieUploadProgress) => void;
}

const IDLE_RELEASE_MS = 90_000;

class AllieWebClient {
  private worker: Worker | null = null;
  private reqCounter = 0;
  private pending = new Map<number, PendingCall>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private visibilityBound = false;

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL('./allieWebWorker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (event: MessageEvent) => {
      const msg = event.data as {
        type: 'progress' | 'result';
        reqId: number;
        ok?: boolean;
        data?: unknown;
        error?: string;
        progress?: AllieUploadProgress;
      };
      const entry = this.pending.get(msg.reqId);
      if (!entry) return;
      if (msg.type === 'progress' && msg.progress) {
        entry.onProgress?.(msg.progress);
        return;
      }
      this.pending.delete(msg.reqId);
      if (msg.ok) {
        entry.resolve(msg.data);
      } else {
        entry.reject(new Error(msg.error || 'Allie Web worker failed'));
      }
      this.bumpIdleTimer();
    };
    worker.onerror = (err) => {
      const e = new Error(err.message || 'Allie Web worker crashed');
      for (const p of this.pending.values()) p.reject(e);
      this.pending.clear();
      this.terminateWorker();
    };
    this.worker = worker;

    if (!this.visibilityBound && typeof document !== 'undefined') {
      this.visibilityBound = true;
      document.addEventListener('visibilitychange', () => {
        if (document.hidden && this.pending.size === 0) {
          // Immediately free ~200 MiB WASM memory when iOS Safari switches apps
          this.terminateWorker();
        }
      });
    }
    return worker;
  }

  private bumpIdleTimer(): void {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    if (this.pending.size > 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) {
        this.terminateWorker();
      }
    }, IDLE_RELEASE_MS);
  }

  public terminateWorker(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // Ignore
      }
      this.worker = null;
    }
  }

  private call<T>(
    message: Record<string, unknown>,
    onProgress?: (p: AllieUploadProgress) => void,
  ): Promise<T> {
    if (typeof Worker === 'undefined' || typeof WebAssembly === 'undefined') {
      return Promise.reject(new Error('WebAssembly Workers are not supported in this browser.'));
    }
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const worker = this.ensureWorker();
    const reqId = ++this.reqCounter;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(reqId, {
        resolve: resolve as (v: unknown) => void,
        reject,
        onProgress,
      });
      worker.postMessage({ ...message, reqId });
    });
  }

  public async getModelStatus(): Promise<AllieModelStatus> {
    try {
      return await this.call<AllieModelStatus>({ type: 'status' });
    } catch {
      return { available: false, hasModel: false };
    }
  }

  public async installModelFile(
    file: File,
    onProgress?: (p: AllieUploadProgress) => void,
  ): Promise<AllieInstallResult> {
    return this.call<AllieInstallResult>({ type: 'install', file }, onProgress);
  }

  public async removeModel(): Promise<void> {
    await this.call({ type: 'remove' });
    this.terminateWorker();
  }

  public async playMove(params: {
    moves: string[];
    whiteElo: number;
    blackElo: number;
    baseSec: number | null;
    incSec: number | null;
    clocksSec: (number | null)[];
    temperature: number;
    botSide: Color;
  }): Promise<AlliePlayResult> {
    const wasmUrl = new URL(`${import.meta.env.BASE_URL}allie/allie-wasm.wasm`, window.location.href).href;
    const seed = Math.floor(Math.random() * 0x7fffffff) + 1;
    return this.call<AlliePlayResult>({
      type: 'play',
      wasmUrl,
      payload: { ...params, seed },
    });
  }

  public async scoreCandidates(params: {
    moves: string[];
    whiteElo: number;
    blackElo: number;
    candidates: string[];
    botSide: Color;
  }): Promise<{ scores: Record<string, number> }> {
    const wasmUrl = new URL(`${import.meta.env.BASE_URL}allie/allie-wasm.wasm`, window.location.href).href;
    return this.call<{ scores: Record<string, number> }>({
      type: 'score',
      wasmUrl,
      payload: params,
    });
  }
}

export const allieWebClient = new AllieWebClient();
