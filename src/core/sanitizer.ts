import { Chess } from 'chess.js';

export const MAX_PGN_BYTES = 65_536;
export const MAX_PGN_PLIES = 300;
export const MAX_FEN_BYTES = 128;
export const MAX_FOLLOWUP_CHARS = 200;

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(input: string): number {
  return utf8Encoder.encode(input).byteLength;
}

/**
 * Strip Unicode control (Cc) and format (Cf) characters except \n and \t.
 */
export function stripControlChars(input: string): string {
  return input.replace(/[^\S\n\t]|[\p{Cc}\p{Cf}]/gu, (ch) => {
    if (ch === '\n' || ch === '\t') return ch;
    if (ch === ' ' || ch === '\r') return ch === '\r' ? '\n' : ' ';
    // Preserve regular spaces; drop Cc/Cf and exotic invisible chars
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f && !/\p{Cf}/u.test(ch)) return ch;
    return '';
  });
}

export function sanitizeUserFollowUp(input: string): string {
  const cleaned = stripControlChars(input).replace(/\s+/g, ' ').trim();
  return cleaned.slice(0, MAX_FOLLOWUP_CHARS);
}

export function validateFen(fen: string): { ok: true; normalized: string } | { ok: false; error: string } {
  if (typeof fen !== 'string') return { ok: false, error: 'FEN must be a string' };
  if (/[\r\n\0]/.test(fen)) return { ok: false, error: 'FEN contains forbidden control characters' };
  if (utf8ByteLength(fen) > MAX_FEN_BYTES) return { ok: false, error: 'FEN exceeds 128 bytes' };

  const normalized = fen.trim().replace(/\s+/g, ' ');
  const parts = normalized.split(' ');
  if (parts.length !== 6) return { ok: false, error: 'FEN must contain exactly 6 fields' };

  const [placement, turn, castling, ep, halfmove, fullmove] = parts;
  const ranks = placement.split('/');
  if (ranks.length !== 8) return { ok: false, error: 'FEN placement must have 8 ranks' };

  let whiteKings = 0;
  let blackKings = 0;

  for (let r = 0; r < 8; r++) {
    const rankStr = ranks[r];
    let files = 0;
    for (const ch of rankStr) {
      if (ch >= '1' && ch <= '8') {
        files += Number(ch);
      } else if ('PNBRQKpnbrqk'.includes(ch)) {
        files += 1;
        if (ch === 'K') whiteKings++;
        if (ch === 'k') blackKings++;
        if ((r === 0 || r === 7) && (ch === 'P' || ch === 'p')) {
          return { ok: false, error: 'FEN cannot contain pawns on rank 1 or rank 8' };
        }
      } else {
        return { ok: false, error: `Invalid piece character in FEN: ${ch}` };
      }
    }
    if (files !== 8) return { ok: false, error: `FEN rank ${8 - r} does not sum to 8 squares` };
  }

  if (whiteKings !== 1 || blackKings !== 1) {
    return { ok: false, error: `FEN must have exactly 1 king per side (found W:${whiteKings}, B:${blackKings})` };
  }

  if (turn !== 'w' && turn !== 'b') return { ok: false, error: 'Invalid active color' };
  if (!/^(-|K?Q?k?q?)$/.test(castling) || castling === '') {
    return { ok: false, error: 'Invalid castling rights' };
  }
  if (ep !== '-' && !/^[a-h][36]$/.test(ep)) {
    return { ok: false, error: 'Invalid en passant square' };
  }
  if (!/^\d+$/.test(halfmove) || !/^[1-9]\d*$/.test(fullmove)) {
    return { ok: false, error: 'Invalid move clocks' };
  }

  try {
    const chess = new Chess(normalized);
    return { ok: true, normalized: chess.fen() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid FEN position' };
  }
}

export type TerminalState =
  | 'ongoing'
  | 'checkmate'
  | 'stalemate'
  | 'threefold'
  | 'fifty_move'
  | 'insufficient_material';

export function getTerminalState(chess: Chess): TerminalState {
  if (chess.isCheckmate()) return 'checkmate';
  if (chess.isStalemate()) return 'stalemate';
  if (chess.isThreefoldRepetition()) return 'threefold';
  if (chess.isInsufficientMaterial()) return 'insufficient_material';
  if (chess.isDrawByFiftyMoves()) return 'fifty_move';
  return 'ongoing';
}

export interface SanitizedPgnResult {
  movesSan: string[];
  movesUci: string[];
  fens: string[]; // length === movesSan.length + 1 (fens[0] = starting position)
  headers: { white?: string; black?: string };
  strippedPgn: string; // Headers and comments removed — safe for downstream logic
}

export function sanitizePgn(
  raw: string,
): { ok: true; data: SanitizedPgnResult } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: 'PGN must be text' };
  if (utf8ByteLength(raw) > MAX_PGN_BYTES) {
    return { ok: false, error: `PGN exceeds maximum size of ${MAX_PGN_BYTES / 1024} KiB` };
  }

  const cleaned = stripControlChars(raw).trim();
  if (!cleaned) return { ok: false, error: 'PGN is empty' };

  const chess = new Chess();
  try {
    chess.loadPgn(cleaned);
  } catch {
    return { ok: false, error: 'Could not parse PGN moves' };
  }

  const rawHeaders = chess.getHeaders();
  const headers: { white?: string; black?: string } = {};
  if (rawHeaders['White']) headers.white = stripControlChars(rawHeaders['White']).trim().slice(0, 64);
  if (rawHeaders['Black']) headers.black = stripControlChars(rawHeaders['Black']).trim().slice(0, 64);

  chess.removeComments();
  const verbose = chess.history({ verbose: true });
  if (verbose.length === 0) {
    return { ok: false, error: 'PGN contains no moves' };
  }
  if (verbose.length > MAX_PGN_PLIES) {
    return { ok: false, error: `PGN exceeds ${MAX_PGN_PLIES} plies (${verbose.length})` };
  }

  // Reconstruct start FEN (supports custom FEN header games as well as standard start)
  const startFenHeader = rawHeaders['FEN'];
  let replay: Chess;
  if (startFenHeader) {
    const check = validateFen(startFenHeader);
    if (!check.ok) return { ok: false, error: `Invalid PGN FEN header: ${check.error}` };
    try {
      replay = new Chess(check.normalized);
    } catch {
      return { ok: false, error: 'Failed to load PGN FEN header' };
    }
  } else {
    replay = new Chess();
  }

  const fens: string[] = [replay.fen()];
  const movesSan: string[] = [];
  const movesUci: string[] = [];
  const cleanPgnBuilder = new Chess(replay.fen());

  for (const m of verbose) {
    try {
      const applied = replay.move(m.san);
      cleanPgnBuilder.move(m.san);
      movesSan.push(applied.san);
      movesUci.push(`${applied.from}${applied.to}${applied.promotion ?? ''}`);
      fens.push(replay.fen());
    } catch {
      return { ok: false, error: `Failed to replay move: ${m.san}` };
    }
  }

  // Strip all headers for LLM-safe string representation
  const strippedPgn = cleanPgnBuilder.pgn().replace(/^\[[^\]]*\]\s*/gm, '').trim();

  return {
    ok: true,
    data: {
      movesSan,
      movesUci,
      fens,
      headers,
      strippedPgn,
    },
  };
}
