import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { type Lpz2InputRecord, encodeBase62Id, encodeLpz2 } from '../src/puzzles/lpz2Codec.ts';
import { CORE_MOTIFS } from '../src/puzzles/themeManifest.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const LICHESS_URL = 'https://database.lichess.org/lichess_db_puzzle.csv.zst';
const DEFAULT_ZST_PATH = path.join(rootDir, '.cache', 'lichess_db_puzzle.csv.zst');
const DEFAULT_FIXTURE_PATH = path.join(rootDir, 'tests', 'fixtures', 'lichess-sample.csv');
const DEFAULT_OUT_PATH = path.join(rootDir, 'public', 'puzzles.lpz2');

const CORE_MOTIF_SET = new Set<string>(CORE_MOTIFS);

interface Args {
  fixture: boolean;
  download: boolean;
  outPath: string;
  limit: number;
  zstPath: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    fixture: false,
    download: false,
    outPath: DEFAULT_OUT_PATH,
    limit: 50_000,
    zstPath: DEFAULT_ZST_PATH,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--fixture') args.fixture = true;
    else if (a === '--download') args.download = true;
    else if (a === '--out' && argv[i + 1]) args.outPath = path.resolve(argv[++i]);
    else if (a === '--limit' && argv[i + 1]) args.limit = Math.max(1, Number(argv[++i]));
    else if (a === '--input' && argv[i + 1]) args.zstPath = path.resolve(argv[++i]);
  }
  return args;
}

function downloadDump(destPath: string): void {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp`;
  console.log(`[build-puzzles] Downloading ${LICHESS_URL} -> ${destPath}`);
  const result = spawnSync('curl', ['-fL', '--progress-bar', LICHESS_URL, '-o', tmpPath], {
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    fs.rmSync(tmpPath, { force: true });
    console.error(`[build-puzzles] curl failed with exit code ${result.status}`);
    process.exit(1);
  }
  fs.renameSync(tmpPath, destPath);
  const sizeMb = (fs.statSync(destPath).size / (1024 * 1024)).toFixed(1);
  console.log(`[build-puzzles] Download complete (${sizeMb} MiB)`);
}

function parseCsvLine(line: string): string[] {
  // Lichess puzzle CSV fields do not contain embedded commas or quotes
  return line.split(',');
}

function hasCoreMotif(themes: readonly string[]): boolean {
  for (const t of themes) {
    if (CORE_MOTIF_SET.has(t)) return true;
  }
  return false;
}

function getBucketName(rating: number): string {
  if (rating < 550) return '[400-550]';
  if (rating < 800) return '[550-800]';
  if (rating < 1200) return '[800-1200]';
  if (rating < 1600) return '[1200-1600]';
  if (rating < 2000) return '[1600-2000]';
  return '[2000+]';
}

function yyyymmddToday(): number {
  const now = new Date();
  return now.getUTCFullYear() * 10000 + (now.getUTCMonth() + 1) * 100 + now.getUTCDate();
}

async function processStream(
  stream: NodeJS.ReadableStream,
  limit: number,
  isFixture: boolean,
): Promise<Lpz2InputRecord[]> {
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  // Target rating band caps when building a 50k pack (balanced practical distribution)
  const bucketOrder = ['[400-550]', '[550-800]', '[800-1200]', '[1200-1600]', '[1600-2000]', '[2000+]'];
  const bucketCaps: Record<string, number> = {
    '[400-550]': Math.round(limit * 0.08),
    '[550-800]': Math.round(limit * 0.14),
    '[800-1200]': Math.round(limit * 0.24),
    '[1200-1600]': Math.round(limit * 0.24),
    '[1600-2000]': Math.round(limit * 0.18),
    '[2000+]': Math.round(limit * 0.12),
  };

  // Reservoir-style per bucket with priority for core motifs
  const buckets = new Map<string, Lpz2InputRecord[]>();
  const overflowPool: Lpz2InputRecord[] = [];
  for (const b of bucketOrder) buckets.set(b, []);

  let headerSeen = false;
  let totalRows = 0;
  let acceptedRows = 0;
  let floorRescued = 0;
  let skippedInvalidId = 0;

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!headerSeen) {
      headerSeen = true;
      if (line.startsWith('PuzzleId,')) continue;
    }

    totalRows++;
    const cols = parseCsvLine(line);
    if (cols.length < 8) continue;

    const [id, fen, movesStr, ratingStr, rdStr, popStr, playsStr, themesStr] = cols;
    const rating = Number(ratingStr);
    const rd = Number(rdStr);
    const popularity = Number(popStr);
    const nbPlays = Number(playsStr);

    if (!Number.isFinite(rating) || !Number.isFinite(rd)) continue;

    // Validate strict base62 5-char Lichess ID constraint
    if (id.length === 0 || id.length > 5) {
      skippedInvalidId++;
      if (isFixture) {
        throw new Error(`Fixture contains invalid puzzleId length: "${id}" (must be <= 5)`);
      }
      continue;
    }
    try {
      encodeBase62Id(id);
    } catch (err) {
      skippedInvalidId++;
      if (isFixture) throw err;
      continue;
    }

    const moves = movesStr.trim().split(/\s+/).filter(Boolean);
    if (moves.length < 2 || moves.length % 2 !== 0 || moves.length > 31) continue;

    const themes = themesStr.trim().split(/\s+/).filter(Boolean);

    // Filter rules (bypass play/pop minimums only when reading synthetic fixture? Keep realistic in fixture!)
    const passesPrimary = rd <= 80 && nbPlays >= 500 && popularity >= 85;
    const passesFloorRescue = rating < 800 && rd <= 95 && nbPlays >= 250 && popularity >= 75;
    if (!passesPrimary && !passesFloorRescue) continue;
    if (!passesPrimary && passesFloorRescue) floorRescued++;

    if (!isFixture && !hasCoreMotif(themes) && rating >= 800) {
      continue;
    }

    const rec: Lpz2InputRecord = {
      id,
      fenBeforeSetup: fen,
      moves,
      rating,
      themes,
    };

    acceptedRows++;
    const bucket = getBucketName(rating);
    const list = buckets.get(bucket)!;
    const cap = isFixture ? Infinity : bucketCaps[bucket] ?? limit;

    if (list.length < cap) {
      list.push(rec);
    } else if (overflowPool.length < limit) {
      // Keep a bounded secondary pool so sparse lower buckets don't leave total far below 50k
      if (acceptedRows % 17 === 0) {
        overflowPool.push(rec);
      }
    }

    if (!isFixture && totalRows % 500_000 === 0) {
      console.log(
        `[build-puzzles] Scanned ${(totalRows / 1_000_000).toFixed(1)}M rows | accepted ${acceptedRows} | rescued(<800): ${floorRescued}`,
      );
    }
  }

  // Merge buckets up to limit
  const selected: Lpz2InputRecord[] = [];
  for (const b of bucketOrder) {
    for (const r of buckets.get(b)!) {
      if (selected.length < limit) selected.push(r);
    }
  }

  // Top up from overflow pool if lower buckets were sparser than target caps
  let oIdx = 0;
  while (selected.length < limit && oIdx < overflowPool.length) {
    selected.push(overflowPool[oIdx++]);
  }

  // Log exact bucket counts
  const finalCounts: Record<string, number> = {};
  for (const b of bucketOrder) finalCounts[b] = 0;
  for (const r of selected) {
    finalCounts[getBucketName(r.rating)]++;
  }

  console.log(`[build-puzzles] Scanned rows: ${totalRows}`);
  console.log(`[build-puzzles] Selected puzzles: ${selected.length} (floor-rescued <800: ${floorRescued}, skipped non-5char IDs: ${skippedInvalidId})`);
  console.log(`[build-puzzles] Bucket counts:`);
  for (const b of bucketOrder) {
    console.log(`  ${b.padEnd(12)}: ${finalCounts[b]}`);
  }
  if (!isFixture && finalCounts['[400-550]'] < 500) {
    console.warn(
      `[build-puzzles] WARNING: [400-550] bucket is sparse (${finalCounts['[400-550]']} puzzles). Lichess has very few high-play puzzles below 550; no fake rows were generated.`,
    );
  }

  return selected;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  let inputStream: NodeJS.ReadableStream;
  let zstdProc: ReturnType<typeof spawn> | null = null;

  if (args.fixture) {
    if (!fs.existsSync(DEFAULT_FIXTURE_PATH)) {
      console.error(`[build-puzzles] Fixture file missing: ${DEFAULT_FIXTURE_PATH}`);
      process.exit(1);
    }
    console.log(`[build-puzzles] Using fixture: ${DEFAULT_FIXTURE_PATH}`);
    inputStream = fs.createReadStream(DEFAULT_FIXTURE_PATH, { encoding: 'utf8' });
  } else {
    if (args.download && !fs.existsSync(args.zstPath)) {
      downloadDump(args.zstPath);
    }
    if (!fs.existsSync(args.zstPath)) {
      console.error(
        [
          `[build-puzzles] Missing Lichess puzzle dump: ${args.zstPath}`,
          `Download manually from: ${LICHESS_URL}`,
          `Or run: npm run build:puzzles -- --download`,
          `Or for unit tests/CI run: npm run build:puzzles -- --fixture`,
        ].join('\n'),
      );
      process.exit(1);
    }
    console.log(`[build-puzzles] Streaming ${args.zstPath} via zstd -dc ...`);
    zstdProc = spawn('zstd', ['-dc', args.zstPath], { stdio: ['ignore', 'pipe', 'inherit'] });
    if (!zstdProc.stdout) {
      throw new Error('Failed to open stdout pipe from zstd');
    }
    inputStream = zstdProc.stdout;
  }

  const records = await processStream(inputStream, args.limit, args.fixture);

  if (zstdProc) {
    await new Promise<void>((resolve, reject) => {
      zstdProc!.once('close', (code) => {
        if (code === 0 || code === null) resolve();
        else reject(new Error(`zstd exited with code ${code}`));
      });
      zstdProc!.once('error', reject);
    });
  }

  if (records.length === 0) {
    console.error('[build-puzzles] No puzzles matched filters.');
    process.exit(1);
  }

  const binary = encodeLpz2(records, yyyymmddToday());
  fs.mkdirSync(path.dirname(args.outPath), { recursive: true });
  fs.writeFileSync(args.outPath, binary);

  const bytesPerPuzzle = (binary.byteLength / records.length).toFixed(1);
  const mb = (binary.byteLength / (1024 * 1024)).toFixed(2);
  console.log(
    `[build-puzzles] Wrote ${args.outPath}: ${records.length} puzzles, ${binary.byteLength} bytes (${mb} MiB, ${bytesPerPuzzle} B/puzzle)`,
  );
}

main().catch((err) => {
  console.error('[build-puzzles] Fatal:', err);
  process.exit(1);
});
