import type { LichessPuzzleRecord, UciMove } from '../core/types.ts';
import { maskToThemes, themesToMask } from './themeManifest.ts';

export const LPZ2_MAGIC = 0x325a504c; // "LPZ2" little-endian
export const LPZ2_VERSION = 2;
export const LPZ2_HEADER_SIZE = 32;

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BASE62_MAP = new Map<string, number>();
for (let i = 0; i < BASE62.length; i++) {
  BASE62_MAP.set(BASE62[i], i);
}

const PIECE_TO_NIBBLE: Record<string, number> = {
  P: 0,
  N: 1,
  B: 2,
  R: 3,
  Q: 4,
  K: 5,
  p: 6,
  n: 7,
  b: 8,
  r: 9,
  q: 10,
  k: 11,
};

const NIBBLE_TO_PIECE = ['P', 'N', 'B', 'R', 'Q', 'K', 'p', 'n', 'b', 'r', 'q', 'k'];

const PROMO_TO_CODE: Record<string, number> = {
  '': 0,
  n: 1,
  b: 2,
  r: 3,
  q: 4,
};

const CODE_TO_PROMO = ['', 'n', 'b', 'r', 'q'];

const FILES = 'abcdefgh';

export function encodeBase62Id(id: string): number {
  if (typeof id !== 'string' || id.length === 0 || id.length > 5) {
    throw new Error(`LPZ2 puzzleId must be 1..5 base62 chars, got "${id}" (len=${id?.length})`);
  }
  let value = 0;
  for (let i = 0; i < id.length; i++) {
    const digit = BASE62_MAP.get(id[i]);
    if (digit === undefined) {
      throw new Error(`LPZ2 puzzleId contains non-base62 char "${id[i]}" in "${id}"`);
    }
    value = value * 62 + digit;
  }
  return value >>> 0;
}

export function decodeBase62Id(value: number): string {
  let v = value >>> 0;
  const chars: string[] = [];
  for (let i = 0; i < 5; i++) {
    chars.push(BASE62[v % 62]);
    v = Math.floor(v / 62);
  }
  return chars.reverse().join('');
}

// IEEE 802.3 CRC32 lookup table
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function crc32(bytes: Uint8Array, start = 0, end = bytes.byteLength): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function squareToIndex(sq: string): number {
  const file = FILES.indexOf(sq[0]);
  const rank = Number(sq[1]) - 1;
  if (file < 0 || file > 7 || rank < 0 || rank > 7) {
    throw new Error(`Invalid square: ${sq}`);
  }
  return rank * 8 + file;
}

function indexToSquare(idx: number): string {
  const file = idx & 7;
  const rank = idx >>> 3;
  return `${FILES[file]}${rank + 1}`;
}

export function packUciMove(uci: string): number {
  if (!/^[a-h][1-8][a-h][1-8][nbrq]?$/.test(uci)) {
    throw new Error(`Invalid UCI move for LPZ2: ${uci}`);
  }
  const from = squareToIndex(uci.slice(0, 2));
  const to = squareToIndex(uci.slice(2, 4));
  const promo = PROMO_TO_CODE[uci.length === 5 ? uci[4] : ''];
  if (promo === undefined) {
    throw new Error(`Invalid promotion char in UCI move: ${uci}`);
  }
  return ((from & 0x3f) | ((to & 0x3f) << 6) | ((promo & 0x0f) << 12)) & 0xffff;
}

export function unpackUciMove(packed: number): UciMove {
  const from = packed & 0x3f;
  const to = (packed >>> 6) & 0x3f;
  const promoCode = (packed >>> 12) & 0x0f;
  const promo = CODE_TO_PROMO[promoCode] ?? '';
  return `${indexToSquare(from)}${indexToSquare(to)}${promo}`;
}

export interface Lpz2InputRecord {
  id: string;
  fenBeforeSetup: string;
  moves: string[];
  rating: number;
  themes: string[];
  themeMaskOverride?: bigint; // Optional explicit BigInt mask (used in tests for bits >= 32)
}

function parseFenForEncoding(fen: string): {
  turnBit: number;
  castlingBits: number;
  epFilePlus1: number;
  occupied: bigint;
  nibbles: number[];
} {
  const parts = fen.trim().split(/\s+/);
  if (parts.length < 4) throw new Error(`Invalid FEN: ${fen}`);
  const [placement, turn, castling, ep] = parts;
  const ranks = placement.split('/');
  if (ranks.length !== 8) throw new Error(`Invalid FEN placement: ${fen}`);

  const board = new Array<number>(64).fill(-1);
  for (let r = 0; r < 8; r++) {
    const rankIndex = 7 - r; // rank 8 -> 7, rank 1 -> 0
    let file = 0;
    for (const ch of ranks[r]) {
      if (ch >= '1' && ch <= '8') {
        file += Number(ch);
      } else {
        const nib = PIECE_TO_NIBBLE[ch];
        if (nib === undefined) throw new Error(`Invalid FEN piece "${ch}"`);
        board[rankIndex * 8 + file] = nib;
        file++;
      }
    }
    if (file !== 8) throw new Error(`Invalid FEN rank width in ${fen}`);
  }

  let occupied = 0n;
  const nibbles: number[] = [];
  for (let sq = 0; sq < 64; sq++) {
    if (board[sq] >= 0) {
      occupied |= 1n << BigInt(sq);
      nibbles.push(board[sq]);
    }
  }

  const turnBit = turn === 'b' ? 1 : 0;
  let castlingBits = 0;
  if (castling.includes('K')) castlingBits |= 1;
  if (castling.includes('Q')) castlingBits |= 2;
  if (castling.includes('k')) castlingBits |= 4;
  if (castling.includes('q')) castlingBits |= 8;

  const epFilePlus1 = ep === '-' ? 0 : FILES.indexOf(ep[0]) + 1;

  return { turnBit, castlingBits, epFilePlus1, occupied, nibbles };
}

function reconstructFen(
  turnBit: number,
  castlingBits: number,
  epFilePlus1: number,
  occupied: bigint,
  nibbles: number[],
): string {
  const board = new Array<string | null>(64).fill(null);
  let nibIdx = 0;
  for (let sq = 0; sq < 64; sq++) {
    if ((occupied & (1n << BigInt(sq))) !== 0n) {
      const nib = nibbles[nibIdx++];
      board[sq] = NIBBLE_TO_PIECE[nib] ?? null;
    }
  }

  const rankStrs: string[] = [];
  for (let rank = 7; rank >= 0; rank--) {
    let empty = 0;
    let s = '';
    for (let file = 0; file < 8; file++) {
      const p = board[rank * 8 + file];
      if (!p) {
        empty++;
      } else {
        if (empty > 0) {
          s += String(empty);
          empty = 0;
        }
        s += p;
      }
    }
    if (empty > 0) s += String(empty);
    rankStrs.push(s);
  }

  const turn = turnBit === 1 ? 'b' : 'w';
  let castling = '';
  if (castlingBits & 1) castling += 'K';
  if (castlingBits & 2) castling += 'Q';
  if (castlingBits & 4) castling += 'k';
  if (castlingBits & 8) castling += 'q';
  if (!castling) castling = '-';

  let ep = '-';
  if (epFilePlus1 >= 1 && epFilePlus1 <= 8) {
    // Active side is the side able to capture en passant
    const epRank = turn === 'w' ? '6' : '3';
    ep = `${FILES[epFilePlus1 - 1]}${epRank}`;
  }

  return `${rankStrs.join('/')} ${turn} ${castling} ${ep} 0 1`;
}

export function encodeLpz2(
  inputRecords: readonly Lpz2InputRecord[],
  buildDateYyyymmdd = 20261228,
): Uint8Array {
  const sorted = [...inputRecords].sort((a, b) => a.rating - b.rating || a.id.localeCompare(b.id));
  const count = sorted.length;
  const indexOffset = LPZ2_HEADER_SIZE;
  const dataOffset = indexOffset + (count + 1) * 4;

  // Pre-encode variable records
  const encodedRecords: Uint8Array[] = [];
  let dataSize = 0;
  let minRating = count > 0 ? Math.max(0, Math.min(65535, Math.round(sorted[0].rating))) : 0;
  let maxRating =
    count > 0 ? Math.max(0, Math.min(65535, Math.round(sorted[count - 1].rating))) : 0;

  for (const rec of sorted) {
    const idInt = encodeBase62Id(rec.id);
    const rating = Math.max(0, Math.min(65535, Math.round(rec.rating)));
    if (rec.moves.length < 2 || rec.moves.length > 31) {
      throw new Error(`LPZ2 moveCount out of range (2..31) for ${rec.id}: ${rec.moves.length}`);
    }
    const themeMask = rec.themeMaskOverride ?? themesToMask(rec.themes);
    const { turnBit, castlingBits, epFilePlus1, occupied, nibbles } = parseFenForEncoding(
      rec.fenBeforeSetup,
    );
    const flags =
      (turnBit & 0x01) |
      ((castlingBits & 0x0f) << 1) |
      ((epFilePlus1 & 0x0f) << 5) |
      ((rec.moves.length & 0x1f) << 9);

    const nibbleBytes = Math.ceil(nibbles.length / 2);
    const recLen = 24 + nibbleBytes + rec.moves.length * 2;
    const buf = new Uint8Array(recLen);
    const view = new DataView(buf.buffer);

    view.setUint32(0x00, idInt, true);
    view.setUint16(0x04, rating, true);
    view.setBigUint64(0x06, themeMask, true);
    view.setUint16(0x0e, flags, true);
    view.setBigUint64(0x10, occupied, true);

    for (let i = 0; i < nibbles.length; i += 2) {
      const lo = nibbles[i] & 0x0f;
      const hi = i + 1 < nibbles.length ? nibbles[i + 1] & 0x0f : 0;
      buf[0x18 + (i >>> 1)] = lo | (hi << 4);
    }

    const moveStart = 0x18 + nibbleBytes;
    for (let i = 0; i < rec.moves.length; i++) {
      view.setUint16(moveStart + i * 2, packUciMove(rec.moves[i]), true);
    }

    encodedRecords.push(buf);
    dataSize += recLen;
  }

  const totalSize = dataOffset + dataSize;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);

  // Copy records & write offset table
  let cursor = dataOffset;
  for (let i = 0; i < count; i++) {
    view.setUint32(indexOffset + i * 4, cursor, true);
    out.set(encodedRecords[i], cursor);
    cursor += encodedRecords[i].byteLength;
  }
  view.setUint32(indexOffset + count * 4, cursor, true);

  const checksum = crc32(out, dataOffset, totalSize);

  // Header (32 B)
  view.setUint32(0x00, LPZ2_MAGIC, true);
  view.setUint16(0x04, LPZ2_VERSION, true);
  view.setUint16(0x06, 0, true); // flags
  view.setUint32(0x08, count, true);
  view.setUint32(0x0c, indexOffset, true);
  view.setUint32(0x10, dataOffset, true);
  view.setUint16(0x14, minRating, true);
  view.setUint16(0x16, maxRating, true);
  view.setUint32(0x18, buildDateYyyymmdd >>> 0, true);
  view.setUint32(0x1c, checksum, true);

  return out;
}

function popcountBigInt64(v: bigint): number {
  let x = v;
  let count = 0;
  while (x !== 0n) {
    x &= x - 1n;
    count++;
  }
  return count;
}

export interface DecodedLpz2Meta {
  id: string;
  idInt: number;
  rating: number;
  themeMask: bigint;
  occupied: bigint;
  record: LichessPuzzleRecord;
}

export class Lpz2Reader {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  public readonly puzzleCount: number;
  public readonly indexOffset: number;
  public readonly dataOffset: number;
  public readonly minRating: number;
  public readonly maxRating: number;
  public readonly buildDateYyyymmdd: number;
  public readonly crc32Value: number;

  constructor(buffer: ArrayBuffer | Uint8Array) {
    if (buffer instanceof Uint8Array) {
      this.bytes = buffer;
      this.view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    } else {
      this.bytes = new Uint8Array(buffer);
      this.view = new DataView(buffer);
    }

    if (this.bytes.byteLength < LPZ2_HEADER_SIZE) {
      throw new Error('LPZ2 buffer too small for header');
    }

    const magic = this.view.getUint32(0x00, true);
    if (magic !== LPZ2_MAGIC) {
      throw new Error(`Invalid LPZ2 magic: 0x${magic.toString(16)}`);
    }
    const version = this.view.getUint16(0x04, true);
    if (version !== LPZ2_VERSION) {
      throw new Error(`Unsupported LPZ2 version: ${version}`);
    }

    this.puzzleCount = this.view.getUint32(0x08, true);
    this.indexOffset = this.view.getUint32(0x0c, true);
    this.dataOffset = this.view.getUint32(0x10, true);
    this.minRating = this.view.getUint16(0x14, true);
    this.maxRating = this.view.getUint16(0x16, true);
    this.buildDateYyyymmdd = this.view.getUint32(0x18, true);
    this.crc32Value = this.view.getUint32(0x1c, true);

    const expectedDataOffset = LPZ2_HEADER_SIZE + (this.puzzleCount + 1) * 4;
    if (this.indexOffset !== LPZ2_HEADER_SIZE || this.dataOffset !== expectedDataOffset) {
      throw new Error('LPZ2 header offset table mismatch');
    }
    if (this.dataOffset > this.bytes.byteLength) {
      throw new Error('LPZ2 buffer truncated before data section');
    }

    const actualCrc = crc32(this.bytes, this.dataOffset, this.bytes.byteLength);
    if (actualCrc !== this.crc32Value) {
      throw new Error(
        `LPZ2 CRC32 mismatch (expected 0x${this.crc32Value.toString(16)}, got 0x${actualCrc.toString(16)})`,
      );
    }
  }

  public getOffsetAt(index: number): number {
    return this.view.getUint32(this.indexOffset + index * 4, true);
  }

  /**
   * Zero-decode rating read for O(log N) binary search.
   */
  public getRatingAt(index: number): number {
    if (index < 0 || index >= this.puzzleCount) {
      throw new RangeError(`LPZ2 index out of range: ${index}`);
    }
    return this.view.getUint16(this.getOffsetAt(index) + 4, true);
  }

  /**
   * Returns [startIdx, endIdx) covering all puzzles with minRating <= rating <= maxRating.
   */
  public findRatingRange(minRating: number, maxRating: number): [number, number] {
    let lo = 0;
    let hi = this.puzzleCount;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.getRatingAt(mid) < minRating) lo = mid + 1;
      else hi = mid;
    }
    const start = lo;

    lo = start;
    hi = this.puzzleCount;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.getRatingAt(mid) <= maxRating) lo = mid + 1;
      else hi = mid;
    }
    return [start, lo];
  }

  public decodeRawAt(index: number): DecodedLpz2Meta {
    if (index < 0 || index >= this.puzzleCount) {
      throw new RangeError(`LPZ2 index out of range: ${index}`);
    }
    const offset = this.getOffsetAt(index);
    const idInt = this.view.getUint32(offset + 0x00, true);
    const rating = this.view.getUint16(offset + 0x04, true);
    const themeMask = this.view.getBigUint64(offset + 0x06, true);
    const flags = this.view.getUint16(offset + 0x0e, true);
    const occupied = this.view.getBigUint64(offset + 0x10, true);

    const turnBit = flags & 0x01;
    const castlingBits = (flags >>> 1) & 0x0f;
    const epFilePlus1 = (flags >>> 5) & 0x0f;
    const moveCount = (flags >>> 9) & 0x1f;

    const pieceCount = popcountBigInt64(occupied);
    const nibbleBytes = Math.ceil(pieceCount / 2);
    const nibbles: number[] = [];
    for (let i = 0; i < pieceCount; i++) {
      const byte = this.bytes[offset + 0x18 + (i >>> 1)];
      nibbles.push((i & 1) === 0 ? byte & 0x0f : (byte >>> 4) & 0x0f);
    }

    const moveStart = offset + 0x18 + nibbleBytes;
    const moves: string[] = [];
    for (let i = 0; i < moveCount; i++) {
      moves.push(unpackUciMove(this.view.getUint16(moveStart + i * 2, true)));
    }

    const fenBeforeSetup = reconstructFen(turnBit, castlingBits, epFilePlus1, occupied, nibbles);
    const id = decodeBase62Id(idInt);
    const themes = maskToThemes(themeMask);
    const playerColor = turnBit === 1 ? 'w' : 'b'; // Player moves AFTER opponent's moves[0]

    return {
      id,
      idInt,
      rating,
      themeMask,
      occupied,
      record: {
        source: 'lichess',
        id,
        playerColor,
        rating,
        themes,
        fenBeforeSetup,
        moves: moves as [UciMove, UciMove, ...UciMove[]],
      },
    };
  }

  public decodeAt(index: number): LichessPuzzleRecord {
    return this.decodeRawAt(index).record;
  }

  public findById(id: string): LichessPuzzleRecord | null {
    let targetIdInt: number;
    try {
      targetIdInt = encodeBase62Id(id);
    } catch {
      return null;
    }
    for (let i = 0; i < this.puzzleCount; i++) {
      const offset = this.getOffsetAt(i);
      if (this.view.getUint32(offset, true) === targetIdInt) {
        return this.decodeAt(i);
      }
    }
    return null;
  }
}
