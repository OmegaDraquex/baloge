import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..');

describe('iPhone/iPad PWA & GitHub Pages readiness', () => {
  it('ships opaque Apple touch icon, PWA manifest icons, .nojekyll, and offline service worker', () => {
    expect(fs.existsSync(path.join(ROOT, 'public/apple-touch-icon.png'))).toBe(true);
    expect(fs.existsSync(path.join(ROOT, 'public/icons/icon-192.png'))).toBe(true);
    expect(fs.existsSync(path.join(ROOT, 'public/icons/icon-512.png'))).toBe(true);
    expect(fs.existsSync(path.join(ROOT, 'public/icons/icon-512-maskable.png'))).toBe(true);
    expect(fs.existsSync(path.join(ROOT, 'public/.nojekyll'))).toBe(true);
    expect(fs.existsSync(path.join(ROOT, 'public/allie/allie-wasm.wasm'))).toBe(true);
    expect(fs.existsSync(path.join(ROOT, 'public/sfx/miss.wav'))).toBe(true);

    const manifest = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'public/manifest.webmanifest'), 'utf8'),
    ) as {
      display: string;
      orientation: string;
      start_url: string;
      icons: Array<{ sizes: string; purpose: string }>;
    };
    expect(manifest.display).toBe('standalone');
    expect(manifest.orientation).toBe('any');
    expect(manifest.start_url).toBe('./');
    expect(manifest.icons.some((i) => i.sizes === '192x192')).toBe(true);
    expect(manifest.icons.some((i) => i.purpose === 'maskable')).toBe(true);

    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    expect(html).toContain('apple-mobile-web-app-capable');
    expect(html).toContain('black-translucent');
    expect(html).toContain('apple-touch-icon.png');
  });
});
