// Capability-gated optimizer worker.
// Intentionally keeps FSRS-6 defaults if WASI/SAB bindings are unavailable in this runtime.

self.onmessage = async (event: MessageEvent<{ type: 'optimize'; reviewCount: number }>) => {
  if (event.data?.type !== 'optimize') return;

  const hasSab = typeof SharedArrayBuffer !== 'undefined';
  const isolated = Boolean((globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated);

  if (!hasSab || !isolated) {
    self.postMessage({
      type: 'skipped',
      reason: 'SharedArrayBuffer / COOP-COEP unavailable in this runtime',
    });
    return;
  }

  // Without a bundled browser-compatible WASM optimizer binary, skip cleanly without freezing UI.
  self.postMessage({
    type: 'skipped',
    reason: 'Browser FSRS optimizer WASM not bundled; retaining FSRS-6 defaults',
  });
};
