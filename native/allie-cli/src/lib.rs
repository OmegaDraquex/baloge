//! Shared Allie 2.2/2.3 inference core for native Android/desktop CLI and browser WASM SIMD128.

pub mod board;
pub mod chess;
pub mod cpus;
pub mod game;
pub mod kernels;
pub mod mem;
pub mod model;
pub mod pool;
pub mod reader;
pub mod server;
pub mod simd;
pub mod tokens;
pub mod weights;
pub mod word;

#[cfg(target_arch = "wasm32")]
pub mod wasm_api;

use crate::chess::{vocab, Position, HEADER, START};
use crate::game::Game;
use crate::server::Server;
use crate::tokens::{build_header, clock_features, normalize_bot_elo, sample_legal_move, sample_think_time, Rng};
use crate::weights::Config;
use crate::word::Rule;

pub struct Inner {
    pub config: Config,
    pub server: Server,
    pub rule: Option<Rule>,
}

pub fn infer_form(base_sec: Option<i32>, inc_sec: Option<i32>) -> usize {
    let Some(b) = base_sec else {
        return 2; // rapid default for untimed
    };
    let est = b + 40 * inc_sec.unwrap_or(0);
    if est < 180 {
        0 // bullet
    } else if est < 480 {
        1 // blitz
    } else if est < 1500 {
        2 // rapid
    } else {
        3 // classical
    }
}

#[allow(clippy::too_many_arguments)]
pub fn handle_play(
    inner: &Inner,
    cached_game: &mut Option<(usize, Game)>,
    moves: &[String],
    white_elo: i32,
    black_elo: i32,
    base_sec: Option<i32>,
    inc_sec: Option<i32>,
    clocks_sec: &[Option<f32>],
    temperature: f32,
    seed: u64,
    bot_side: Option<&str>,
) -> Result<(String, f32, [f32; 3]), String> {
    let v = vocab();
    let mut pos = Position::default();
    let mut move_tokens = Vec::with_capacity(moves.len());
    for uci in moves {
        let tok = v.uci_to_token(uci)?;
        pos.push_token(tok).map_err(|e| format!("{uci}: {e}"))?;
        move_tokens.push(tok);
    }
    let legal = pos.legal_move_indices();
    if legal.is_empty() {
        return Err("position has no legal moves".into());
    }

    let w_elo = if bot_side == Some("w") { normalize_bot_elo(white_elo) } else { white_elo.clamp(400, 9999) };
    let b_elo = if bot_side == Some("b") { normalize_bot_elo(black_elo) } else { black_elo.clamp(400, 9999) };
    let hdr = build_header(base_sec, inc_sec, w_elo, b_elo);
    let form = infer_form(base_sec, inc_sec);

    let total_tokens = HEADER + move_tokens.len();
    let mut now = Vec::with_capacity(total_tokens);
    for (p, &tok) in hdr.iter().enumerate() {
        let feats = if p == HEADER - 1 {
            clock_features(0, base_sec, inc_sec, clocks_sec)
        } else {
            [-1.0, -1.0, -1.0]
        };
        now.push((tok, feats));
    }
    for (m_idx, &tok) in move_tokens.iter().enumerate() {
        let feats = clock_features(m_idx + 1, base_sec, inc_sec, clocks_sec);
        now.push((tok, feats));
    }

    let need_new = cached_game.as_ref().is_none_or(|(f, _)| *f != form);
    if need_new {
        *cached_game = Some((form, Game::new(inner, form, 0, START)));
    }
    let (_, g) = cached_game.as_mut().unwrap();
    g.read(inner, now)?;
    let said = g.said(inner);

    let mut rng = Rng::new(seed);
    let chosen = sample_legal_move(&said.lp, &legal, temperature, &mut rng)?;

    let ply = moves.len();
    let mover_clock = if base_sec.is_some() {
        if ply < 2 {
            base_sec.map(|b| b as f32)
        } else {
            clocks_sec.get(ply - 2).and_then(|v| *v).or_else(|| base_sec.map(|b| b as f32))
        }
    } else {
        None
    };
    let think_sec = sample_think_time(&said.time, ply, mover_clock, inc_sec, &mut rng);
    let wdl = [
        said.wdl.first().copied().unwrap_or(0.33),
        said.wdl.get(1).copied().unwrap_or(0.34),
        said.wdl.get(2).copied().unwrap_or(0.33),
    ];

    Ok((chosen.to_string(), think_sec, wdl))
}

/// Score a set of candidate UCI moves using Allie's human log-probabilities `said.lp`
/// at the given ratings (untimed / rapid default, sharing the same incremental KV cache).
pub fn handle_score(
    inner: &Inner,
    cached_game: &mut Option<(usize, Game)>,
    moves: &[String],
    white_elo: i32,
    black_elo: i32,
    candidates: &[String],
    bot_side: Option<&str>,
) -> Result<std::collections::HashMap<String, f32>, String> {
    let v = vocab();
    let mut pos = Position::default();
    let mut move_tokens = Vec::with_capacity(moves.len());
    for uci in moves {
        let tok = v.uci_to_token(uci)?;
        pos.push_token(tok).map_err(|e| format!("{uci}: {e}"))?;
        move_tokens.push(tok);
    }
    let legal = pos.legal_move_indices();
    if legal.is_empty() {
        return Err("position has no legal moves".into());
    }

    let w_elo = if bot_side == Some("w") { normalize_bot_elo(white_elo) } else { white_elo.clamp(400, 9999) };
    let b_elo = if bot_side == Some("b") { normalize_bot_elo(black_elo) } else { black_elo.clamp(400, 9999) };
    let hdr = build_header(None, None, w_elo, b_elo);
    let form = infer_form(None, None);

    let mut now = Vec::with_capacity(HEADER + move_tokens.len());
    for &tok in hdr.iter() {
        now.push((tok, [-1.0, -1.0, -1.0]));
    }
    for &tok in move_tokens.iter() {
        now.push((tok, [-1.0, -1.0, -1.0]));
    }

    let need_new = cached_game.as_ref().is_none_or(|(f, _)| *f != form);
    if need_new {
        *cached_game = Some((form, Game::new(inner, form, 0, START)));
    }
    let (_, g) = cached_game.as_mut().unwrap();
    g.read(inner, now)?;
    let said = g.said(inner);

    let mut out = std::collections::HashMap::with_capacity(candidates.len());
    for cand in candidates {
        if let Some((idx, _)) = legal.iter().find(|(_, u)| *u == cand.as_str()) {
            if let Some(&lp) = said.lp.get(*idx) {
                if lp.is_finite() {
                    out.insert(cand.clone(), lp);
                }
            }
        }
    }
    Ok(out)
}
