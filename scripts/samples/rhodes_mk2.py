"""Build public/samples/rhodes-mk2 from tim.kahn's Fender Rhodes Mark II (CC BY 4.0).

The originals are individual notes on Freesound pack 3957. Freesound gates the
full-quality download behind a login, so this script fetches the public
high-quality preview of each chosen note (the same recording, MP3), trims it,
and encodes Opus/AAC the way the other sets do. jRhodes3 is not used: its
samples are CC BY-NC.

License, read from the sound page itself: "Attribution 4.0" linking to
https://creativecommons.org/licenses/by/4.0/ — "You are free to share (to copy,
distribute and transmit) and to remix (to adapt and modify)".
"""
from __future__ import annotations

import re
import urllib.request

import numpy as np

from common import (
    Manifest,
    Zone,
    clear_set,
    decode,
    download,
    encode_many,
    key_ranges,
    log,
    normalize_set,
    trim,
    write_license,
    CACHE,
    RATE,
)

SET = "rhodes-mk2"
PACK = "https://freesound.org/people/tim.kahn/packs/3957/"
# Notes that exist in the pack (sound id, filename label). Octave 4 is absent
# from the pack; the player pitch-shifts across that gap.
NOTES = [
    (65758, "E1"), (65755, "A1"), (65760, "F1"), (65762, "G1"), (65756, "B1"),
    (65719, "C2"), (65723, "D2"), (65725, "E2"), (65728, "F2"), (65730, "G2"),
    (65715, "A2"), (65716, "B2"),
    (65720, "C3"), (65724, "D3"), (65726, "E3"),
    (65657, "D5"), (65659, "E5"), (65664, "G5"), (65651, "A5"),
    (65654, "C6"), (65660, "E6"),
]


def page(sound_id: int) -> str:
    url = f"https://freesound.org/people/tim.kahn/sounds/{sound_id}/"
    req = urllib.request.Request(url, headers={"User-Agent": "garak-ieum-samples/1.0"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read().decode("utf-8", "ignore")


def preview_url(html: str) -> str:
    found = re.findall(r"https://cdn\.freesound\.org/previews/\d+/\d+_\d+-lq\.mp3", html)
    if not found:
        raise RuntimeError("no preview url")
    return found[0].replace("-lq.mp3", "-hq.mp3")


def label_midi(label: str) -> int:
    """Scientific pitch of the filename. The pack's names sit one octave below the sounding note."""
    names = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
    match = re.match(r"([A-G])(#)?(\d)", label)
    if not match:
        raise ValueError(label)
    pc = names[match.group(1)] + (1 if match.group(2) else 0)
    return (int(match.group(3)) + 1) * 12 + pc


def shift_audio(audio: np.ndarray, semitones: int) -> np.ndarray:
    """Resample so the note sounds `semitones` higher and decays a little faster."""
    ratio = 2.0 ** (semitones / 12.0)
    src = audio[:, 0]
    n = max(8, int(round(len(src) / ratio)))
    y = np.interp(np.linspace(0, len(src) - 1, n), np.arange(len(src)), src).astype(np.float32)
    fade = min(len(y) // 4, int(0.05 * RATE))
    if fade > 1:
        y[:fade] *= np.linspace(0.0, 1.0, fade, dtype=np.float32)
        y[-fade:] *= np.linspace(1.0, 0.0, fade, dtype=np.float32)
    return y.reshape(-1, 1)


def pitch_midi(audio: np.ndarray) -> tuple[int, float]:
    """Nearest MIDI note and the cents error of the measured fundamental."""
    mono = audio[:, 0]
    start = int(0.05 * RATE)
    frame = mono[start:start + int(0.4 * RATE)]
    frame = frame * np.hanning(len(frame))
    spec = np.abs(np.fft.rfft(frame))
    freqs = np.fft.rfftfreq(len(frame), 1 / RATE)
    band = (freqs >= 40) & (freqs <= 1500)
    k = int(np.argmax(spec[band]))
    f = float(freqs[band][k])
    midi = int(round(69 + 12 * np.log2(f / 440)))
    target = 440 * 2 ** ((midi - 69) / 12)
    cents = 1200 * np.log2(f / target)
    return midi, float(cents)


def main() -> None:
    raws: list[tuple[str, int, float, np.ndarray]] = []
    for sound_id, label in NOTES:
        html = page(sound_id)
        if "Attribution 4.0" not in html or "creativecommons.org/licenses/by/4.0" not in html:
            raise SystemExit(f"sound {sound_id} is not CC BY 4.0 on its page")
        url = preview_url(html)
        dest = download(url, CACHE / SET / f"{sound_id}.mp3")
        audio = trim(decode(dest), max_seconds=5.2, fade_out=0.28, end_db=-50, end_hold=0.02)
        if audio.shape[1] > 1:
            audio = audio.mean(axis=1, keepdims=True)
        measured, cents = pitch_midi(audio)
        expected = label_midi(label) + 12
        if abs(measured - expected) > 2:
            log(f"skip {label} id {sound_id}: measured {measured}, filename implies {expected}")
            continue
        log(f"{label} id {sound_id} -> MIDI {measured} ({cents:+.1f} cents) {len(audio)/RATE:.2f}s")
        raws.append((label, measured, cents, audio))
    raws.sort(key=lambda r: r[1])
    chosen = [raws[0]]
    for item in raws[1:]:
        if item[1] - chosen[-1][1] >= 3:
            chosen.append(item)
    if chosen[-1][1] != raws[-1][1]:
        chosen.append(raws[-1])
    # Drop a pick that sits on the same MIDI as another.
    dedup = []
    for item in chosen:
        if dedup and dedup[-1][1] == item[1]:
            continue
        dedup.append(item)
    chosen = dedup
    # The pack has no notes between sounding E4 (64) and D6 (86). Pre-shift the E4
    # recording in 3-semitone steps so playback stays within about ±2 semitones.
    source64 = next((item for item in chosen if item[1] == 64), None)
    if source64 is not None:
        for semi in (3, 6, 9, 12, 15, 18):
            shifted = shift_audio(source64[3], semi)
            chosen.append((f"from64+{semi}", 64 + semi, 0.0, shifted))
        chosen.sort(key=lambda item: item[1])
    roots = [m for _, m, _, _ in chosen]
    spans = key_ranges(roots, lo=21, hi=108)
    clips = {}
    zones = []
    for (label, midi, cents, audio), (lo, hi) in zip(chosen, spans):
        name = f"n{midi}"
        clips[name] = audio
        zones.append(Zone(name, midi, lo, hi, tune=round(cents, 2)))
        log(f"zone {name} ({label}) {lo}-{hi} tune {cents:+.1f}")
    clips = normalize_set(clips)
    clear_set(SET)
    from pathlib import Path
    from common import PUBLIC
    encode_many(clips, PUBLIC / SET, pitched=True, opus_kbps=64)
    attribution = {
        "title": "C_S Fender Rhodes Mark II",
        "author": "tim.kahn",
        "url": PACK,
        "license": "CC BY 4.0",
        "licenseUrl": "https://creativecommons.org/licenses/by/4.0/",
        "changes": (
            "Selected notes about every 3–4 semitones from Freesound pack 3957 "
            "(public high-quality previews; the lossless download requires a Freesound login). "
            "Trimmed to about 5 s with a fade, one velocity layer, pitch-checked. "
            "The missing upper register is the same E4 note resampled up in 3-semitone steps. "
            "Encoded to Opus 64 kbps and AAC 128 kbps."
        ),
    }
    Manifest(
        id=SET, name="Rhodes Mark II", nameKo="로즈 마크 II", kind="pitched", category="keys",
        attribution=attribution, release=0.45, zones=zones,
    ).write()
    write_license(SET, attribution, extra=(
        "Each sound page states “Attribution 4.0” and links to "
        "https://creativecommons.org/licenses/by/4.0/ with the summary "
        "“You are free to share (to copy, distribute and transmit) and to remix "
        "(to adapt and modify)”. Example: https://freesound.org/people/tim.kahn/sounds/65755/\n"
        "The instrument is a Fender Rhodes Mark II 73 Stage Piano, recorded from the harp "
        "through a tube preamp. jRhodes3 was not used (those samples are CC BY-NC)."
    ))
    lines = ["root lo hi tune file"]
    for z in zones:
        lines.append(f"{z.root} {z.lo} {z.hi} {z.tune or 0} {z.file}")
    (PUBLIC / SET / "zones.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    webm = sum(p.stat().st_size for p in (PUBLIC / SET).glob("*.webm"))
    m4a = sum(p.stat().st_size for p in (PUBLIC / SET).glob("*.m4a"))
    log(f"webm {webm/1e6:.2f} MB  m4a {m4a/1e6:.2f} MB  zones {len(zones)}")


if __name__ == "__main__":
    main()
