//! Allie 2.2/2.3 header encoding, clock features, and sampling (ported from tokens.py & behaviour.py, MIT).

use crate::chess::HEADER;

pub const BOS: i64 = 2348;
pub const UNK: i64 = 2349;

/// Base time seconds -> token ID (matches tokens.py SECONDS_ID).
pub fn seconds_id(base_sec: Option<i32>) -> i64 {
    let Some(s) = base_sec else {
        return 192 + 185; // None -> 377
    };
    let idx = match s {
        0 => Some(0),
        15 => Some(1),
        30 => Some(2),
        45 => Some(3),
        60 => Some(4),
        90 => Some(5),
        120..=10800 if s % 60 == 0 => Some(6 + ((s - 120) / 60) as usize),
        _ => None,
    };
    idx.map_or(UNK, |i| 192 + i as i64)
}

/// Increment seconds -> token ID (matches tokens.py INCREMENTS_ID).
pub fn increment_id(inc_sec: Option<i32>) -> i64 {
    match inc_sec {
        None => 191,
        Some(i) if (0..=180).contains(&i) => 10 + i as i64,
        Some(_) => UNK,
    }
}

/// Normalize rating for Allie header (matches engine.py: floor 400, avoid exact 1500 newcomer artifact).
pub fn normalize_bot_elo(elo: i32) -> i32 {
    let e = elo.clamp(400, 9999);
    if e == 1500 { 1501 } else { e }
}

/// Build the 11-token game header: [BOS, base_id, inc_id, w0, w1, w2, w3, b0, b1, b2, b3].
pub fn build_header(base_sec: Option<i32>, inc_sec: Option<i32>, white_elo: i32, black_elo: i32) -> [i64; HEADER] {
    let digits = |e: i32| -> [i64; 4] {
        let clamped = e.clamp(0, 9999);
        [
            ((clamped / 1000) % 10) as i64,
            ((clamped / 100) % 10) as i64,
            ((clamped / 10) % 10) as i64,
            (clamped % 10) as i64,
        ]
    };
    let w = digits(white_elo);
    let b = digits(black_elo);
    [
        BOS,
        seconds_id(base_sec),
        increment_id(inc_sec),
        w[0],
        w[1],
        w[2],
        w[3],
        b[0],
        b[1],
        b[2],
        b[3],
    ]
}

/// Clock features for predicting move k (0-based), matching tokens.py::features.
pub fn clock_features(k: usize, base_sec: Option<i32>, inc_sec: Option<i32>, clocks: &[Option<f32>]) -> [f32; 3] {
    let Some(base) = base_sec else {
        return [-1.0, -1.0, -1.0];
    };
    let c = |j: isize| -> f32 {
        if j < 0 {
            base as f32
        } else {
            clocks
                .get(j as usize)
                .and_then(|v| *v)
                .map(|v| v.max(0.0))
                .unwrap_or(-1.0)
        }
    };
    let ki = k as isize;
    let mover = c(ki - 2);
    let other = c(ki - 1);
    let mut prev = -1.0;
    if k >= 4 {
        let prev_clock = c(ki - 4);
        if prev_clock >= 0.0 && mover >= 0.0 {
            let spent = prev_clock - mover + inc_sec.unwrap_or(0) as f32;
            if spent >= 0.0 {
                prev = spent;
            }
        }
    }
    [mover, other, prev]
}

/// Simple deterministic xorshift64* PRNG for reproducible move & think-time sampling.
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        Self(if seed == 0 { 0x9e37_79b9_7f4a_7c15 } else { seed })
    }

    pub fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    pub fn next_f64(&mut self) -> f64 {
        ((self.next_u64() >> 11) as f64) * (1.0 / ((1u64 << 53) as f64))
    }
}

/// Sample one legal move from `lp[1968]` at `temperature` (0 => argmax).
pub fn sample_legal_move(
    lp: &[f32],
    legal: &[(usize, &'static str)],
    temperature: f32,
    rng: &mut Rng,
) -> Result<&'static str, String> {
    if legal.is_empty() {
        return Err("no legal moves".into());
    }
    if temperature <= 1e-4 {
        let best = legal
            .iter()
            .max_by(|a, b| lp[a.0].total_cmp(&lp[b.0]))
            .unwrap();
        return Ok(best.1);
    }
    let max_lp = legal
        .iter()
        .map(|(idx, _)| lp[*idx])
        .fold(f32::NEG_INFINITY, f32::max);
    let inv_t = 1.0 / (temperature as f64);
    let mut weights = Vec::with_capacity(legal.len());
    let mut total = 0.0f64;
    for (idx, _) in legal {
        let w = (((lp[*idx] - max_lp) as f64) * inv_t).exp();
        weights.push(w);
        total += w;
    }
    if !total.is_finite() || total <= 0.0 {
        return Ok(legal[0].1);
    }
    let mut draw = rng.next_f64() * total;
    for ((_, uci), w) in legal.iter().zip(weights) {
        draw -= w;
        if draw <= 0.0 {
            return Ok(uci);
        }
    }
    Ok(legal.last().unwrap().1)
}

/// Sample think time in seconds from `time_probs[63]`, matching behaviour.py::think.
pub fn sample_think_time(
    time_probs: &[f32],
    ply: usize,
    clock_sec: Option<f32>,
    inc_sec: Option<i32>,
    rng: &mut Rng,
) -> f32 {
    let raw = if ply < 2 {
        0.5 + rng.next_f64() * 1.2
    } else {
        let total: f64 = time_probs.iter().map(|&p| (p.max(0.0)) as f64).sum();
        let mut bin = 0usize;
        if total > 0.0 {
            let mut draw = rng.next_f64() * total;
            for (i, &p) in time_probs.iter().enumerate() {
                draw -= (p.max(0.0)) as f64;
                if draw <= 0.0 {
                    bin = i;
                    break;
                }
            }
        }
        let u = rng.next_f64() - 0.5;
        if bin < 16 {
            (bin as f64 + u).max(0.25)
        } else {
            16.0 * ((bin as f64 - 16.0 + u) / 7.06).exp()
        }
    };
    let mut t = raw as f32;
    if let Some(clock) = clock_sec {
        let reserve = 1.0f32;
        let hard = (clock - reserve).max(0.15);
        let share = 0.14f32 * (clock / 120.0).clamp(0.5, 1.0);
        let cap = (hard * share + inc_sec.unwrap_or(0) as f32).min(hard);
        t = t.min(cap).max(0.25);
    }
    t.clamp(0.25, 12.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chess::vocab;

    #[test]
    fn vocab_has_1968_moves() {
        assert_eq!(vocab().uci.len(), 1968);
        assert!(vocab().uci_to_token("e2e4").is_ok());
        assert!(vocab().uci_to_token("e7e8q").is_ok());
    }

    #[test]
    fn header_encodes_time_and_elo() {
        let h = build_header(Some(600), Some(0), 600, 1501);
        assert_eq!(h[0], BOS);
        assert_eq!(h[1], 192 + 6 + (600 - 120) / 60);
        assert_eq!(h[2], 10);
        assert_eq!(&h[3..7], &[0, 6, 0, 0]);
        assert_eq!(&h[7..11], &[1, 5, 0, 1]);
        assert_eq!(normalize_bot_elo(1500), 1501);
        assert_eq!(normalize_bot_elo(250), 400);
    }

    #[test]
    fn clock_features_match_python() {
        assert_eq!(clock_features(0, None, None, &[]), [-1.0, -1.0, -1.0]);
        assert_eq!(clock_features(0, Some(600), Some(0), &[]), [600.0, 600.0, -1.0]);
        assert_eq!(
            clock_features(4, Some(600), Some(0), &[Some(600.0), Some(600.0), Some(590.0), Some(595.0)]),
            [590.0, 595.0, 10.0]
        );
    }
}
