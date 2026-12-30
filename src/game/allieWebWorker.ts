/// <reference lib="webworker" />

const MAX_HEADER_BYTES = 2 * 1024 * 1024;
const CHUNK_BYTES = 4 * 1024 * 1024;
const PROGRESS_STEP_BYTES = 8 * 1024 * 1024;

interface StoredAllieMeta {
  fileName: string;
  sizeBytes: number;
  modelSha256: string;
  layers: number;
  width: number;
}

interface WasmExports {
  memory: WebAssembly.Memory;
  allie_alloc(len: number): number;
  allie_free(ptr: number, len: number): void;
  allie_init(sizeLo: number, sizeHi: number): number;
  allie_play(reqPtr: number, reqLen: number): number;
  allie_score(reqPtr: number, reqLen: number): number;
  allie_reset(): void;
  allie_result_ptr(): number;
  allie_result_len(): number;
}

interface SyncAccessHandle {
  getSize(): number;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  truncate(newSize: number): void;
  flush(): void;
  close(): void;
}

let wasmExports: WasmExports | null = null;
let wasmInitialized = false;
let modelHandle: SyncAccessHandle | null = null;

async function getAllieDir(create: boolean): Promise<FileSystemDirectoryHandle | null> {
  if (!self.navigator?.storage?.getDirectory) return null;
  const root = await self.navigator.storage.getDirectory();
  try {
    return await root.getDirectoryHandle('allie', { create });
  } catch {
    return null;
  }
}

function closeModelHandle(): void {
  if (modelHandle) {
    try {
      modelHandle.close();
    } catch {
      // Ignore
    }
    modelHandle = null;
  }
  if (wasmExports) {
    try {
      wasmExports.allie_reset();
    } catch {
      // Ignore
    }
  }
  wasmInitialized = false;
}

async function readMeta(): Promise<StoredAllieMeta | null> {
  const dir = await getAllieDir(false);
  if (!dir) return null;
  try {
    const h = await dir.getFileHandle('model.meta.json');
    const f = await h.getFile();
    return JSON.parse(await f.text()) as StoredAllieMeta;
  } catch {
    return null;
  }
}

async function writeMeta(meta: StoredAllieMeta): Promise<void> {
  const dir = await getAllieDir(true);
  if (!dir) throw new Error('OPFS storage unavailable');
  const h = await dir.getFileHandle('model.meta.json', { create: true });
  const sync = await (h as unknown as { createSyncAccessHandle(): Promise<SyncAccessHandle> }).createSyncAccessHandle();
  try {
    const data = new TextEncoder().encode(JSON.stringify(meta));
    sync.truncate(0);
    sync.write(data, { at: 0 });
    sync.flush();
  } finally {
    sync.close();
  }
}

async function checkOpfsAvailable(): Promise<boolean> {
  try {
    if (!self.navigator?.storage?.getDirectory) return false;
    const dir = await getAllieDir(true);
    if (!dir) return false;
    const probe = await dir.getFileHandle('.probe', { create: true });
    if (typeof (probe as unknown as { createSyncAccessHandle?: unknown }).createSyncAccessHandle !== 'function') {
      return false;
    }
    const sync = await (probe as unknown as { createSyncAccessHandle(): Promise<SyncAccessHandle> }).createSyncAccessHandle();
    sync.close();
    await dir.removeEntry('.probe').catch(() => {});
    return true;
  } catch {
    return false;
  }
}

async function getStatus() {
  const available = await checkOpfsAvailable();
  if (!available) {
    return { available: false, hasModel: false };
  }
  const dir = await getAllieDir(false);
  if (!dir) return { available: true, hasModel: false };
  try {
    const h = await dir.getFileHandle('model.safetensors');
    const f = await h.getFile();
    if (f.size <= 1024) return { available: true, hasModel: false };
    const meta = await readMeta();
    return {
      available: true,
      hasModel: true,
      fileName: meta?.fileName ?? 'model.safetensors',
      sizeBytes: f.size,
      modelSha256: meta?.modelSha256 ?? '',
      layers: meta?.layers ?? 0,
      width: meta?.width ?? 0,
    };
  } catch {
    return { available: true, hasModel: false };
  }
}

async function installModel(reqId: number, file: File) {
  closeModelHandle();
  const available = await checkOpfsAvailable();
  if (!available) {
    throw new Error('OPFS storage is unavailable (exit Private Browsing to use Allie 2.2 on web/iOS).');
  }

  // 1. Validate safetensors header BEFORE copying ~702 MiB
  if (file.size < 16) {
    throw new Error('File is too small to be a valid Allie model.safetensors.');
  }
  const lenBuf = await file.slice(0, 8).arrayBuffer();
  const lenView = new DataView(lenBuf);
  const lo = lenView.getUint32(0, true);
  const hi = lenView.getUint32(4, true);
  const headerLen = hi * 4294967296 + lo;
  if (headerLen <= 0 || headerLen > MAX_HEADER_BYTES || 8 + headerLen > file.size) {
    throw new Error('Not a valid safetensors file (unexpected header size).');
  }

  const headerBuf = await file.slice(8, 8 + headerLen).arrayBuffer();
  const headerJson = JSON.parse(new TextDecoder().decode(headerBuf)) as Record<string, unknown>;
  const metadata = headerJson.__metadata__ as Record<string, unknown> | undefined;
  if (!metadata || typeof metadata.config !== 'string') {
    throw new Error('Missing Allie __metadata__.config in safetensors header.');
  }
  if (!('lm_head' in headerJson) || !('moves.ask' in headerJson)) {
    throw new Error('Wrong file: select Allie model.safetensors (not look.safetensors).');
  }
  const cfg = JSON.parse(metadata.config) as Record<string, unknown>;
  const layers = Number(cfg.layers ?? 0);
  const width = Number(cfg.width ?? 0);
  const experts = Number(cfg.experts ?? 0);
  const modelSha256 = String(cfg.model_sha256 ?? '');
  if (layers <= 0 || width <= 0 || experts <= 0) {
    throw new Error('Unrecognized Allie model configuration.');
  }

  // 2. Stream into OPFS in 4 MiB chunks (peak RAM ~8 MiB)
  const dir = await getAllieDir(true);
  if (!dir) throw new Error('Could not open OPFS directory');
  const h = await dir.getFileHandle('model.safetensors', { create: true });
  const sync = await (h as unknown as { createSyncAccessHandle(): Promise<SyncAccessHandle> }).createSyncAccessHandle();

  let copied = 0;
  let lastEmit = 0;
  self.postMessage({
    type: 'progress',
    reqId,
    progress: { bytesCopied: 0, totalBytes: file.size, percent: 0 },
  });

  try {
    sync.truncate(0);
    while (copied < file.size) {
      const end = Math.min(file.size, copied + CHUNK_BYTES);
      const chunk = new Uint8Array(await file.slice(copied, end).arrayBuffer());
      sync.write(chunk, { at: copied });
      copied = end;
      if (copied - lastEmit >= PROGRESS_STEP_BYTES || copied === file.size) {
        lastEmit = copied;
        self.postMessage({
          type: 'progress',
          reqId,
          progress: {
            bytesCopied: copied,
            totalBytes: file.size,
            percent: Math.min(100, Math.round((copied * 100) / file.size)),
          },
        });
      }
    }
    sync.flush();
  } catch (err) {
    try {
      sync.close();
    } catch {
      // Ignore
    }
    await dir.removeEntry('model.safetensors').catch(() => {});
    throw err;
  }
  sync.close();

  const meta: StoredAllieMeta = {
    fileName: file.name || 'model.safetensors',
    sizeBytes: file.size,
    modelSha256,
    layers,
    width,
  };
  await writeMeta(meta);

  return {
    cancelled: false,
    installed: true,
    fileName: meta.fileName,
    sizeBytes: meta.sizeBytes,
    modelSha256: meta.modelSha256,
  };
}

async function removeModel() {
  closeModelHandle();
  const dir = await getAllieDir(false);
  if (dir) {
    await dir.removeEntry('model.safetensors').catch(() => {});
    await dir.removeEntry('model.meta.json').catch(() => {});
  }
  return { removed: true };
}

function readWasmResultJson(exp: WasmExports): Record<string, unknown> {
  const ptr = exp.allie_result_ptr() >>> 0;
  const len = exp.allie_result_len() >>> 0;
  const bytes = new Uint8Array(exp.memory.buffer, ptr, len);
  const copy = new Uint8Array(len);
  copy.set(bytes);
  return JSON.parse(new TextDecoder().decode(copy)) as Record<string, unknown>;
}

async function ensureWasmReady(wasmUrl: string): Promise<WasmExports> {
  if (wasmExports && wasmInitialized && modelHandle) {
    return wasmExports;
  }

  const dir = await getAllieDir(false);
  if (!dir) throw new Error('Allie model.safetensors not installed.');
  const fileHandle = await dir.getFileHandle('model.safetensors');
  if (!modelHandle) {
    modelHandle = await (fileHandle as unknown as {
      createSyncAccessHandle(): Promise<SyncAccessHandle>;
    }).createSyncAccessHandle();
  }
  const fileSize = modelHandle.getSize();

  if (!wasmExports) {
    const res = await fetch(wasmUrl);
    if (!res.ok) {
      throw new Error(`Failed to fetch allie-wasm.wasm (${res.status})`);
    }
    const bytes = await res.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, {
      env: {
        opfs_read: (offLo: number, offHi: number, dstPtr: number, len: number): number => {
          if (!modelHandle || !wasmExports) return -1;
          try {
            const offset = (offHi >>> 0) * 4294967296 + (offLo >>> 0);
            const view = new Uint8Array(wasmExports.memory.buffer, dstPtr >>> 0, len >>> 0);
            const n = modelHandle.read(view, { at: offset });
            return n === (len >>> 0) ? 0 : -2;
          } catch {
            return -3;
          }
        },
      },
    });
    wasmExports = instance.exports as unknown as WasmExports;
  }

  if (!wasmInitialized) {
    const sizeLo = fileSize >>> 0;
    const sizeHi = Math.floor(fileSize / 4294967296) >>> 0;
    const rc = wasmExports.allie_init(sizeLo, sizeHi);
    const out = readWasmResultJson(wasmExports);
    if (rc !== 0 || !out.ready) {
      closeModelHandle();
      throw new Error(String(out.error ?? 'Failed to initialize Allie WASM model'));
    }
    wasmInitialized = true;
  }

  return wasmExports;
}

async function playMove(wasmUrl: string, payload: Record<string, unknown>) {
  const t0 = performance.now();
  const exp = await ensureWasmReady(wasmUrl);
  const reqBytes = new TextEncoder().encode(JSON.stringify(payload));
  const ptr = exp.allie_alloc(reqBytes.length) >>> 0;
  if (!ptr) throw new Error('WASM allocation failed');
  try {
    new Uint8Array(exp.memory.buffer, ptr, reqBytes.length).set(reqBytes);
    const rc = exp.allie_play(ptr, reqBytes.length);
    const out = readWasmResultJson(exp);
    if (rc !== 0 || !out.ok) {
      throw new Error(String(out.error ?? 'Allie WASM inference failed'));
    }
    return {
      move: String(out.move),
      thinkTimeSec: Number(out.thinkTimeSec ?? 0.6),
      wdl: out.wdl as [number, number, number] | undefined,
      elapsedMs: Math.round(performance.now() - t0),
    };
  } finally {
    exp.allie_free(ptr, reqBytes.length);
  }
}

async function scoreCandidates(wasmUrl: string, payload: Record<string, unknown>) {
  const exp = await ensureWasmReady(wasmUrl);
  const reqBytes = new TextEncoder().encode(JSON.stringify(payload));
  const ptr = exp.allie_alloc(reqBytes.length) >>> 0;
  if (!ptr) throw new Error('WASM allocation failed');
  try {
    new Uint8Array(exp.memory.buffer, ptr, reqBytes.length).set(reqBytes);
    const rc = exp.allie_score(ptr, reqBytes.length);
    const out = readWasmResultJson(exp);
    if (rc !== 0 || !out.ok) {
      throw new Error(String(out.error ?? 'Allie WASM scoring failed'));
    }
    return {
      scores: (out.scores as Record<string, number>) ?? {},
    };
  } finally {
    exp.allie_free(ptr, reqBytes.length);
  }
}

self.onmessage = async (event: MessageEvent) => {
  const { reqId, type, file, wasmUrl, payload } = event.data as {
    reqId: number;
    type: 'status' | 'install' | 'remove' | 'play' | 'score' | 'release';
    file?: File;
    wasmUrl?: string;
    payload?: Record<string, unknown>;
  };

  try {
    if (type === 'status') {
      self.postMessage({ type: 'result', reqId, ok: true, data: await getStatus() });
    } else if (type === 'install') {
      if (!file) throw new Error('No file provided');
      self.postMessage({ type: 'result', reqId, ok: true, data: await installModel(reqId, file) });
    } else if (type === 'remove') {
      self.postMessage({ type: 'result', reqId, ok: true, data: await removeModel() });
    } else if (type === 'play') {
      if (!wasmUrl || !payload) throw new Error('Missing WASM play arguments');
      self.postMessage({
        type: 'result',
        reqId,
        ok: true,
        data: await playMove(wasmUrl, payload),
      });
    } else if (type === 'score') {
      if (!wasmUrl || !payload) throw new Error('Missing WASM score arguments');
      self.postMessage({
        type: 'result',
        reqId,
        ok: true,
        data: await scoreCandidates(wasmUrl, payload),
      });
    } else if (type === 'release') {
      closeModelHandle();
      self.postMessage({ type: 'result', reqId, ok: true, data: { released: true } });
    }
  } catch (err) {
    self.postMessage({
      type: 'result',
      reqId,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
