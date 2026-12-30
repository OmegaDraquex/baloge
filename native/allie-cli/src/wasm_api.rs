//! C-ABI WebAssembly entry points for browser/iPhone/iPad PWA Allie 2.2/2.3 inference.
//! Uses an imported `env.opfs_read(offset_lo, offset_hi, dst_ptr, len)` callback so only
//! ~162 MiB of resident weights stay in WASM memory while active MoE experts (~33.75 MiB/move)
//! stream on demand from OPFS.

use std::alloc::{alloc, dealloc, Layout};
use std::cell::RefCell;
use std::time::Duration;

use serde::Deserialize;

use crate::game::Game;
use crate::model::Engine;
use crate::pool::Pool;
use crate::server::Server;
use crate::weights::Store;
use crate::{handle_play, handle_score, Inner};

#[link(wasm_import_module = "env")]
extern "C" {
    /// Synchronously reads `len` bytes from OPFS `model.safetensors` at `(offset_hi << 32) | offset_lo`
    /// into WASM linear memory at `dst`. Returns 0 on success, non-zero on error.
    pub fn opfs_read(offset_lo: u32, offset_hi: u32, dst: *mut u8, len: u32) -> i32;
}

pub fn read_opfs_exact(offset: u64, dst: &mut [u8]) -> Result<(), String> {
    let mut done = 0usize;
    while done < dst.len() {
        let chunk = (dst.len() - done).min(64 * 1024 * 1024);
        let at = offset + done as u64;
        let lo = (at & 0xffff_ffff) as u32;
        let hi = (at >> 32) as u32;
        let rc = unsafe { opfs_read(lo, hi, dst.as_mut_ptr().add(done), chunk as u32) };
        if rc != 0 {
            return Err(format!("opfs_read failed (code {rc}) at offset {at} len {chunk}"));
        }
        done += chunk;
    }
    Ok(())
}

struct WasmState {
    inner: Option<Inner>,
    cached_game: Option<(usize, Game)>,
    last_result: Vec<u8>,
}

thread_local! {
    static STATE: RefCell<WasmState> = const {
        RefCell::new(WasmState {
            inner: None,
            cached_game: None,
            last_result: Vec::new(),
        })
    };
}

fn set_result(json: serde_json::Value) -> i32 {
    let ok = json.get("ok").and_then(|v| v.as_bool()).unwrap_or(false)
        || json.get("ready").and_then(|v| v.as_bool()).unwrap_or(false);
    let bytes = serde_json::to_vec(&json).unwrap_or_default();
    STATE.with(|s| {
        s.borrow_mut().last_result = bytes;
    });
    if ok { 0 } else { 1 }
}

#[no_mangle]
pub extern "C" fn allie_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return std::ptr::null_mut();
    }
    let layout = Layout::from_size_align(len, 16).unwrap();
    unsafe { alloc(layout) }
}

#[no_mangle]
pub extern "C" fn allie_free(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let layout = Layout::from_size_align(len, 16).unwrap();
    unsafe { dealloc(ptr, layout) }
}

#[no_mangle]
pub extern "C" fn allie_result_ptr() -> *const u8 {
    STATE.with(|s| s.borrow().last_result.as_ptr())
}

#[no_mangle]
pub extern "C" fn allie_result_len() -> usize {
    STATE.with(|s| s.borrow().last_result.len())
}

#[no_mangle]
pub extern "C" fn allie_reset() {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        st.cached_game = None;
        st.inner = None;
        st.last_result.clear();
    });
}

#[no_mangle]
pub extern "C" fn allie_init(file_size_lo: u32, file_size_hi: u32) -> i32 {
    let file_size = ((file_size_hi as u64) << 32) | (file_size_lo as u64);
    let pool = Pool::new(1, None, None, 0.0);
    let store = match Store::load_wasm_streaming(file_size) {
        Ok(s) => s,
        Err(e) => return set_result(serde_json::json!({ "ready": false, "error": e })),
    };
    let resident_bytes = store.resident_bytes();
    let streamed_count = store.streamed_tensor_count();
    let engine = match Engine::new(pool, store, None, None, &[]) {
        Ok(e) => e,
        Err(e) => return set_result(serde_json::json!({ "ready": false, "error": e })),
    };
    let config = engine.config.clone();
    let inner = Inner {
        config: config.clone(),
        server: Server::new(engine, 16, Duration::ZERO),
        rule: None,
    };
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        st.cached_game = None;
        st.inner = Some(inner);
    });
    set_result(serde_json::json!({
        "ready": true,
        "modelSha256": config.model_sha256,
        "layers": config.layers,
        "width": config.width,
        "residentBytes": resident_bytes,
        "streamedTensors": streamed_count
    }))
}

#[derive(Deserialize)]
struct PlayReq {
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
    #[serde(default = "default_seed")]
    seed: u64,
    #[serde(rename = "botSide", default)]
    bot_side: Option<String>,
}

fn default_temp() -> f32 {
    1.0
}

fn default_seed() -> u64 {
    0x9e37_79b9_7f4a_7c15
}

#[no_mangle]
pub extern "C" fn allie_play(req_ptr: *const u8, req_len: usize) -> i32 {
    let slice = unsafe { std::slice::from_raw_parts(req_ptr, req_len) };
    let req: PlayReq = match serde_json::from_slice(slice) {
        Ok(r) => r,
        Err(e) => return set_result(serde_json::json!({ "ok": false, "error": format!("bad JSON: {e}") })),
    };

    let res = STATE.with(|s| {
        let mut st = s.borrow_mut();
        let WasmState { inner, cached_game, .. } = &mut *st;
        let Some(inner) = inner.as_ref() else {
            return Err("Allie WASM engine not initialized".to_string());
        };
        handle_play(
            inner,
            cached_game,
            &req.moves,
            req.white_elo,
            req.black_elo,
            req.base_sec,
            req.inc_sec,
            &req.clocks_sec,
            req.temperature,
            req.seed,
            req.bot_side.as_deref(),
        )
    });

    match res {
        Ok((mv, think_sec, wdl)) => set_result(serde_json::json!({
            "ok": true,
            "move": mv,
            "thinkTimeSec": think_sec,
            "wdl": wdl
        })),
        Err(e) => set_result(serde_json::json!({ "ok": false, "error": e })),
    }
}

#[derive(Deserialize)]
struct ScoreReq {
    moves: Vec<String>,
    #[serde(rename = "whiteElo")]
    white_elo: i32,
    #[serde(rename = "blackElo")]
    black_elo: i32,
    candidates: Vec<String>,
    #[serde(rename = "botSide", default)]
    bot_side: Option<String>,
}

#[no_mangle]
pub extern "C" fn allie_score(req_ptr: *const u8, req_len: usize) -> i32 {
    let slice = unsafe { std::slice::from_raw_parts(req_ptr, req_len) };
    let req: ScoreReq = match serde_json::from_slice(slice) {
        Ok(r) => r,
        Err(e) => return set_result(serde_json::json!({ "ok": false, "error": format!("bad JSON: {e}") })),
    };

    let res = STATE.with(|s| {
        let mut st = s.borrow_mut();
        let WasmState { inner, cached_game, .. } = &mut *st;
        let Some(inner) = inner.as_ref() else {
            return Err("Allie WASM engine not initialized".to_string());
        };
        handle_score(
            inner,
            cached_game,
            &req.moves,
            req.white_elo,
            req.black_elo,
            &req.candidates,
            req.bot_side.as_deref(),
        )
    });

    match res {
        Ok(scores) => set_result(serde_json::json!({ "ok": true, "scores": scores })),
        Err(e) => set_result(serde_json::json!({ "ok": false, "error": e })),
    }
}
