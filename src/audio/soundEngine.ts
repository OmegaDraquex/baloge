const SOUND_FILES = {
  move: `${import.meta.env.BASE_URL}sfx/move.wav`,
  capture: `${import.meta.env.BASE_URL}sfx/capture.wav`,
  miss: `${import.meta.env.BASE_URL}sfx/miss.wav`,
  solved: `${import.meta.env.BASE_URL}sfx/solved.wav`,
} as const;

type SoundKey = keyof typeof SOUND_FILES;

function needsResume(ctx: AudioContext): boolean {
  const s = ctx.state as string;
  return s === 'suspended' || s === 'interrupted';
}

class SoundEngine {
  private ctx: AudioContext | null = null;
  private buffers = new Map<SoundKey, AudioBuffer>();
  private loading = new Map<SoundKey, Promise<AudioBuffer | null>>();
  private initialized = false;
  private unlockBound = false;
  private visibilityBound = false;
  private primedSilent = false;

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    if (this.ctx) return this.ctx;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    try {
      this.ctx = new AudioCtx();
      this.bindUnlockListeners();
      this.bindVisibilityListener();
      return this.ctx;
    } catch {
      return null;
    }
  }

  private primeSilentBuffer(ctx: AudioContext): void {
    if (this.primedSilent) return;
    try {
      const empty = ctx.createBuffer(1, 1, 22050);
      const src = ctx.createBufferSource();
      src.buffer = empty;
      src.connect(ctx.destination);
      src.start(0);
      this.primedSilent = true;
    } catch {
      // Non-fatal
    }
  }

  private bindUnlockListeners(): void {
    if (this.unlockBound || typeof window === 'undefined') return;
    this.unlockBound = true;
    const unlock = () => {
      const ctx = this.ctx;
      if (!ctx) return;
      this.primeSilentBuffer(ctx);
      if (needsResume(ctx)) {
        void ctx
          .resume()
          .then(() => {
            if (ctx.state === 'running') {
              this.removeUnlockListeners(unlock);
            }
          })
          .catch(() => {});
      } else if (ctx.state === 'running') {
        this.removeUnlockListeners(unlock);
      }
    };
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('touchstart', unlock, { passive: true });
    window.addEventListener('keydown', unlock, { passive: true });
  }

  private removeUnlockListeners(unlock: () => void): void {
    this.unlockBound = false;
    window.removeEventListener('pointerdown', unlock);
    window.removeEventListener('touchstart', unlock);
    window.removeEventListener('keydown', unlock);
  }

  private bindVisibilityListener(): void {
    if (this.visibilityBound || typeof document === 'undefined') return;
    this.visibilityBound = true;
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && this.ctx && needsResume(this.ctx)) {
        this.bindUnlockListeners();
      }
    });
  }

  private loadBuffer(key: SoundKey): Promise<AudioBuffer | null> {
    const cached = this.buffers.get(key);
    if (cached) return Promise.resolve(cached);
    const inflight = this.loading.get(key);
    if (inflight) return inflight;

    const url = SOUND_FILES[key];
    const ctx = this.ensureContext();
    if (!url || !ctx) return Promise.resolve(null);

    const promise = fetch(url)
      .then((res) => (res.ok ? res.arrayBuffer() : null))
      .then((data) => (data ? ctx.decodeAudioData(data.slice(0)) : null))
      .then((buf) => {
        if (buf) this.buffers.set(key, buf);
        this.loading.delete(key);
        return buf;
      })
      .catch(() => {
        this.loading.delete(key);
        return null;
      });

    this.loading.set(key, promise);
    return promise;
  }

  public init(): void {
    if (this.initialized) return;
    this.initialized = true;
    const ctx = this.ensureContext();
    if (!ctx) return;
    void Promise.all((Object.keys(SOUND_FILES) as SoundKey[]).map((k) => this.loadBuffer(k)));
  }

  private startBuffer(ctx: AudioContext, buf: AudioBuffer, volume: number, jitter: number): void {
    try {
      const src = ctx.createBufferSource();
      const gain = ctx.createGain();
      src.buffer = buf;
      src.playbackRate.value = jitter > 0 ? 1 - jitter + Math.random() * (2 * jitter) : 1.0;
      gain.gain.value = Math.max(0, Math.min(1, volume));
      src.connect(gain);
      gain.connect(ctx.destination);
      src.start(0);
    } catch {
      // Non-fatal
    }
  }

  private playKey(key: SoundKey, volume: number, jitter: number): void {
    const ctx = this.ensureContext();
    if (!ctx) return;

    const buf = this.buffers.get(key);
    if (!buf) {
      void this.loadBuffer(key);
      return;
    }

    if (needsResume(ctx)) {
      this.primeSilentBuffer(ctx);
      void ctx
        .resume()
        .then(() => this.startBuffer(ctx, buf, volume, jitter))
        .catch(() => {});
      return;
    }

    this.startBuffer(ctx, buf, volume, jitter);
  }

  public playMove(): void {
    this.playKey('move', 0.9, 0.015);
  }

  public playCapture(): void {
    this.playKey('capture', 0.95, 0.015);
  }

  public playMiss(): void {
    this.playKey('miss', 0.85, 0.015);
  }

  public playSolved(): void {
    this.playKey('solved', 0.95, 0.005);
  }
}

export const soundEngine = new SoundEngine();
