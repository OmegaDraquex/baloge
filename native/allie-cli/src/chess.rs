//! Pure-Rust chess rules (shakmaty), Allie's move vocabulary, and 68-byte board state.
//! Ported from y0mingzhang/allie/rust/allie-fast/src/chess.rs (MIT) without PyO3/NumPy.

use std::sync::OnceLock;

use shakmaty::{Chess, File, Move, Position as _, Role, Square};

pub const MOVE_START: i64 = 378;
pub const HEADER: usize = 11;

pub const START: [u8; 68] = {
    let mut b = [0u8; 68];
    let back = [4u8, 2, 3, 5, 6, 3, 2, 4];
    let mut f = 0;
    while f < 8 {
        b[f] = back[f];
        b[8 + f] = 1;
        b[48 + f] = 7;
        b[56 + f] = back[f] + 6;
        f += 1;
    }
    b[64] = 1;
    b[65] = 15;
    b[67] = 1;
    b
};

pub const KING_TAKES_ROOK: u8 = 16;

pub fn rooks(men: &[u8]) -> [usize; 4] {
    let mut out = [7, 0, 63, 56];
    for (i, (row, king, rook)) in [(0, 6, 4), (56, 12, 10)].into_iter().enumerate() {
        let men = &men[row..row + 8];
        if let Some(k) = men.iter().position(|&m| m == king) {
            if let Some(f) = (k..8).rev().find(|&f| men[f] == rook) {
                out[2 * i] = row + f;
            }
            if let Some(f) = (0..k).find(|&f| men[f] == rook) {
                out[2 * i + 1] = row + f;
            }
        }
    }
    out
}

fn homes(b: &[u8; 68]) -> ([usize; 4], bool) {
    if b[65] & KING_TAKES_ROOK > 0 { (rooks(b), true) } else { ([7, 0, 63, 56], false) }
}

fn takes(b: &[u8; 68], fr: usize, to: usize) -> bool {
    let (home, coded) = homes(b);
    let (white, side) = (b[64] != 0, 2 * (b[64] == 0) as usize + (to < fr) as usize);
    coded && b[fr] == if white { 6 } else { 12 } && b[to] == b[fr] - 2 && b[65] >> side & 1 > 0 && home[side] == to
}

pub struct Vocab {
    pub uci: Vec<String>,
    pub table: Vec<[u8; 3]>,
    index: Vec<i16>,
}

impl Vocab {
    fn build() -> Vocab {
        let name = |s: usize| format!("{}{}", (b'a' + (s % 8) as u8) as char, s / 8 + 1);
        let mut uci = Vec::new();
        for a in 0..64usize {
            for b in 0..64 {
                let (df, dr) = ((a % 8).abs_diff(b % 8), (a / 8).abs_diff(b / 8));
                if a != b && (df == 0 || dr == 0 || df == dr || df.min(dr) == 1 && df.max(dr) == 2) {
                    uci.push(name(a) + &name(b));
                }
            }
            if a / 8 == 1 || a / 8 == 6 {
                let last = if a / 8 == 1 { 0 } else { 56 };
                for f in (a % 8).saturating_sub(1)..=(a % 8 + 1).min(7) {
                    uci.extend("bnqr".chars().map(|p| format!("{}{}{p}", name(a), name(last + f))));
                }
            }
        }
        uci.sort();
        let sq = |s: &[u8]| (s[0] - b'a') + (s[1] - b'1') * 8;
        let table: Vec<[u8; 3]> = uci
            .iter()
            .map(|m| {
                let m = m.as_bytes();
                let promo = m.get(4).map_or(0, |&p| b" nbrq".iter().position(|&c| c == p).unwrap() as u8 + 1);
                [sq(&m[0..2]), sq(&m[2..4]), promo]
            })
            .collect();
        let mut index = vec![-1i16; 64 * 64 * 6];
        for (i, &[fr, to, promo]) in table.iter().enumerate() {
            index[Vocab::key(fr, to, promo)] = i as i16;
        }
        Vocab { uci, table, index }
    }

    fn key(fr: u8, to: u8, promo: u8) -> usize {
        (fr as usize * 64 + to as usize) * 6 + promo as usize
    }

    pub fn token(&self, fr: u8, to: u8, promo: u8) -> i64 {
        match self.index[Vocab::key(fr, to, promo)] {
            -1 => -1,
            i => MOVE_START + i as i64,
        }
    }

    pub fn uci_to_token(&self, uci: &str) -> Result<i64, String> {
        let b = uci.as_bytes();
        if b.len() < 4 || b.len() > 5 {
            return Err(format!("invalid UCI move: {uci}"));
        }
        let parse_sq = |f: u8, r: u8| -> Result<u8, String> {
            if !(b'a'..=b'h').contains(&f) || !(b'1'..=b'8').contains(&r) {
                return Err(format!("invalid square in UCI move: {uci}"));
            }
            Ok((f - b'a') + (r - b'1') * 8)
        };
        let fr = parse_sq(b[0], b[1])?;
        let to = parse_sq(b[2], b[3])?;
        let promo = if b.len() == 5 {
            match b[4].to_ascii_lowercase() {
                b'n' => 2,
                b'b' => 3,
                b'r' => 4,
                b'q' => 5,
                _ => return Err(format!("invalid promotion in UCI move: {uci}")),
            }
        } else {
            0
        };
        let tok = self.token(fr, to, promo);
        if tok < 0 {
            Err(format!("move not in vocabulary: {uci}"))
        } else {
            Ok(tok)
        }
    }

    pub fn entry(&self, token: i64) -> Result<[u8; 3], &'static str> {
        usize::try_from(token - MOVE_START)
            .ok()
            .and_then(|i| self.table.get(i).copied())
            .ok_or("not a move token")
    }
}

pub fn vocab() -> &'static Vocab {
    static VOCAB: OnceLock<Vocab> = OnceLock::new();
    VOCAB.get_or_init(Vocab::build)
}

pub fn play(b: &mut [u8; 68], m: usize) -> bool {
    let [fr, to, up] = vocab().table[m].map(|v| v as usize);
    let (white, man, there) = (b[64] != 0, b[fr], b[to]);
    let his = |m: u8| m > 0 && (m <= 6) == white;
    let (pawn, king, far) = (matches!(man, 1 | 7), matches!(man, 6 | 12), fr.abs_diff(to));
    let ((home, coded), takes) = (homes(b), takes(b, fr, to));
    if pawn && there == 0 && fr % 8 != to % 8 {
        b[if white { to.saturating_sub(8) } else { (to + 8).min(63) }] = 0;
    }
    b[fr] = 0;
    b[to] = if up > 0 { up as u8 + if white { 0 } else { 6 } } else { man };
    if takes {
        let (row, short) = (fr & 56, to > fr);
        b[to] = 0;
        b[row + if short { 6 } else { 2 }] = man;
        b[row + if short { 5 } else { 3 }] = there;
    } else if king && !coded && far == 2 {
        let rook = if to > fr { (to + 1).min(63) } else { to.saturating_sub(2) };
        b[(fr + to) / 2] = b[rook];
        b[rook] = 0;
    }
    if king {
        b[65] &= if white { 28 } else { 19 };
    }
    for (i, square) in home.into_iter().enumerate() {
        if fr == square || to == square {
            b[65] &= !(1 << i);
        }
    }
    b[66] = if pawn && far == 16 { (to % 8 + 1) as u8 } else { 0 };
    (b[64], b[67]) = (!white as u8, 1);
    his(man) && (takes || !his(there)) && !matches!(there, 6 | 12)
}

pub fn advance(b: &mut [u8; 68], token: i64) -> Result<(), &'static str> {
    let [fr, to, _] = vocab().entry(token)?.map(|v| v as usize);
    if b[67] != 1 {
        return Err("not inside a game");
    }
    let (white, man, there) = (b[64] != 0, b[fr], b[to]);
    let his = |m: u8| m > 0 && (m <= 6) == white;
    if !his(man) {
        return Err("no piece of the side to move on the from square");
    }
    let takes = takes(b, fr, to);
    if his(there) && !takes {
        return Err("captures an own piece");
    }
    if matches!(man, 1 | 7) && there == 0 && fr % 8 != to % 8 {
        let (ep, victim) = if white { (39 + b[66] as usize, to.wrapping_sub(8)) } else { (15 + b[66] as usize, to + 8) };
        if b[66] == 0 || to != ep || b[victim] != if white { 7 } else { 1 } {
            return Err("no pawn to take en passant");
        }
    }
    if matches!(man, 6 | 12) && fr.abs_diff(to) == 2 && !takes {
        let rook = if to > fr { to + 1 } else { to.wrapping_sub(2) };
        if b.get(rook) != Some(&if white { 4 } else { 10 }) {
            return Err("no rook to castle with");
        }
    }
    play(b, (token - MOVE_START) as usize);
    Ok(())
}

pub fn changed(a: &[u8; 68], b: &[u8; 68]) -> u64 {
    (0..64).fold(0, |m, s| m | ((a[s] != b[s]) as u64) << s)
}

#[derive(Clone, Default)]
pub struct Position {
    pos: Chess,
}

impl Position {
    fn to_move(&self, token: i64) -> Result<Move, &'static str> {
        let [fr, to, promo] = vocab().entry(token)?;
        let (from, to) = (Square::new(fr as u32), Square::new(to as u32));
        let board = self.pos.board();
        let role = board.role_at(from).ok_or("illegal move")?;
        let m = if role == Role::King && from.rank() == to.rank() && from.file().distance(to.file()) == 2 {
            let rook = Square::from_coords(if to > from { File::H } else { File::A }, from.rank());
            Move::Castle { king: from, rook }
        } else if role == Role::Pawn && from.file() != to.file() && board.role_at(to).is_none() {
            Move::EnPassant { from, to }
        } else {
            let promotion = (promo != 0).then(|| Role::ALL[promo as usize - 1]);
            Move::Normal { role, from, capture: board.role_at(to), to, promotion }
        };
        if self.pos.is_legal(&m) {
            Ok(m)
        } else {
            Err("illegal move")
        }
    }

    pub fn push_token(&mut self, token: i64) -> Result<(), &'static str> {
        let m = self.to_move(token)?;
        self.pos.play_unchecked(&m);
        Ok(())
    }

    /// Legal moves as indices into `lp[0..1968]` alongside their UCI strings.
    pub fn legal_move_indices(&self) -> Vec<(usize, &'static str)> {
        let v = vocab();
        let mut out = Vec::with_capacity(48);
        for m in self.pos.legal_moves() {
            let (from, to, promo) = match m {
                Move::Castle { king, rook } => {
                    let file = if rook > king { File::G } else { File::C };
                    (king, Square::from_coords(file, king.rank()), 0)
                }
                Move::Normal { from, to, promotion, .. } => (from, to, promotion.map_or(0, |r| r as u8)),
                Move::EnPassant { from, to } => (from, to, 0),
                Move::Put { .. } => continue,
            };
            let tok = v.token(from as u8, to as u8, promo);
            if tok >= MOVE_START {
                let idx = (tok - MOVE_START) as usize;
                out.push((idx, v.uci[idx].as_str()));
            }
        }
        out
    }
}
