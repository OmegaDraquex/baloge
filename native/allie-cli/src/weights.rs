//! The files of allie.lichess.export (safetensors) and the networks in them. A file's numbers are read as they are into memory of the
//! engine's own, by its threads; the trunk's matrices are used there, the small ones packed.

use std::collections::HashMap;
#[cfg(not(target_arch = "wasm32"))]
use std::fs::File;
#[cfg(not(target_arch = "wasm32"))]
use std::io::Read;
#[cfg(all(not(unix), not(target_arch = "wasm32")))]
use std::io::{Seek, SeekFrom};

use serde::Deserialize;
use serde_json::Value;

use crate::kernels::{widen, Mat, Pack, Rows};
use crate::mem::{Mem, WeightBacking};
#[cfg(not(target_arch = "wasm32"))]
use crate::pool::Pool;

type Res<T> = Result<T, String>;

#[derive(Clone, Copy)]
pub struct StreamedMat {
    pub file_offset: u64,
    pub expert_bytes: usize,
    pub scale_ptr: *const f32,
    pub rows: usize,
    pub cols: usize,
    pub halves: bool,
}

unsafe impl Send for StreamedMat {}
unsafe impl Sync for StreamedMat {}

pub struct Store {
    data: WeightBacking,
    tensors: HashMap<String, (String, Vec<usize>, usize)>,
    /// File-backed streamed MoE expert tensors (name -> (dtype, shape, absolute_file_offset, byte_len))
    streamed: HashMap<String, (String, Vec<usize>, u64, usize)>,
    resident_len: usize,
    pub config: String,
}

#[derive(serde::Serialize)]
pub struct ValidatedHeader {
    pub layers: usize,
    pub width: usize,
    pub experts: usize,
    pub model_sha256: String,
    pub tensors: usize,
    pub size_bytes: u64,
}

impl Store {
    pub fn resident_bytes(&self) -> usize {
        self.resident_len
    }

    pub fn streamed_tensor_count(&self) -> usize {
        self.streamed.len()
    }

    #[cfg(target_arch = "wasm32")]
    pub fn load_wasm_streaming(file_size: u64) -> Res<Store> {
        use crate::wasm_api::read_opfs_exact;
        let mut len_buf = [0u8; 8];
        read_opfs_exact(0, &mut len_buf)?;
        let n = u64::from_le_bytes(len_buf);
        if n == 0 || n > (2 * 1024 * 1024) || n > file_size.saturating_sub(8) {
            return Err("not a valid safetensors file".into());
        }
        let mut head_buf = vec![0u8; n as usize];
        read_opfs_exact(8, &mut head_buf)?;
        let head: HashMap<String, Value> = serde_json::from_slice(&head_buf).map_err(|e| e.to_string())?;
        let start = 8 + n;
        let total_data = (file_size - start) as usize;

        let meta = head.get("__metadata__").ok_or("missing __metadata__")?;
        let config_str = meta["config"].as_str().ok_or("missing __metadata__.config")?.to_string();
        let cfg: Config = serde_json::from_str(&config_str).map_err(|e| format!("bad config: {e}"))?;
        cfg.check()?;

        let is_streamed_expert = |name: &str, dtype: &str| -> bool {
            if dtype != "I8" {
                return false;
            }
            let Some(rest) = name.strip_prefix("blocks.") else { return false };
            let Some((num_s, tail)) = rest.split_once('.') else { return false };
            if tail != "up" && tail != "down" {
                return false;
            }
            num_s.parse::<usize>().is_ok_and(|idx| idx >= cfg.dense)
        };

        // Partition tensors into resident (~161.6 MiB) vs streamed MoE experts (540 MiB)
        let mut resident_list: Vec<(String, String, Vec<usize>, u64, usize)> = Vec::new();
        let mut streamed: HashMap<String, (String, Vec<usize>, u64, usize)> = HashMap::new();
        let mut resident_total = 0usize;

        for (k, v) in head {
            if k == "__metadata__" {
                continue;
            }
            let kind = v["dtype"].as_str().ok_or_else(|| format!("{k}: bad dtype"))?.to_string();
            let shape: Vec<usize> = serde_json::from_value(v["shape"].clone()).map_err(|e| e.to_string())?;
            let [a, z]: [usize; 2] = serde_json::from_value(v["data_offsets"].clone()).map_err(|e| e.to_string())?;
            let width = match &kind[..] {
                "I8" => 1,
                "BF16" => 2,
                "F32" => 4,
                _ => return Err(format!("{k}: unsupported dtype {kind}")),
            };
            if z > total_data || a > z || z - a != width * shape.iter().product::<usize>() {
                return Err(format!("{k}: tensor outside file"));
            }
            let byte_len = z - a;
            let abs_off = start + a as u64;
            if is_streamed_expert(&k, &kind) {
                streamed.insert(k, (kind, shape, abs_off, byte_len));
            } else {
                resident_total = (resident_total + 15) & !15;
                resident_list.push((k, kind, shape, abs_off, byte_len));
                resident_total += byte_len;
            }
        }

        // Read all resident tensors into one contiguous aligned buffer
        let data = Mem::<u8>::new(resident_total, false);
        let mut tensors = HashMap::with_capacity(resident_list.len());
        let mut cursor = 0usize;
        for (k, kind, shape, abs_off, byte_len) in resident_list {
            cursor = (cursor + 15) & !15;
            let dst = unsafe { std::slice::from_raw_parts_mut(data.at(cursor), byte_len) };
            read_opfs_exact(abs_off, dst)?;
            tensors.insert(k, (kind, shape, cursor));
            cursor += byte_len;
        }

        Ok(Store {
            data: WeightBacking::Owned(data),
            tensors,
            streamed,
            resident_len: resident_total,
            config: config_str,
        })
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn validate_header(path: &str) -> Res<ValidatedHeader> {
        let err = |e: &dyn std::fmt::Display| format!("{path}: {e}");
        let mut f = File::open(path).map_err(|e| err(&e))?;
        let size = f.metadata().map_err(|e| err(&e))?.len();
        let mut n = [0u8; 8];
        f.read_exact(&mut n).map_err(|e| err(&e))?;
        let n = u64::from_le_bytes(n);
        if n == 0 || n > (2 * 1024 * 1024) || n > size.saturating_sub(8) {
            return Err(err(&"not a valid safetensors file"));
        }
        let mut head = vec![0u8; n as usize];
        f.read_exact(&mut head).map_err(|e| err(&e))?;
        let head: HashMap<String, Value> = serde_json::from_slice(&head).map_err(|e| err(&e))?;
        let meta = head.get("__metadata__").ok_or_else(|| err(&"missing __metadata__"))?;
        let config_str = meta["config"].as_str().ok_or_else(|| err(&"missing __metadata__.config"))?;
        let config: Config = serde_json::from_str(config_str).map_err(|e| err(&format!("invalid model config: {e}")))?;
        config.check()?;
        if !head.contains_key("lm_head") || !head.contains_key("moves.ask") {
            return Err(err(&"missing model tensors (is this look.safetensors instead of model.safetensors?)"));
        }
        Ok(ValidatedHeader {
            layers: config.layers,
            width: config.width,
            experts: config.experts,
            model_sha256: config.model_sha256,
            tensors: head.len().saturating_sub(1),
            size_bytes: size,
        })
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn load(path: &str, pool: &Pool) -> Res<Store> {
        let err = |e: &dyn std::fmt::Display| format!("{path}: {e}");
        let mut f = File::open(path).map_err(|e| err(&e))?;
        let mut n = [0; 8];
        f.read_exact(&mut n).map_err(|e| err(&e))?;
        let (n, size) = (u64::from_le_bytes(n), f.metadata().map_err(|e| err(&e))?.len());
        if n > size.saturating_sub(8) {
            return Err(err(&"not a safetensors file"));
        }
        let mut head = vec![0; n as usize];
        f.read_exact(&mut head).map_err(|e| err(&e))?;
        let head: HashMap<String, Value> = serde_json::from_slice(&head).map_err(|e| err(&e))?;
        let (start, bytes) = (8 + n, (size - 8 - n) as usize);
        let (mut tensors, mut config) = (HashMap::new(), String::new());
        for (k, v) in head {
            if k == "__metadata__" {
                config = v["config"].as_str().ok_or_else(|| err(&"no config"))?.into();
                continue;
            }
            let bad = || err(&format!("{k}: a tensor outside the file"));
            let kind = v["dtype"].as_str().ok_or_else(bad)?.to_string();
            let shape: Vec<usize> = serde_json::from_value(v["shape"].clone()).map_err(|e| err(&e))?;
            let [a, z]: [usize; 2] = serde_json::from_value(v["data_offsets"].clone()).map_err(|e| err(&e))?;
            let width = match &kind[..] {
                "I8" => 1,
                "BF16" => 2,
                "F32" => 4,
                _ => return Err(err(&format!("{k}: {kind}"))),
            };
            if z > bytes || a > z || z - a != width * shape.iter().product::<usize>() || a % width != 0 {
                return Err(bad());
            }
            tensors.insert(k, (kind, shape, a));
        }

        // Prefer zero-copy read-only file mmap on Unix/Android when tensor base offset is 4-byte aligned.
        #[cfg(unix)]
        if (start as usize).is_multiple_of(4) {
            if let Ok(mapped) = WeightBacking::from_file_mmap(&f, size as usize, start as usize) {
                return Ok(Store { data: mapped, tensors, streamed: HashMap::new(), resident_len: 0, config });
            }
        }

        let data = Mem::<u8>::new(bytes, true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::FileExt;
            const PART: usize = 1 << 22;
            let next = std::sync::atomic::AtomicUsize::new(0);
            let failed = std::sync::atomic::AtomicBool::new(false);
            pool.run(&|_| loop {
                let a = next.fetch_add(PART, std::sync::atomic::Ordering::Relaxed);
                if a >= bytes {
                    break;
                }
                let part = unsafe { std::slice::from_raw_parts_mut(data.at(a), PART.min(bytes - a)) };
                if f.read_exact_at(part, start + a as u64).is_err() {
                    failed.store(true, std::sync::atomic::Ordering::Relaxed);
                }
            });
            if failed.into_inner() {
                return Err(err(&"cannot be read"));
            }
        }
        #[cfg(not(unix))]
        {
            let _ = pool;
            f.seek(SeekFrom::Start(start)).map_err(|e| err(&e))?;
            let slice = unsafe { std::slice::from_raw_parts_mut(data.at(0), bytes) };
            f.read_exact(slice).map_err(|e| err(&e))?;
        }
        Ok(Store { data: WeightBacking::Owned(data), tensors, streamed: HashMap::new(), resident_len: bytes, config })
    }
}

/// The tensors of one network: those of a tail by name, the model's where it has none of its own.
pub struct Names<'a> {
    pub model: &'a Store,
    pub tail: Option<&'a Store>,
}

impl Names<'_> {
    fn find(&self, name: &str) -> Res<(&str, &[usize], *const u8)> {
        let tail = self.tail.and_then(|s| Some((s, s.tensors.get(&format!("tail.{name}"))?)));
        let (s, (kind, shape, at)) = tail.or_else(|| Some((self.model, self.model.tensors.get(name)?))).ok_or(format!("no tensor {name}"))?;
        Ok((kind, shape, s.data.at(*at)))
    }

    /// The numbers of a tensor whose shape must be this one.
    fn get<T>(&self, name: &str, shape: &[usize], kind: &str) -> Res<&[T]> {
        let (k, s, p) = self.find(name)?;
        if k != kind || s != shape {
            return Err(format!("{name}: {k} {s:?}, not {kind} {shape:?}"));
        }
        Ok(unsafe { std::slice::from_raw_parts(p as *const T, shape.iter().product()) })
    }

    pub fn bf16(&self, name: &str, shape: &[usize]) -> Res<&[u16]> {
        self.get(name, shape, "BF16")
    }

    pub fn f32(&self, name: &str, shape: &[usize]) -> Res<&[f32]> {
        self.get(name, shape, "F32")
    }

    pub fn shape_of(&self, name: &str) -> Res<&[usize]> {
        if let Some((_, shape, _, _)) = self.model.streamed.get(name) {
            return Ok(shape);
        }
        Ok(self.find(name)?.1)
    }

    pub fn mat_or_stream(&self, name: &str, shape: &[usize], halves: bool) -> Res<(Mat, Option<StreamedMat>)> {
        if let Some((kind, s, abs_off, byte_len)) = self.model.streamed.get(name) {
            if kind != "I8" || s != shape {
                return Err(format!("{name}: streamed {kind} {s:?}, not I8 {shape:?}"));
            }
            let (cols, rows) = (shape[shape.len() - 1], shape[shape.len() - 2] * if halves { 2 } else { 1 });
            let n_experts = shape[0];
            let expert_bytes = byte_len / n_experts;
            let scale_ptr = self.f32(&format!("{name}.scale"), &shape[..shape.len() - 1])?.as_ptr();
            let dummy = Mat { w: Rows::I8(std::ptr::null(), scale_ptr), rows, cols, halves };
            let sm = StreamedMat { file_offset: *abs_off, expert_bytes, scale_ptr, rows, cols, halves };
            return Ok((dummy, Some(sm)));
        }
        Ok((self.mat(name, shape, halves)?, None))
    }

    /// A matrix or a stack of them, [.., rows, cols], whose first is returned; [2, rows, cols]: of the mirrored halves.
    pub fn mat(&self, name: &str, shape: &[usize], halves: bool) -> Res<Mat> {
        let (cols, rows) = (shape[shape.len() - 1], shape[shape.len() - 2] * if halves { 2 } else { 1 });
        assert!(cols.is_multiple_of(crate::simd::VL), "{name}: rows of {cols}");
        let w = match self.find(name)?.0 {
            "I8" => Rows::I8(self.get(name, shape, "I8")?.as_ptr(), self.f32(&format!("{name}.scale"), &shape[..shape.len() - 1])?.as_ptr()),
            "BF16" => Rows::Bf16(self.bf16(name, shape)?.as_ptr()),
            _ => Rows::F32(self.f32(name, shape)?.as_ptr()),
        };
        Ok(Mat { w, rows, cols, halves })
    }

    fn pack(&self, name: &str, outs: usize, ins: usize) -> Res<Pack> {
        Ok(Pack::new(ins, &[self.bf16(name, &[outs, ins])?]))
    }

    /// Of each of n blocks, those matrices' rows together.
    fn packs(&self, names: &[String], n: usize, outs: usize, ins: usize) -> Res<Vec<Pack>> {
        let of = names.iter().map(|k| self.bf16(k, &[n, outs, ins])).collect::<Res<Vec<_>>>()?;
        Ok((0..n).map(|l| Pack::new(ins, &of.iter().map(|w| &w[l * outs * ins..][..outs * ins]).collect::<Vec<_>>())).collect())
    }
}

#[derive(Deserialize, Clone)]
pub struct Config {
    pub layers: usize,
    pub width: usize,
    pub experts: usize,
    pub topk: usize,
    pub dense: usize,
    pub attn_scale: f32,
    pub value_embed: Vec<Option<usize>>, // a block's, if it has any
    pub residual: Vec<[f32; 3]>,
    pub smear: f32,
    pub backout: f32,
    pub skip: Vec<f32>,
    pub skip_in: Vec<usize>,
    pub skip_out: Vec<usize>,
    pub backout_of: usize,
    pub loops: Vec<usize>,
    pub blocks: usize,
    pub segment: usize,
    pub lags: usize,
    pub head_blocks: usize,
    pub edges: HashMap<String, Vec<[usize; 2]>>,
    pub looks: usize,
    pub seats: usize,
    pub heads: usize,
    pub planes: usize,
    pub head_planes: usize,
    pub rank: usize,
    /// Whether candidate moves read those chosen before.
    #[serde(default)]
    pub choices: bool,
    pub model_sha256: String,
}

impl Config {
    pub fn heads(&self) -> usize {
        self.width / 64
    }

    /// The squares' hand-overs from position to position.
    pub fn taps(&self) -> usize {
        self.loops.len() * self.blocks / self.segment - 1
    }

    /// The rounds of candidate moves that read those chosen before: all but the first.
    pub fn choices(&self) -> usize {
        if self.choices { self.loops.len() } else { 0 }
    }

    fn check(&self) -> Res<()> {
        let ok = self.width.is_multiple_of(128)
            && self.residual.len() == self.layers
            && self.value_embed.len() == self.layers
            && [self.skip.len(), self.skip_in.len(), self.skip_out.len()] == [3; 3]
            && (self.seats, self.heads, self.rank, self.planes) == (4, 2, 64, 32)
            && self.blocks.is_multiple_of(self.segment)
            && self.edges.values().flatten().flatten().all(|&k| k < 7)
            && self.lags <= 8
            && self.topk <= 8;
        ok.then_some(()).ok_or("a config that this engine doesn't know".into())
    }
}

pub struct Experts {
    pub up: Mat, // the first's
    pub down: Mat,
    pub up_stream: Option<StreamedMat>,
    pub down_stream: Option<StreamedMat>,
    pub router: Mat,
    pub shift: Vec<f32>, // router mu: the router reads what is left without mu
    pub bias: Vec<f32>,
}

pub struct Block {
    pub qkv: Mat,
    pub o: Mat,
    pub gate: Vec<u16>,
    pub ve_gate: Vec<u16>, // none without value embeddings
    pub xsa: Vec<f32>,
    pub up: Mat,
    pub down: Mat,
    pub experts: Option<Experts>,
}

pub struct Tap {
    pub into: Pack,
    pub fade: Vec<f32>, // [lags, 32]
    pub out: Pack,
}

/// Blocks of squares.
pub struct Squares {
    pub planes: usize,
    pub read: Mat,
    pub film: Mat,
    pub stem: Pack,
    pub start: Vec<f32>,
    pub near: Vec<Pack>, // inner, near, far
    pub up: Vec<Pack>,
    pub down: Vec<Pack>,
    pub kinds: Vec<[usize; 2]>,
    pub taps: Vec<Tap>,
}

/// What a round's candidate moves ask of the moves chosen before, what those say (keys, values), and what is made of it.
pub struct Choices {
    pub want: Pack,
    pub offer: Pack,
    pub learn: Pack,
}

/// A round of the candidate moves.
pub struct Moves {
    pub choices: Option<Choices>,
    pub film: Mat,
    pub enter: Mat,
    pub ends: Pack,
    pub own: Option<Pack>,
    pub down: Pack,
    pub give: Option<(Pack, Pack)>,
    pub qkv: Pack,
    pub join: Pack,
    pub leave: Option<Mat>,
}

pub struct Loop {
    pub squares: Squares,
    pub squeeze: Pack,
    pub write: Mat,
    pub moves: Moves,
    pub look: Mat,
    pub kv: Pack,
    pub teach: Mat,
}

pub struct Head {
    pub squares: Squares,
    pub out: Pack,
    pub gates: Mat,
    pub moves: Moves,
    pub ask: Mat,
    pub lm_head: Mat,
}

/// The model, or the tail: what of it isn't its own is the same memory.
pub struct Net {
    /// Numbers a token: of a block's hidden layer, at most, and that a thread needs for its share of them.
    pub hidden: usize,
    pub tmp: usize,
    pub blocks: Vec<Block>,
    pub loops: Vec<Loop>,
    pub head: Head,
}

pub const VOCAB: usize = 2432;
pub const PLACES: usize = 2048;

/// The time controls that a file of tables has them for, by its config.
pub fn own(config: &str, model: &str) -> Res<Vec<String>> {
    let of: Value = serde_json::from_str(config).map_err(|e| format!("the tables' config: {e}"))?;
    if of["model_sha256"] != model {
        return Err("tables of another model".into());
    }
    serde_json::from_value(of["tables"].clone()).map_err(|e| format!("the tables' names: {e}"))
}

/// The rows of a header's features, into x and x2, and of the clocks'.
pub struct Tables {
    pub header: [*const u16; 2],
    pub clock: *const u16,
}

impl Tables {
    fn new(w: &Names, of: &str, d: usize) -> Res<Tables> {
        let table = |name: &str, n: usize| Ok::<_, String>(w.bf16(&format!("{of}{name}"), &[n, d])?.as_ptr());
        Ok(Tables { header: [table("header", 456)?, table("header2", 456)?], clock: table("clock", 54)? })
    }
}

/// What comes before the blocks, the model's in every network.
pub struct Input {
    pub embed: Vec<*const u16>, // the tokens' rows: embed, embed2, value_embed.*
    pub tables: Vec<Tables>, // the model's, then those of time controls that have their own
    pub smear: Vec<u16>,
    pub skip: Vec<u16>, // [skips, 16]
    pub first: Pack,
    pub squeeze: Pack,
    pub out: Mat,
    pub meta: *const u16,
    pub coded: Option<*const u16>, // its row 27, of a model that has learned Chess960
    pub cos: *const u16,
    pub sin: *const u16,
}

unsafe impl Send for Input {}
unsafe impl Sync for Input {}

impl Input {
    pub fn new(w: &Names, c: &Config, own: Option<&Store>, names: &[String]) -> Res<Input> {
        let d = c.width;
        let table = |name: &str, n: usize| Ok::<_, String>(w.bf16(name, &[n, d])?.as_ptr());
        let mut embed = vec![table("embed", VOCAB)?, table("embed2", VOCAB)?];
        for j in 0..c.value_embed.iter().flatten().max().map_or(0, |j| j + 1) {
            embed.push(table(&format!("value_embed.{j}"), VOCAB)?);
        }
        let mut skip = Vec::new();
        for j in 0..c.skip.len() {
            skip.extend(w.bf16(&format!("skip.{j}"), &[1, 16])?);
        }
        let mut tables = vec![Tables::new(w, "", d)?];
        for name in names {
            tables.push(Tables::new(&Names { model: own.unwrap(), tail: None }, &format!("{name}."), d)?);
        }
        Ok(Input {
            embed,
            tables,
            smear: w.bf16("smear", &[1, 16])?.into(),
            skip,
            first: w.pack("board.first", 64, 64)?,
            squeeze: w.pack("board.squeeze", 16, 64)?,
            out: w.mat("board.out", &[d, 1024], false)?,
            meta: table("board.meta", 27).or_else(|_| table("board.meta", 28))?,
            coded: table("board.meta", 28).ok().map(|p| unsafe { p.add(27 * d) }),
            cos: w.bf16("cos", &[PLACES, 16])?.as_ptr(),
            sin: w.bf16("sin", &[PLACES, 16])?.as_ptr(),
        })
    }
}

impl Net {
    pub fn new(w: &Names, c: &Config) -> Res<Net> {
        c.check()?;
        let blocks = (0..c.layers).map(|i| block(w, c, i)).collect::<Res<Vec<_>>>()?;
        let units = |b: &Block| (b.up.rows / 2, b.experts.as_ref().map_or(0, |x| x.up.rows / 2));
        let most = |f: &dyn Fn((usize, usize)) -> usize| blocks.iter().map(|b| f(units(b))).max().unwrap();
        if most(&|(_, experts)| experts) > 1024 {
            return Err("experts wider than this engine has room for".into());
        }
        let (hidden, tmp) = (most(&|(own, _)| own), most(&|(own, experts)| (2 * own).max(own + c.topk * experts)).max(8192));
        // a tail's shared units read the same numbers as the model's experts
        if blocks.iter().any(|b| b.experts.as_ref().is_some_and(|x| x.up.int8() != b.up.int8())) {
            return Err("a model and a lookahead of which only one is in int8".into());
        }
        let loops = c.loops.iter().enumerate().map(|(j, i)| one_loop(w, c, j, *i)).collect::<Res<_>>()?;
        let d = c.width / 2;
        let head = Head {
            squares: squares(w, c, "head", c.head_blocks, c.head_planes, c.head_planes, 0)?,
            out: w.pack("head.out", 128, 64)?,
            gates: w.mat("head.gates", &[64, c.width], false)?,
            moves: moves(w, c, "moves.head", false, false)?,
            ask: w.mat("moves.ask", &[64, d], false)?,
            lm_head: w.mat("lm_head", &[VOCAB, c.width], false)?,
        };
        Ok(Net { hidden, tmp, blocks, loops, head })
    }
}

fn block(w: &Names, c: &Config, i: usize) -> Res<Block> {
    let (d, h, b) = (c.width / 2, c.heads(), |k: &str| format!("blocks.{i}.{k}"));
    let dense = i < c.dense;
    let (up, down) = if dense { (b("fc"), b("proj")) } else { (b("shared_up"), b("shared_down")) };
    let hidden = |name: &str| Ok::<_, String>(*w.shape_of(name)?.last().unwrap());
    let experts = || {
        let (n, router, mu) = (hidden(&b("down"))?, w.f32(&b("router"), &[c.experts, d])?, w.f32(&b("mu"), &[d])?);
        let dot = |r: &[f32]| r.iter().zip(mu).map(|(a, b)| *a as f64 * *b as f64).sum::<f64>() as f32;
        let (up, up_stream) = w.mat_or_stream(&b("up"), &[c.experts, 2, 2 * n, d], true)?;
        let (down, down_stream) = w.mat_or_stream(&b("down"), &[c.experts, 2, d, n], true)?;
        Ok::<_, String>(Experts {
            up,
            down,
            up_stream,
            down_stream,
            router: w.mat(&b("router"), &[c.experts, d], false)?,
            shift: router.chunks(d).map(dot).collect(),
            bias: w.f32(&b("bias"), &[c.experts])?.into(),
        })
    };
    Ok(Block {
        qkv: w.mat(&b("qkv"), &[2, 3 * d, d], true)?,
        o: w.mat(&b("o"), &[2, d, d], true)?,
        gate: w.bf16(&b("gate"), &[h, 16])?.into(),
        ve_gate: if c.value_embed[i].is_some() { w.bf16(&b("ve_gate"), &[h, 16])?.into() } else { Vec::new() },
        xsa: widen(&w.bf16("xsa", &[c.layers, h])?[i * h..][..h]),
        up: w.mat(&up, &[2, 2 * hidden(&down)?, d], true)?,
        down: w.mat(&down, &[2, d, hidden(&down)?], true)?,
        experts: if dense { None } else { Some(experts()?) },
    })
}

fn squares(w: &Names, c: &Config, name: &str, n: usize, planes: usize, stem: usize, taps: usize) -> Res<Squares> {
    let (d, k) = (c.width / 2, |k: &str| format!("{name}.{k}"));
    let kinds = c.edges.get(name.trim_start_matches("loops.")).filter(|e| e.len() == n).ok_or(format!("{name}: no edges"))?;
    let tap = |j: usize| {
        let (k, l) = (|k: &str| format!("{name}.taps.{j}.{k}"), c.lags);
        let fade = widen(w.bf16(&k("fade"), &[32, l])?);
        Ok::<_, String>(Tap { into: w.pack(&k("in"), 64, 64)?, fade: (0..32 * l).map(|i| fade[i % 32 * l + i / 32]).collect(), out: w.pack(&k("out"), 64, 64)? })
    };
    Ok(Squares {
        planes,
        read: w.mat(&k("read"), &[2, 32 * planes, d], true)?,
        film: w.mat(&k("film"), &[64 * n, d], false)?,
        stem: w.pack(&k("stem"), 64, stem)?,
        start: w.f32(&k("start"), &[64, 64])?.into(),
        near: w.packs(&[k("inner"), k("near"), k("far")], n, 32, 64)?,
        up: w.packs(&[k("up")], n, 64, 128)?,
        down: w.packs(&[k("down")], n, 64, 64)?,
        kinds: kinds.clone(),
        taps: (0..taps).map(tap).collect::<Res<_>>()?,
    })
}

fn moves(w: &Names, c: &Config, name: &str, first: bool, inside: bool) -> Res<Moves> {
    let (d, k) = (c.width / 2, |k: &str| format!("{name}.{k}"));
    let give = || Ok::<_, String>((w.pack(&k("give"), 64, 64)?, w.pack(&k("back"), 64, 32)?));
    let choices = || Ok::<_, String>(Choices { want: w.pack(&k("choices.want"), 64, 64)?, offer: w.pack(&k("choices.offer"), 128, 64)?, learn: w.pack(&k("choices.learn"), 64, 64)? });
    Ok(Moves {
        choices: if c.choices && !first { Some(choices()?) } else { None },
        film: w.mat(&k("film"), &[64, d], false)?,
        enter: w.mat(&k("enter"), &[256, d], false)?,
        ends: w.pack(&k("ends"), 64, 128)?,
        own: if first { None } else { Some(w.pack(&k("own"), 64, 64)?) },
        down: w.pack(&k("down"), 64, 64)?,
        give: if inside { Some(give()?) } else { None },
        qkv: w.pack(&k("qkv"), 192, 64)?,
        join: w.pack(&k("join"), 64, 64)?,
        leave: if inside { Some(w.mat(&k("leave"), &[d, 256], false)?) } else { None },
    })
}

/// Loop j, before block i.
fn one_loop(w: &Names, c: &Config, j: usize, i: usize) -> Res<Loop> {
    let (d, planes, taps) = (c.width / 2, c.planes, c.blocks / c.segment);
    let stem = if j == 0 { 16 + 13 + planes } else { planes };
    Ok(Loop {
        squares: squares(w, c, &format!("loops.{i}"), c.blocks, planes, stem, if j == 0 { taps - 1 } else { taps })?,
        squeeze: w.pack(&format!("loops.{i}.squeeze"), 32, 64)?,
        write: w.mat(&format!("loops.{i}.write"), &[2, d, 32 * planes], true)?,
        moves: moves(w, c, &format!("moves.{i}"), j == 0, true)?,
        look: w.mat(&format!("looks.{i}.look"), &[64 * c.looks, d], false)?,
        kv: w.pack(&format!("looks.{i}.kv"), 128, 64)?,
        teach: w.mat(&format!("looks.{i}.teach"), &[d, 64 * c.looks], false)?,
    })
}
