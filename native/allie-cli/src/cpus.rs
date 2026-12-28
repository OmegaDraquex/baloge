//! CPU selection: unpinned on Android/non-Linux so EAS schedules performance cores cleanly.

#[allow(dead_code)]
pub fn choose_threads(requested: usize) -> usize {
    let avail = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2);
    if requested > 0 {
        requested.clamp(1, avail)
    } else {
        avail.clamp(1, 4)
    }
}

#[allow(dead_code)]
pub fn choose(n: usize, of: Option<Vec<i32>>) -> Result<(Vec<i32>, Vec<i32>), String> {
    let avail = crate::pool::affinity();
    let ids = of.unwrap_or(avail);
    let count = if n > 0 { n.min(ids.len().max(1)) } else { ids.len().max(1) };
    let picked: Vec<i32> = ids.into_iter().take(count).collect();
    let caches = vec![0; picked.len()];
    Ok((picked, caches))
}
