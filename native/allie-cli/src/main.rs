//! Standalone NDJSON stdin/stdout daemon for Allie 2.2/2.3 inference on Android & desktop.

use std::io::{self, BufRead, Write};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use allie_wasm::cpus;
use allie_wasm::game::Game;
use allie_wasm::model::Engine;
use allie_wasm::pool::Pool;
use allie_wasm::server::Server;
use allie_wasm::weights::Store;
use allie_wasm::{handle_play, handle_score, Inner};

#[derive(Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
enum Command {
    Play {
        moves: Vec<String>,
        #[serde(rename = "whiteElo")]
        white_elo: i32,
        #[serde(rename = "blackElo")]
        black_elo: i32,
        #[serde(rename = "baseSec")]
        base_sec: Option<i32>,
        #[serde(rename = "incSec")]
        inc_sec: Option<i32>,
        #[serde(rename = "clocksSec", default)]
        clocks_sec: Vec<Option<f32>>,
        #[serde(default = "default_temp")]
        temperature: f32,
        #[serde(default)]
        seed: Option<u64>,
        #[serde(rename = "botSide", default)]
        bot_side: Option<String>,
    },
    Score {
        moves: Vec<String>,
        #[serde(rename = "whiteElo")]
        white_elo: i32,
        #[serde(rename = "blackElo")]
        black_elo: i32,
        candidates: Vec<String>,
        #[serde(rename = "botSide", default)]
        bot_side: Option<String>,
    },
    Ping,
    Quit,
}

fn default_temp() -> f32 {
    1.0
}

#[derive(Serialize)]
struct PlayResponse {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    r#move: Option<String>,
    #[serde(rename = "thinkTimeSec", skip_serializing_if = "Option::is_none")]
    think_time_sec: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    wdl: Option<[f32; 3]>,
    #[serde(rename = "elapsedMs", skip_serializing_if = "Option::is_none")]
    elapsed_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn write_json<T: Serialize>(out: &mut impl Write, val: &T) {
    if let Ok(line) = serde_json::to_string(val) {
        let _ = writeln!(out, "{line}");
        let _ = out.flush();
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut model_path: Option<String> = None;
    let mut validate_only = false;
    let mut threads: usize = 0;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--model" if i + 1 < args.len() => {
                model_path = Some(args[i + 1].clone());
                i += 2;
            }
            "--validate" => {
                validate_only = true;
                i += 1;
            }
            "--threads" if i + 1 < args.len() => {
                threads = args[i + 1].parse().unwrap_or(0);
                i += 2;
            }
            _ => i += 1,
        }
    }

    let mut stdout = io::BufWriter::new(io::stdout().lock());
    let Some(path) = model_path else {
        write_json(&mut stdout, &serde_json::json!({ "ok": false, "error": "missing --model <path>" }));
        std::process::exit(2);
    };

    if validate_only {
        match Store::validate_header(&path) {
            Ok(meta) => {
                write_json(&mut stdout, &serde_json::json!({ "ok": true, "meta": meta }));
                return;
            }
            Err(e) => {
                write_json(&mut stdout, &serde_json::json!({ "ok": false, "error": e }));
                std::process::exit(1);
            }
        }
    }

    let n_threads = cpus::choose_threads(threads);
    let pool = Pool::new(n_threads, None, None, 0.0005);
    let store = match Store::load(&path, &pool) {
        Ok(s) => s,
        Err(e) => {
            write_json(&mut stdout, &serde_json::json!({ "ready": false, "error": e }));
            std::process::exit(1);
        }
    };
    let engine = match Engine::new(pool, store, None, None, &[]) {
        Ok(e) => e,
        Err(e) => {
            write_json(&mut stdout, &serde_json::json!({ "ready": false, "error": e }));
            std::process::exit(1);
        }
    };
    let config = engine.config.clone();
    let inner = Arc::new(Inner {
        config: config.clone(),
        server: Server::new(engine, 32, Duration::from_micros(200)),
        rule: None,
    });

    write_json(
        &mut stdout,
        &serde_json::json!({
            "ready": true,
            "modelSha256": config.model_sha256,
            "layers": config.layers,
            "width": config.width,
            "threads": n_threads
        }),
    );

    let mut cached_game: Option<(usize, Game)> = None;
    let stdin = io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let cmd: Command = match serde_json::from_str(trimmed) {
            Ok(c) => c,
            Err(e) => {
                write_json(
                    &mut stdout,
                    &PlayResponse {
                        ok: false,
                        r#move: None,
                        think_time_sec: None,
                        wdl: None,
                        elapsed_ms: None,
                        error: Some(format!("invalid command JSON: {e}")),
                    },
                );
                continue;
            }
        };

        match cmd {
            Command::Quit => break,
            Command::Ping => {
                write_json(&mut stdout, &serde_json::json!({ "ok": true, "pong": true }));
            }
            Command::Score {
                moves,
                white_elo,
                black_elo,
                candidates,
                bot_side,
            } => {
                let t0 = Instant::now();
                let res = handle_score(
                    &inner,
                    &mut cached_game,
                    &moves,
                    white_elo,
                    black_elo,
                    &candidates,
                    bot_side.as_deref(),
                );
                let elapsed_ms = t0.elapsed().as_millis() as u64;
                match res {
                    Ok(scores) => write_json(
                        &mut stdout,
                        &serde_json::json!({ "ok": true, "scores": scores, "elapsedMs": elapsed_ms }),
                    ),
                    Err(e) => write_json(
                        &mut stdout,
                        &serde_json::json!({ "ok": false, "error": e, "elapsedMs": elapsed_ms }),
                    ),
                }
            }
            Command::Play {
                moves,
                white_elo,
                black_elo,
                base_sec,
                inc_sec,
                clocks_sec,
                temperature,
                seed,
                bot_side,
            } => {
                let t0 = Instant::now();
                let rng_seed = seed.unwrap_or_else(|| {
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_nanos() as u64)
                        .unwrap_or(42)
                });
                let res = handle_play(
                    &inner,
                    &mut cached_game,
                    &moves,
                    white_elo,
                    black_elo,
                    base_sec,
                    inc_sec,
                    &clocks_sec,
                    temperature,
                    rng_seed,
                    bot_side.as_deref(),
                );
                let elapsed_ms = t0.elapsed().as_millis() as u64;
                match res {
                    Ok((mv, think_sec, wdl)) => write_json(
                        &mut stdout,
                        &PlayResponse {
                            ok: true,
                            r#move: Some(mv),
                            think_time_sec: Some(think_sec),
                            wdl: Some(wdl),
                            elapsed_ms: Some(elapsed_ms),
                            error: None,
                        },
                    ),
                    Err(e) => write_json(
                        &mut stdout,
                        &PlayResponse {
                            ok: false,
                            r#move: None,
                            think_time_sec: None,
                            wdl: None,
                            elapsed_ms: Some(elapsed_ms),
                            error: Some(e),
                        },
                    ),
                }
            }
        }
    }
}
