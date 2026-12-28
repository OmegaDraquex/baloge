import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const srcDir = path.join(rootDir, 'node_modules', 'stockfish', 'bin');
const outDir = path.join(rootDir, 'public', 'stockfish');

const FILES = ['stockfish-19-lite-single.js', 'stockfish-19-lite-single.wasm'];

fs.mkdirSync(outDir, { recursive: true });

// Remove any stale files from other stockfish variants
for (const existing of fs.readdirSync(outDir)) {
  if (!FILES.includes(existing)) {
    fs.rmSync(path.join(outDir, existing), { force: true });
  }
}

let totalBytes = 0;
for (const file of FILES) {
  const from = path.join(srcDir, file);
  const to = path.join(outDir, file);
  if (!fs.existsSync(from)) {
    console.error(`[copy-stockfish-wasm] Missing required file: ${from}`);
    process.exit(1);
  }
  fs.copyFileSync(from, to);
  const stat = fs.statSync(to);
  totalBytes += stat.size;
}

const mib = (totalBytes / (1024 * 1024)).toFixed(2);
console.log(
  `[copy-stockfish-wasm] Copied ${FILES.join(', ')} to public/stockfish/ (${totalBytes} bytes / ${mib} MiB)`,
);
