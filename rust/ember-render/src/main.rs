//! Render Ember-RB706 through `garak_dsp::instruments::Instrument` to a stereo WAV.
//!
//! ```text
//! ember-render --preset phase-ep --out phase-ep.wav
//! ember-render --preset glass-bells --notes 72:0.8:0:2,76:0.7:0.2:2 --sr 48000 --out bells.wav
//! ember-render --midi phrase.mid --preset silk-strings --out strings.wav
//! ember-render --list
//! ```
//!
//! `--notes` is `pitch:velocity:start:duration` in seconds, separated by commas.
//! Preset overrides match `src/devices/vintage/presets.ts`. With no notes and no MIDI, each preset
//! plays a short built-in phrase.

use std::env;
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::Path;
use std::process::ExitCode;

use garak_dsp::instruments::{Instrument, InstrumentEvent, InstrumentKind, event};

struct Note {
    pitch: u32,
    velocity: f32,
    start: f64,
    duration: f64,
}

struct Preset {
    id: &'static str,
    name: &'static str,
    params: &'static [(&'static str, f64)],
    /// Built-in phrase when the caller does not pass notes or MIDI.
    phrase: &'static [(u32, f32, f64, f64)],
}

const PRESETS: &[Preset] = &[
    Preset {
        id: "phase-ep",
        name: "Ember Phase EP",
        params: &[
            ("engine", 0.0),
            ("tone", -0.55),
            ("attack", 0.028),
            ("decay", 22.0),
            ("sustain", 1.0),
            ("phMix", 0.55),
            ("phRate", 1.25),
            ("phDepth", 0.72),
            ("phManual", 1200.0),
            ("phFeedback", 0.66),
            ("phSpread", 158.0),
            ("tremDepth", 0.0),
            ("chorus", 0.0),
        ],
        phrase: &[
            (50, 0.75, 0.0, 3.2),
            (53, 0.7, 0.0, 3.2),
            (57, 0.7, 0.0, 3.2),
            (62, 0.66, 0.0, 3.2),
            (64, 0.62, 0.0, 3.2),
            (65, 0.6, 0.0, 3.2),
        ],
    },
    Preset {
        id: "coastline",
        name: "Coastline EP",
        params: &[
            ("engine", 1.0),
            ("tone", -0.25),
            ("attack", 0.026),
            ("decay", 5.5),
            ("sustain", 0.0),
            ("release", 0.45),
            ("fmRatio", 2.0),
            ("fmIndex", 1.6),
            ("phMix", 0.0),
            ("chorus", 0.0),
            ("tremDepth", 0.0),
            ("drive", 0.05),
        ],
        phrase: &[(52, 0.8, 0.0, 2.4), (55, 0.72, 0.0, 2.4), (59, 0.7, 0.0, 2.4), (64, 0.66, 0.0, 2.4)],
    },
    Preset {
        id: "velvet-keys",
        name: "Velvet Poly Keys",
        params: &[
            ("engine", 2.0),
            ("tone", 0.08),
            ("attack", 0.026),
            ("decay", 1.4),
            ("sustain", 0.42),
            ("release", 0.45),
            ("shape", 0.28),
            ("cutoff", 1680.0),
            ("resonance", 0.16),
            ("envAmount", 0.55),
            ("detune", 0.35),
            ("chorus", 1.0),
            ("chorusMix", 0.55),
            ("phMix", 0.0),
            ("drive", 0.08),
        ],
        phrase: &[(60, 0.82, 0.0, 2.2), (64, 0.74, 0.0, 2.2), (67, 0.7, 0.0, 2.2)],
    },
    Preset {
        id: "glass-bells",
        name: "Glass Bells",
        params: &[
            ("engine", 1.0),
            ("tone", 0.35),
            ("attack", 0.037),
            ("decay", 6.0),
            ("sustain", 0.0),
            ("release", 1.4),
            ("fmRatio", 3.5),
            ("fmIndex", 3.4),
            ("phMix", 0.0),
            ("chorus", 0.0),
            ("tremDepth", 0.0),
            ("drive", 0.0),
        ],
        phrase: &[(72, 0.7, 0.0, 2.6), (76, 0.62, 0.35, 2.2), (79, 0.55, 0.7, 2.0)],
    },
    Preset {
        id: "silk-strings",
        name: "Silk Strings",
        params: &[
            ("engine", 2.0),
            ("tone", 0.18),
            ("attack", 0.055),
            ("decay", 2.5),
            ("sustain", 0.92),
            ("release", 1.4),
            ("shape", 0.08),
            ("cutoff", 2800.0),
            ("resonance", 0.06),
            ("envAmount", 0.12),
            ("detune", 0.7),
            ("chorus", 3.0),
            ("chorusMix", 0.62),
            ("phMix", 0.0),
            ("drive", 0.04),
        ],
        phrase: &[(55, 0.7, 0.0, 3.4), (60, 0.66, 0.0, 3.4), (64, 0.64, 0.0, 3.4), (67, 0.6, 0.0, 3.4)],
    },
    Preset {
        id: "swirl-strings",
        name: "Swirl Strings",
        params: &[
            ("engine", 2.0),
            ("tone", 0.55),
            ("attack", 0.115),
            ("decay", 2.0),
            ("sustain", 0.9),
            ("release", 1.5),
            ("shape", 0.05),
            ("cutoff", 6400.0),
            ("resonance", 0.05),
            ("envAmount", 0.08),
            ("detune", 0.6),
            ("chorus", 2.0),
            ("chorusMix", 0.4),
            ("phMix", 0.5),
            ("phRate", 0.6),
            ("phDepth", 0.62),
            ("phManual", 1600.0),
            ("phFeedback", 0.42),
            ("phSpread", 90.0),
            ("drive", 0.04),
        ],
        phrase: &[(57, 0.68, 0.0, 3.4), (60, 0.66, 0.0, 3.4), (64, 0.64, 0.0, 3.4), (67, 0.6, 0.0, 3.4)],
    },
    Preset {
        id: "dusk-pad",
        name: "Dusk Pad",
        params: &[
            ("engine", 2.0),
            ("tone", -0.1),
            ("attack", 0.15),
            ("decay", 2.4),
            ("sustain", 0.88),
            ("release", 2.2),
            ("shape", 0.22),
            ("cutoff", 1200.0),
            ("resonance", 0.22),
            ("envAmount", 0.28),
            ("detune", 0.75),
            ("chorus", 2.0),
            ("chorusMix", 0.58),
            ("phMix", 0.22),
            ("phRate", 0.28),
            ("phDepth", 0.45),
            ("phManual", 900.0),
            ("phSpread", 50.0),
            ("tremRate", 0.28),
            ("tremDepth", 0.1),
        ],
        phrase: &[(48, 0.7, 0.0, 3.6), (55, 0.64, 0.0, 3.6), (60, 0.62, 0.0, 3.6), (64, 0.58, 0.0, 3.6)],
    },
    Preset {
        id: "haze-pop",
        name: "Haze Pop",
        params: &[
            ("engine", 2.0),
            ("tone", 0.42),
            ("attack", 0.033),
            ("decay", 0.7),
            ("sustain", 0.6),
            ("release", 0.4),
            ("shape", 0.48),
            ("cutoff", 3600.0),
            ("resonance", 0.14),
            ("envAmount", 0.32),
            ("detune", 0.22),
            ("chorus", 1.0),
            ("chorusMix", 0.28),
            ("phMix", 0.0),
            ("tremRate", 4.6),
            ("tremDepth", 0.4),
            ("drive", 0.12),
        ],
        phrase: &[(60, 0.8, 0.0, 1.2), (64, 0.74, 0.5, 1.2), (67, 0.7, 1.0, 1.4)],
    },
    Preset {
        id: "hearth-reed",
        name: "Hearth Reed",
        params: &[
            ("engine", 2.0),
            ("tone", -0.05),
            ("attack", 0.034),
            ("decay", 0.8),
            ("sustain", 0.94),
            ("release", 0.6),
            ("shape", 0.9),
            ("cutoff", 1400.0),
            ("resonance", 0.4),
            ("envAmount", 0.1),
            ("detune", 0.06),
            ("chorus", 0.0),
            ("phMix", 0.0),
            ("tremRate", 0.73),
            ("tremDepth", 0.1),
            ("drive", 0.1),
        ],
        phrase: &[(53, 0.75, 0.0, 3.0), (60, 0.7, 0.0, 3.0), (65, 0.66, 0.0, 3.0)],
    },
    Preset {
        id: "pulse-seq",
        name: "Pulse Seq",
        params: &[
            ("engine", 2.0),
            ("tone", 0.12),
            ("attack", 0.018),
            ("decay", 0.28),
            ("sustain", 0.15),
            ("release", 0.12),
            ("shape", 0.4),
            ("cutoff", 1900.0),
            ("resonance", 0.3),
            ("envAmount", 0.62),
            ("detune", 0.04),
            ("chorus", 0.0),
            ("phMix", 0.0),
            ("drive", 0.16),
            ("dynamics", 0.75),
        ],
        phrase: &[
            (60, 0.85, 0.0, 0.22),
            (64, 0.7, 0.25, 0.2),
            (67, 0.75, 0.5, 0.2),
            (72, 0.8, 0.75, 0.28),
            (67, 0.7, 1.0, 0.2),
            (64, 0.68, 1.25, 0.2),
            (60, 0.8, 1.5, 0.3),
        ],
    },
];

fn main() -> ExitCode {
    match run(env::args().skip(1).collect()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("ember-render: {err}");
            ExitCode::from(1)
        }
    }
}

fn run(args: Vec<String>) -> Result<(), String> {
    if args.iter().any(|a| a == "--list" || a == "-h" || a == "--help") && !args.iter().any(|a| a == "--out")
    {
        println!("presets:");
        for preset in PRESETS {
            println!("  {:<14} {}", preset.id, preset.name);
        }
        println!(
            "ember-render --preset <id> --out <file.wav> [--sr 44100] [--block 128] [--seconds 4] [--notes pitch:vel:start:dur,...] [--midi file.mid] [--set id=value]"
        );
        return Ok(());
    }
    let preset_id = flag(&args, "--preset")?.unwrap_or_else(|| "phase-ep".to_string());
    let preset =
        PRESETS.iter().find(|p| p.id == preset_id).ok_or_else(|| format!("unknown preset {preset_id}"))?;
    let out = flag(&args, "--out")?.ok_or_else(|| "missing --out".to_string())?;
    let sr: f64 =
        flag(&args, "--sr")?.unwrap_or_else(|| "44100".to_string()).parse().map_err(|_| "bad --sr")?;
    let block: usize =
        flag(&args, "--block")?.unwrap_or_else(|| "128".to_string()).parse().map_err(|_| "bad --block")?;
    if block == 0 {
        return Err("block must be > 0".into());
    }
    let mut notes = if let Some(text) = flag(&args, "--notes")? {
        parse_notes(&text)?
    } else if let Some(path) = flag(&args, "--midi")? {
        parse_midi(Path::new(&path))?
    } else {
        preset
            .phrase
            .iter()
            .map(|(p, v, s, d)| Note { pitch: *p, velocity: *v, start: *s, duration: *d })
            .collect()
    };
    let seconds = flag(&args, "--seconds")?
        .map(|s| s.parse::<f64>().map_err(|_| "bad --seconds".to_string()))
        .transpose()?
        .unwrap_or_else(|| notes.iter().map(|n| n.start + n.duration).fold(1.0, f64::max) + 1.2);
    let mut inst = Instrument::new(InstrumentKind::Ember, sr);
    apply_preset(&mut inst, preset)?;
    for set in flags(&args, "--set") {
        let (id, value) = set.split_once('=').ok_or_else(|| format!("bad --set {set}"))?;
        let value: f64 = value.parse().map_err(|_| format!("bad value in --set {set}"))?;
        set_named(&mut inst, id, value)?;
    }
    notes.sort_by(|a, b| a.start.partial_cmp(&b.start).unwrap_or(std::cmp::Ordering::Equal));
    let (left, right) = render(&mut inst, sr, seconds, block, &notes);
    write_wav(Path::new(&out), sr as u32, &left, &right).map_err(|err| err.to_string())?;
    let peak = left.iter().chain(&right).map(|s| s.abs()).fold(0.0f32, f32::max);
    println!("{out}  {:.2}s  {sr:.0} Hz  peak {peak:.3}  {}", seconds, preset.name);
    Ok(())
}

fn flag(args: &[String], name: &str) -> Result<Option<String>, String> {
    let mut found = None;
    let mut i = 0;
    while i < args.len() {
        if args[i] == name {
            let value = args.get(i + 1).cloned().ok_or_else(|| format!("missing value for {name}"))?;
            found = Some(value);
            i += 2;
        } else {
            i += 1;
        }
    }
    Ok(found)
}

fn flags(args: &[String], name: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < args.len() {
        if args.get(i).map(String::as_str) == Some(name) {
            if let Some(value) = args.get(i + 1) {
                out.push(value.clone());
            }
            i += 2;
        } else {
            i += 1;
        }
    }
    out
}

fn apply_preset(inst: &mut Instrument, preset: &Preset) -> Result<(), String> {
    for (id, value) in preset.params {
        set_named(inst, id, *value)?;
    }
    Ok(())
}

fn set_named(inst: &mut Instrument, id: &str, value: f64) -> Result<(), String> {
    let kind = InstrumentKind::Ember;
    let index = kind.param_index(id.as_bytes()).ok_or_else(|| format!("unknown parameter {id}"))?;
    inst.set_param(index, value);
    Ok(())
}

fn parse_notes(text: &str) -> Result<Vec<Note>, String> {
    let mut notes = Vec::new();
    for part in text.split(',').filter(|s| !s.is_empty()) {
        let mut bits = part.split(':');
        let pitch = bits.next().and_then(|s| s.parse().ok()).ok_or_else(|| format!("bad note {part}"))?;
        let velocity = bits.next().and_then(|s| s.parse().ok()).unwrap_or(0.8);
        let start = bits.next().and_then(|s| s.parse().ok()).unwrap_or(0.0);
        let duration = bits.next().and_then(|s| s.parse().ok()).unwrap_or(1.0);
        notes.push(Note { pitch, velocity, start, duration });
    }
    if notes.is_empty() {
        return Err("no notes".into());
    }
    Ok(notes)
}

fn render(
    inst: &mut Instrument,
    sr: f64,
    seconds: f64,
    block: usize,
    notes: &[Note],
) -> (Vec<f32>, Vec<f32>) {
    let frames = (seconds * sr).max(1.0) as usize;
    let mut events = Vec::new();
    for (i, note) in notes.iter().enumerate() {
        let on = (note.start * sr).max(0.0) as u64;
        let off = ((note.start + note.duration) * sr).max(note.start * sr) as u64;
        events.push((on, note_on(note.pitch, note.velocity, i as i32)));
        events.push((off, note_off(note.pitch, i as i32)));
    }
    events.sort_by_key(|(frame, _)| *frame);
    let (mut left, mut right) = (vec![0.0f32; frames], vec![0.0f32; frames]);
    let mut at = 0usize;
    let mut next = 0usize;
    while at < frames {
        let n = block.min(frames - at);
        let mut block_events = Vec::new();
        while next < events.len() && events[next].0 < (at + n) as u64 {
            let (frame, ev) = events[next];
            block_events.push(InstrumentEvent { offset: (frame - at as u64) as u32, ..ev });
            next += 1;
        }
        inst.process(&mut left[at..at + n], &mut right[at..at + n], &block_events);
        at += n;
    }
    (left, right)
}

fn note_on(pitch: u32, velocity: f32, id: i32) -> InstrumentEvent {
    InstrumentEvent { offset: 0, kind: event::NOTE_ON, id, pitch, value: velocity, param: 0 }
}

fn note_off(pitch: u32, id: i32) -> InstrumentEvent {
    InstrumentEvent { offset: 0, kind: event::NOTE_OFF, id, pitch, value: 0.0, param: 0 }
}

fn write_wav(path: &Path, sample_rate: u32, left: &[f32], right: &[f32]) -> io::Result<()> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }
    let frames = left.len().min(right.len());
    let mut file = File::create(path)?;
    let data_bytes = (frames as u32).saturating_mul(4);
    let mut header = Vec::with_capacity(44);
    header.extend_from_slice(b"RIFF");
    header.extend_from_slice(&(36 + data_bytes).to_le_bytes());
    header.extend_from_slice(b"WAVEfmt ");
    header.extend_from_slice(&16u32.to_le_bytes());
    header.extend_from_slice(&1u16.to_le_bytes());
    header.extend_from_slice(&2u16.to_le_bytes());
    header.extend_from_slice(&sample_rate.to_le_bytes());
    header.extend_from_slice(&(sample_rate * 4).to_le_bytes());
    header.extend_from_slice(&4u16.to_le_bytes());
    header.extend_from_slice(&16u16.to_le_bytes());
    header.extend_from_slice(b"data");
    header.extend_from_slice(&data_bytes.to_le_bytes());
    file.write_all(&header)?;
    for i in 0..frames {
        for sample in [left[i], right[i]] {
            let clipped = sample.clamp(-1.0, 1.0);
            let pcm = (clipped * 32767.0) as i16;
            file.write_all(&pcm.to_le_bytes())?;
        }
    }
    Ok(())
}

fn parse_midi(path: &Path) -> Result<Vec<Note>, String> {
    let mut bytes = Vec::new();
    File::open(path).and_then(|mut f| f.read_to_end(&mut bytes)).map_err(|e| e.to_string())?;
    if bytes.len() < 14 || &bytes[..4] != b"MThd" {
        return Err("not a standard MIDI file".into());
    }
    let division = u16::from_be_bytes([bytes[12], bytes[13]]) as u32;
    if division & 0x8000 != 0 || division == 0 {
        return Err("SMPTE MIDI division is not supported".into());
    }
    let mut pos = 14usize;
    let mut tempo = 500_000u32;
    let mut ons: Vec<(u32, f64)> = Vec::new();
    let mut notes = Vec::new();
    while pos + 8 <= bytes.len() {
        if bytes.get(pos..pos + 4) != Some(b"MTrk") {
            break;
        }
        let len =
            u32::from_be_bytes([bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]]) as usize;
        pos += 8;
        let end = pos + len;
        let mut running = 0u8;
        let mut track_tick = 0u64;
        while pos < end && pos < bytes.len() {
            let (delta, next) = vlq(&bytes, pos)?;
            pos = next;
            track_tick += delta as u64;
            let status = if bytes.get(pos).copied().unwrap_or(0) & 0x80 != 0 {
                let s = bytes[pos];
                pos += 1;
                if s < 0xF0 {
                    running = s;
                }
                s
            } else {
                running
            };
            if status == 0xFF {
                let meta = bytes.get(pos).copied().unwrap_or(0);
                pos += 1;
                let (n, next) = vlq(&bytes, pos)?;
                pos = next + n as usize;
                if meta == 0x51 && n == 3 && pos >= 3 {
                    let b = &bytes[pos - 3..pos];
                    tempo = u32::from_be_bytes([0, b[0], b[1], b[2]]);
                }
                continue;
            }
            if status == 0xF0 || status == 0xF7 {
                let (n, next) = vlq(&bytes, pos)?;
                pos = next + n as usize;
                continue;
            }
            let needed = match status & 0xF0 {
                0xC0 | 0xD0 => 1,
                _ => 2,
            };
            if pos + needed > bytes.len() {
                break;
            }
            let d1 = bytes[pos];
            let d2 = if needed == 2 { bytes[pos + 1] } else { 0 };
            pos += needed;
            if status & 0xF0 == 0x90 && d2 > 0 {
                ons.push((d1 as u32, seconds(track_tick, division, tempo)));
            } else if (status & 0xF0 == 0x80 || (status & 0xF0 == 0x90 && d2 == 0))
                && let Some(i) = ons.iter().rposition(|(p, _)| *p == d1 as u32)
            {
                let (_, start) = ons.remove(i);
                let end_s = seconds(track_tick, division, tempo);
                notes.push(Note {
                    pitch: d1 as u32,
                    velocity: 0.8,
                    start,
                    duration: (end_s - start).max(0.02),
                });
            }
        }
        pos = end;
    }
    if notes.is_empty() {
        return Err("MIDI file has no notes".into());
    }
    Ok(notes)
}

fn seconds(tick: u64, division: u32, tempo: u32) -> f64 {
    tick as f64 * tempo as f64 / (division as f64 * 1_000_000.0)
}

fn vlq(bytes: &[u8], mut pos: usize) -> Result<(u32, usize), String> {
    let mut value = 0u32;
    for _ in 0..4 {
        let b = *bytes.get(pos).ok_or("truncated MIDI")?;
        pos += 1;
        value = (value << 7) | u32::from(b & 0x7F);
        if b & 0x80 == 0 {
            return Ok((value, pos));
        }
    }
    Err("bad MIDI variable length".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_preset_is_audible_and_block_independent() {
        for preset in PRESETS {
            let notes: Vec<Note> = preset
                .phrase
                .iter()
                .map(|(p, v, s, d)| Note { pitch: *p, velocity: *v, start: *s, duration: *d })
                .collect();
            let mut a = Instrument::new(InstrumentKind::Ember, 48_000.0);
            let mut b = Instrument::new(InstrumentKind::Ember, 48_000.0);
            apply_preset(&mut a, preset).unwrap();
            apply_preset(&mut b, preset).unwrap();
            let (l1, r1) = render(&mut a, 48_000.0, 0.6, 128, &notes);
            let (l2, r2) = render(&mut b, 48_000.0, 0.6, 97, &notes);
            assert_eq!(l1, l2, "{} block split", preset.id);
            assert_eq!(r1, r2, "{} block split", preset.id);
            let peak = l1.iter().chain(&r1).map(|s| s.abs()).fold(0.0f32, f32::max);
            assert!(peak > 0.01 && peak < 1.5, "{} peak {peak}", preset.id);
            assert!(l1.iter().chain(&r1).all(|s| s.is_finite()), "{}", preset.id);
        }
    }

    #[test]
    fn note_list_parses() {
        let notes = parse_notes("60:0.5:0.25:1.5,64").unwrap();
        assert_eq!(notes.len(), 2);
        assert_eq!(notes[1].pitch, 64);
        assert!((notes[0].duration - 1.5).abs() < 1e-9);
    }
}
