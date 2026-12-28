import { Capacitor } from '@capacitor/core';
import { CapacitorShareTarget } from '@capgo/capacitor-share-target';

const SHARE_CACHE = 'pgn-share-handoff-v1';
const SHARE_KEY = '/__shared_pgn__';

function extractPgnCandidate(texts: string[], title?: string): string | null {
  const combined = [...texts, title ?? '']
    .map((s) => s?.trim() ?? '')
    .filter((s) => s.length > 0);
  if (combined.length === 0) return null;
  // Prefer the longest candidate containing move notation or PGN headers
  const pgnLike = combined.filter((s) => /\b1\.\s*[KQRBNP]?[a-hO]/.test(s) || /^\[Event\s/m.test(s));
  if (pgnLike.length > 0) {
    return pgnLike.sort((a, b) => b.length - a.length)[0];
  }
  return combined.sort((a, b) => b.length - a.length)[0];
}

export async function consumePendingWebShare(): Promise<string | null> {
  if (typeof window === 'undefined' || Capacitor.isNativePlatform()) return null;
  const params = new URLSearchParams(window.location.search);
  if (params.get('shared') !== '1') return null;

  try {
    const cache = await caches.open(SHARE_CACHE);
    const resp = await cache.match(SHARE_KEY);
    await cache.delete(SHARE_KEY);
    const url = new URL(window.location.href);
    url.searchParams.delete('shared');
    window.history.replaceState({}, '', url.toString());
    if (!resp) return null;
    const text = (await resp.text()).trim();
    return text || null;
  } catch {
    return null;
  }
}

export async function listenForNativeShares(
  onPgnShared: (pgn: string) => void,
): Promise<() => void> {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') {
    return () => {};
  }

  try {
    const handle = await CapacitorShareTarget.addListener('shareReceived', (event) => {
      const candidate = extractPgnCandidate(event.texts ?? [], event.title);
      if (candidate) {
        onPgnShared(candidate);
      }
    });
    return () => {
      void handle.remove();
    };
  } catch {
    return () => {};
  }
}
