"""Synthesizes classic wooden chess move/capture sounds and BDonk's Cmaj7 Shepard arpeggio (48 kHz mono 16-bit PCM WAV)."""
import math
import os
import struct
import wave

SAMPLE_RATE = 48000
ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT_DIR, "public", "sfx")
os.makedirs(OUT_DIR, exist_ok=True)


def apply_fade_out(buf: list[float], fade_sec: float) -> list[float]:
    n = len(buf)
    fade_n = min(n, max(1, int(SAMPLE_RATE * fade_sec)))
    if fade_n <= 1:
        return buf
    out = list(buf)
    start = n - fade_n
    denom = fade_n - 1
    for i in range(fade_n):
        frac = i / denom
        gain = 0.5 * (1.0 + math.cos(math.pi * frac))
        out[start + i] *= gain
    out[-1] = 0.0
    return out


def one_pole_lowpass(buf: list[float], cutoff_hz: float) -> list[float]:
    rc = 1.0 / (2.0 * math.pi * cutoff_hz)
    dt = 1.0 / SAMPLE_RATE
    alpha = dt / (rc + dt)
    y = 0.0
    out = [0.0] * len(buf)
    for i, x in enumerate(buf):
        y = y + alpha * (x - y)
        out[i] = y
    return out


def normalize_peak(buf: list[float], target_peak: float) -> list[float]:
    peak = max((abs(x) for x in buf), default=0.0)
    if peak > 0.0:
        scale = target_peak / peak
        return [x * scale for x in buf]
    return buf


def add_room_reflection(buf: list[float], delay_ms: float = 52.0, gain: float = 0.16) -> list[float]:
    d1 = int((delay_ms / 1000.0) * SAMPLE_RATE)
    d2 = int(((delay_ms * 1.65) / 1000.0) * SAMPLE_RATE)
    out = [0.0] * (len(buf) + d2)
    for i, x in enumerate(buf):
        out[i] = x
    wet = one_pole_lowpass(buf, 1800.0)
    for i, w in enumerate(wet):
        out[i + d1] += w * gain
        out[i + d2] += w * (gain * 0.45)
    return out


def write_wav(filename: str, samples: list[float]) -> tuple[int, float]:
    peak = max((abs(s) for s in samples), default=0.0)
    frames = bytearray()
    for s in samples:
        clamped = max(-1.0, min(1.0, s))
        frames.extend(struct.pack("<h", int(clamped * 32767)))
    path = os.path.join(OUT_DIR, filename)
    with wave.open(path, "w") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE)
        wf.writeframes(bytes(frames))
    return os.path.getsize(path), peak


# --- BDonk Lo-Fi Rhodes Shepard Arpeggio (bd_blitz.wav = Cmaj7) ---
def synth_rhodes_layer(freq: float, duration: float = 0.72, volume: float = 0.52) -> list[float]:
    n = int(SAMPLE_RATE * duration)
    raw = [0.0] * n
    detune = min(1.6, max(0.35, freq * 0.0042))
    for i in range(n):
        t = i / SAMPLE_RATE
        att = 1.0 - math.exp(-t / 0.008)
        env = att * math.exp(-t * 5.2)
        s1 = math.sin(2.0 * math.pi * (freq - detune) * t)
        s2 = math.sin(2.0 * math.pi * (freq + detune) * t)
        tine = 0.22 * math.sin(2.0 * math.pi * (freq * 2.0) * t) * math.exp(-t * 16.0)
        bell = 0.05 * math.sin(2.0 * math.pi * (freq * 4.0) * t) * math.exp(-t * 38.0)
        raw[i] = volume * env * (0.5 * (s1 + s2) + tine + bell)
    return apply_fade_out(raw, min(0.20, duration * 0.30))


def synth_shepard_note(freq: float, duration: float = 0.72, volume: float = 0.52) -> list[float]:
    center_hz = 261.63
    sigma_oct = 0.85
    n = int(SAMPLE_RATE * duration)
    acc = [0.0] * n
    weights: list[tuple[float, float]] = []
    total_w = 0.0
    for oct_shift in (-2, -1, 0, 1, 2):
        f = freq * (2.0 ** oct_shift)
        if f < 55.0 or f > 2200.0:
            continue
        d_oct = math.log2(f / center_hz)
        w = math.exp(-0.5 * (d_oct / sigma_oct) ** 2)
        weights.append((f, w))
        total_w += w
    for f, w in weights:
        part = synth_rhodes_layer(f, duration, (volume * w) / (total_w or 1.0))
        for i in range(n):
            acc[i] += part[i]
    with_room = add_room_reflection(acc, 52.0, 0.16)
    filtered = apply_fade_out(one_pole_lowpass(with_room, 3000.0), 0.14)
    return normalize_peak(filtered, 0.56)


def synth_blitz_arpeggio() -> list[float]:
    # Warm Shepard Cmaj7 arpeggio: C4 -> E4 -> G4 -> B4 (80ms step)
    freqs = [261.63, 329.63, 392.00, 493.88]
    note_dur = 0.78
    step_sec = 0.080
    tail_sec = 0.80
    mix_gain = 0.72
    notes = [synth_shepard_note(f, duration=note_dur, volume=0.52) for f in freqs]
    starts = [int(idx * step_sec * SAMPLE_RATE) for idx in range(len(freqs))]
    total = max(
        int(SAMPLE_RATE * (step_sec * (len(freqs) - 1) + tail_sec)),
        max(s + len(note) for s, note in zip(starts, notes)),
    )
    buf = [0.0] * total
    for start, note in zip(starts, notes):
        end = min(total, start + len(note))
        for i in range(start, end):
            buf[i] += note[i - start] * mix_gain
    return normalize_peak(apply_fade_out(buf, 0.16), 0.62)


# --- Classic Wooden Chess Piece Clack ---
def synth_wood_move(
    duration: float = 0.075,
    start_hz: float = 340.0,
    end_hz: float = 145.0,
    knock_hz: float = 760.0,
    cutoff_hz: float = 1900.0,
    peak: float = 0.68,
) -> list[float]:
    n = int(SAMPLE_RATE * duration)
    out = [0.0] * n
    phase = 0.0
    # Deterministic lightweight LCG noise for crisp wood-on-felt impact transient
    seed = 123456789
    for i in range(n):
        t = i / SAMPLE_RATE
        seed = (1103515245 * seed + 12345) & 0x7FFFFFFF
        noise = (seed / 0x3FFFFFFF) - 1.0
        f = start_hz - (start_hz - end_hz) * ((t / duration) ** 0.55)
        phase += (2.0 * math.pi * f) / SAMPLE_RATE
        att = min(1.0, t / 0.0015)
        body = math.sin(phase) * math.exp(-t * 52.0)
        knock = 0.42 * math.sin(2.0 * math.pi * knock_hz * t) * math.exp(-t * 110.0)
        click = 0.35 * noise * math.exp(-t * 240.0)
        out[i] = att * (body + knock + click)
    filtered = apply_fade_out(one_pole_lowpass(out, cutoff_hz), 0.018)
    return normalize_peak(filtered, peak)


def synth_wood_capture() -> list[float]:
    # Classic two-stage wooden capture clack (piece contact + board settle)
    hit1 = synth_wood_move(
        duration=0.065,
        start_hz=440.0,
        end_hz=175.0,
        knock_hz=980.0,
        cutoff_hz=2500.0,
        peak=0.72,
    )
    hit2 = synth_wood_move(
        duration=0.080,
        start_hz=300.0,
        end_hz=120.0,
        knock_hz=620.0,
        cutoff_hz=1700.0,
        peak=0.76,
    )
    offset = int(0.014 * SAMPLE_RATE)
    total = max(len(hit1), offset + len(hit2))
    buf = [0.0] * total
    for i, x in enumerate(hit1):
        buf[i] += x * 0.72
    for i, x in enumerate(hit2):
        buf[offset + i] += x * 0.88
    return normalize_peak(apply_fade_out(buf, 0.022), 0.76)


def synth_wood_miss() -> list[float]:
    # Calm, muted low-wood thud (non-punitive wrong-move feedback)
    n = int(SAMPLE_RATE * 0.115)
    out = [0.0] * n
    phase = 0.0
    seed = 987654321
    for i in range(n):
        t = i / SAMPLE_RATE
        seed = (1103515245 * seed + 12345) & 0x7FFFFFFF
        noise = (seed / 0x3FFFFFFF) - 1.0
        f = 185.0 - (185.0 - 92.0) * ((t / 0.115) ** 0.6)
        phase += (2.0 * math.pi * f) / SAMPLE_RATE
        att = min(1.0, t / 0.004)
        body = math.sin(phase) * math.exp(-t * 28.0)
        knock = 0.25 * math.sin(2.0 * math.pi * 320.0 * t) * math.exp(-t * 75.0)
        felt = 0.14 * noise * math.exp(-t * 160.0)
        out[i] = att * (body + knock + felt)
    filtered = apply_fade_out(one_pole_lowpass(out, 680.0), 0.030)
    return normalize_peak(filtered, 0.56)


def main() -> None:
    assets = [
        ("move.wav", synth_wood_move()),
        ("capture.wav", synth_wood_capture()),
        ("miss.wav", synth_wood_miss()),
        ("solved.wav", synth_blitz_arpeggio()),
    ]
    for name, samples in assets:
        size, pk = write_wav(name, samples)
        dur = len(samples) / SAMPLE_RATE
        print(f"Wrote public/sfx/{name}: {size} bytes, {dur:.3f}s, peak={pk:.3f}, last={samples[-1]:.5f}")


if __name__ == "__main__":
    main()
