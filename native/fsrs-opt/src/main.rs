use fsrs::{
    ComputeParametersInput, ComputeParametersVersion, DEFAULT_PARAMETERS, FSRS, FSRSItem,
    compute_parameters,
};
use serde::{Deserialize, Serialize};
use std::io::{self, Read, Write};

#[derive(Deserialize)]
struct InputPayload {
    items: Vec<FSRSItem>,
    #[serde(default)]
    card_ids: Option<Vec<i64>>,
    #[serde(default)]
    current_weights: Option<Vec<f32>>,
    #[serde(default = "default_true")]
    enable_short_term: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Serialize)]
struct OkResponse {
    ok: bool,
    weights: Vec<f32>,
    baseline_log_loss: f32,
    new_log_loss: f32,
    improved: bool,
    item_count: usize,
}

#[derive(Serialize)]
struct ErrResponse {
    ok: bool,
    error: String,
}

fn write_json<T: Serialize>(value: &T) {
    let stdout = io::stdout();
    let mut handle = stdout.lock();
    if let Ok(line) = serde_json::to_string(value) {
        let _ = writeln!(handle, "{line}");
        let _ = handle.flush();
    }
}

fn run() -> Result<OkResponse, String> {
    let mut input_str = String::new();
    io::stdin()
        .read_to_string(&mut input_str)
        .map_err(|e| format!("Failed reading stdin: {e}"))?;

    let payload: InputPayload =
        serde_json::from_str(&input_str).map_err(|e| format!("Invalid JSON input: {e}"))?;

    if payload.items.is_empty() {
        return Err("Empty items array".to_string());
    }

    let item_count = payload.items.len();

    let baseline_params: &[f32] = match payload.current_weights.as_deref() {
        Some(w) if w.len() == 34 && w.iter().all(|v| v.is_finite()) => w,
        _ => &DEFAULT_PARAMETERS,
    };

    let baseline_model = FSRS::new(baseline_params)
        .map_err(|e| format!("Failed to initialize baseline FSRS-7 model: {e}"))?;

    let baseline_eval = baseline_model
        .evaluate(payload.items.clone(), |_| true)
        .map_err(|e| format!("Baseline evaluate failed: {e}"))?;

    let input = ComputeParametersInput {
        train_set: payload.items.clone(),
        card_ids: payload.card_ids,
        progress: None,
        enable_short_term: payload.enable_short_term,
        enable_sched_penalties: false,
        model_version: ComputeParametersVersion::Fsrs7,
        num_relearning_steps: Some(0),
        training_config: None,
    };

    let new_weights =
        compute_parameters(input).map_err(|e| format!("compute_parameters failed: {e}"))?;

    if new_weights.len() != 34 || !new_weights.iter().all(|v| v.is_finite()) {
        return Err(format!(
            "Optimizer returned invalid weight vector (len={})",
            new_weights.len()
        ));
    }

    let new_model = FSRS::new(&new_weights)
        .map_err(|e| format!("Failed to initialize fitted FSRS-7 model: {e}"))?;
    let new_eval = new_model
        .evaluate(payload.items, |_| true)
        .map_err(|e| format!("Fitted evaluate failed: {e}"))?;

    let baseline_ll = baseline_eval.log_loss;
    let new_ll = new_eval.log_loss;
    if !baseline_ll.is_finite() || !new_ll.is_finite() {
        return Err("Non-finite log loss produced".to_string());
    }

    Ok(OkResponse {
        ok: true,
        weights: new_weights,
        baseline_log_loss: baseline_ll,
        new_log_loss: new_ll,
        improved: new_ll < baseline_ll,
        item_count,
    })
}

fn main() {
    match run() {
        Ok(resp) => write_json(&resp),
        Err(msg) => {
            write_json(&ErrResponse {
                ok: false,
                error: msg,
            });
            std::process::exit(1);
        }
    }
}
