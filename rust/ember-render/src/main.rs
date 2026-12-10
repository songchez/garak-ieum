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
use std::io::{self, BufWriter, Read, Write};
use std::path::Path;
use std::process::ExitCode;

use garak_dsp::fx::reverb;
use garak_dsp::instruments::ember::EpZone;
use garak_dsp::instruments::{Instrument, InstrumentEvent, InstrumentKind, event};
use garak_dsp::{EffectKind, Fx};

struct Note {
    pitch: u32,
    velocity: f32,
    start: f64,
    duration: f64,
}

/// One timed event. Controllers (including CC64 sustain) share the timeline with notes.
struct ScoreEvent {
    time: f64,
    kind: ScoreKind,
}

enum ScoreKind {
    On {
        pitch: u32,
        velocity: f32,
        id: i32,
    },
    Off {
        pitch: u32,
        id: i32,
    },
    /// `value` is already 0..1, the scale `Instrument` expects.
    Control {
        cc: u32,
        value: f32,
    },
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
            ("engine", 3.0),
            ("tone", 0.5),
            ("attack", 0.028),
            ("decay", 18.0),
            ("sustain", 1.0),
            ("bark", 0.36),
            ("bell", 0.14),
            ("voicing", 0.45),
            ("hammer", 0.22),
            ("tonebar", 0.28),
            ("drive", 0.16),
            ("phMix", 0.55),
            ("phRate", 1.25),
            ("phDepth", 0.66),
            ("phManual", 1200.0),
            ("phFeedback", 0.5),
            ("phSpread", 172.0),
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
            ("engine", 3.0),
            ("tone", 0.62),
            ("attack", 0.02),
            ("decay", 0.85),
            ("sustain", 0.0),
            ("release", 0.28),
            ("phMix", 0.0),
            ("chorus", 1.0),
            ("chorusMix", 0.2),
            ("tremDepth", 0.0),
            ("drive", 0.14),
        ],
        phrase: &[(52, 0.8, 0.0, 2.4), (55, 0.72, 0.0, 2.4), (59, 0.7, 0.0, 2.4), (64, 0.66, 0.0, 2.4)],
    },
    Preset {
        id: "velvet-keys",
        name: "Velvet Poly Keys",
        params: &[
            ("engine", 2.0),
            ("tone", 0.08),
            ("attack", 0.02),
            ("decay", 1.2),
            ("sustain", 0.4),
            ("release", 0.35),
            ("shape", 0.2),
            ("cutoff", 1600.0),
            ("resonance", 0.12),
            ("envAmount", 0.35),
            ("detune", 0.9),
            ("chorus", 3.0),
            ("chorusMix", 1.0),
            ("phMix", 0.28),
            ("phRate", 0.45),
            ("phDepth", 0.4),
            ("phManual", 1400.0),
            ("phFeedback", 0.22),
            ("phSpread", 130.0),
            ("drive", 0.16),
        ],
        phrase: &[(60, 0.82, 0.0, 2.2), (64, 0.74, 0.0, 2.2), (67, 0.7, 0.0, 2.2)],
    },
    Preset {
        id: "glass-bells",
        name: "Glass Bells",
        params: &[
            ("engine", 1.0),
            ("tone", 0.52),
            ("attack", 0.037),
            ("decay", 4.5),
            ("sustain", 0.0),
            ("release", 1.6),
            ("fmRatio", 4.8),
            ("fmIndex", 5.0),
            ("phMix", 0.0),
            ("chorus", 1.0),
            ("chorusMix", 0.18),
            ("tremDepth", 0.0),
            ("drive", 0.06),
        ],
        phrase: &[(72, 0.7, 0.0, 2.6), (76, 0.62, 0.35, 2.2), (79, 0.55, 0.7, 2.0)],
    },
    Preset {
        id: "silk-strings",
        name: "Silk Strings",
        params: &[
            ("engine", 2.0),
            ("tone", 0.32),
            ("attack", 0.08),
            ("decay", 2.2),
            ("sustain", 0.9),
            ("release", 1.5),
            ("shape", 0.05),
            ("cutoff", 4000.0),
            ("resonance", 0.05),
            ("envAmount", 0.1),
            ("detune", 1.0),
            ("chorus", 3.0),
            ("chorusMix", 0.95),
            ("phMix", 0.0),
            ("drive", 0.06),
        ],
        phrase: &[(55, 0.7, 0.0, 3.4), (60, 0.66, 0.0, 3.4), (64, 0.64, 0.0, 3.4), (67, 0.6, 0.0, 3.4)],
    },
    Preset {
        id: "swirl-strings",
        name: "Swirl Strings",
        params: &[
            ("engine", 2.0),
            ("tone", 0.8),
            ("attack", 0.11),
            ("decay", 1.8),
            ("sustain", 0.88),
            ("release", 1.6),
            ("shape", 0.02),
            ("cutoff", 7500.0),
            ("resonance", 0.04),
            ("envAmount", 0.06),
            ("detune", 0.9),
            ("chorus", 3.0),
            ("chorusMix", 0.9),
            ("phMix", 0.62),
            ("phRate", 0.6),
            ("phDepth", 0.7),
            ("phManual", 1800.0),
            ("phFeedback", 0.4),
            ("phSpread", 175.0),
            ("drive", 0.05),
        ],
        phrase: &[(57, 0.68, 0.0, 3.4), (60, 0.66, 0.0, 3.4), (64, 0.64, 0.0, 3.4), (67, 0.6, 0.0, 3.4)],
    },
    Preset {
        id: "dusk-pad",
        name: "Dusk Pad",
        params: &[
            ("engine", 2.0),
            ("tone", 0.2),
            ("attack", 0.12),
            ("decay", 2.2),
            ("sustain", 0.86),
            ("release", 2.4),
            ("shape", 0.18),
            ("cutoff", 2200.0),
            ("resonance", 0.18),
            ("envAmount", 0.22),
            ("detune", 1.0),
            ("chorus", 3.0),
            ("chorusMix", 0.95),
            ("phMix", 0.35),
            ("phRate", 0.28),
            ("phDepth", 0.5),
            ("phManual", 1000.0),
            ("phSpread", 80.0),
            ("tremRate", 0.28),
            ("tremDepth", 0.12),
        ],
        phrase: &[(48, 0.7, 0.0, 3.6), (55, 0.64, 0.0, 3.6), (60, 0.62, 0.0, 3.6), (64, 0.58, 0.0, 3.6)],
    },
    Preset {
        id: "haze-pop",
        name: "Haze Pop",
        params: &[
            ("engine", 2.0),
            ("tone", 0.42),
            ("attack", 0.03),
            ("decay", 0.55),
            ("sustain", 0.55),
            ("release", 0.35),
            ("shape", 0.32),
            ("cutoff", 4000.0),
            ("resonance", 0.12),
            ("envAmount", 0.28),
            ("detune", 0.4),
            ("chorus", 1.0),
            ("chorusMix", 0.65),
            ("phMix", 0.0),
            ("tremRate", 4.6),
            ("tremDepth", 0.55),
            ("drive", 0.16),
        ],
        phrase: &[(60, 0.8, 0.0, 1.2), (64, 0.74, 0.5, 1.2), (67, 0.7, 1.0, 1.4)],
    },
    Preset {
        id: "hearth-reed",
        name: "Hearth Reed",
        params: &[
            ("engine", 2.0),
            ("tone", 0.18),
            ("attack", 0.03),
            ("decay", 0.6),
            ("sustain", 0.92),
            ("release", 0.55),
            ("shape", 0.82),
            ("cutoff", 2200.0),
            ("resonance", 0.3),
            ("envAmount", 0.08),
            ("detune", 0.12),
            ("chorus", 1.0),
            ("chorusMix", 0.4),
            ("phMix", 0.0),
            ("tremRate", 0.73),
            ("tremDepth", 0.18),
            ("drive", 0.14),
        ],
        phrase: &[(53, 0.75, 0.0, 3.0), (60, 0.7, 0.0, 3.0), (65, 0.66, 0.0, 3.0)],
    },
    Preset {
        id: "pulse-seq",
        name: "Pulse Seq",
        params: &[
            ("engine", 2.0),
            ("tone", 0.22),
            ("attack", 0.012),
            ("decay", 0.4),
            ("sustain", 0.22),
            ("release", 0.14),
            ("shape", 0.35),
            ("cutoff", 2100.0),
            ("resonance", 0.24),
            ("envAmount", 0.5),
            ("detune", 0.1),
            ("chorus", 1.0),
            ("chorusMix", 0.28),
            ("phMix", 0.0),
            ("drive", 0.18),
            ("dynamics", 0.8),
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
            "ember-render --preset <id> --out <file.wav> [--sr 44100] [--block 128] [--seconds 4] [--notes ...] [--midi file.mid] [--set id=value] [--wet] [--raw]"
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
    let mut score = if let Some(text) = flag(&args, "--notes")? {
        notes_to_events(&parse_notes(&text)?)
    } else if let Some(path) = flag(&args, "--midi")? {
        parse_midi(Path::new(&path))?
    } else {
        notes_to_events(
            &preset
                .phrase
                .iter()
                .map(|(p, v, s, d)| Note { pitch: *p, velocity: *v, start: *s, duration: *d })
                .collect::<Vec<_>>(),
        )
    };
    score.sort_by(|a, b| a.time.total_cmp(&b.time));
    let end = score.iter().map(|e| e.time).fold(1.0, f64::max);
    let seconds = flag(&args, "--seconds")?
        .map(|s| s.parse::<f64>().map_err(|_| "bad --seconds".to_string()))
        .transpose()?
        .unwrap_or(end + 1.2);
    let mut inst = Instrument::new(InstrumentKind::Ember, sr);
    apply_preset(&mut inst, preset)?;
    for set in flags(&args, "--set") {
        let (id, value) = set.split_once('=').ok_or_else(|| format!("bad --set {set}"))?;
        let value: f64 = value.parse().map_err(|_| format!("bad value in --set {set}"))?;
        set_named(&mut inst, id, value)?;
    }
    let rhodes = if wants_samples(preset) { Some(load_rhodes(sr)?) } else { None };
    if let Some(bank) = &rhodes {
        inst.bind_ep(bank.zones.as_ptr(), bank.zones.len(), bank.pcm.as_ptr());
    }
    let (mut left, mut right) = render(&mut inst, sr, seconds, block, &score);
    let wet = args.iter().any(|a| a == "--wet");
    if wet {
        // Three seconds of silence so the insert reverb (and any delay) can ring after the excerpt.
        let tail = (3.0 * sr) as usize;
        left.resize(left.len() + tail, 0.0);
        right.resize(right.len() + tail, 0.0);
        apply_space(&mut left, &mut right, sr, &space_for(preset.id))?;
    }
    let raw_peak = peak_of(&left, &right);
    let gain = if args.iter().any(|a| a == "--raw") { 1.0 } else { normalize(&mut left, &mut right, 0.89) };
    write_wav(Path::new(&out), sr as u32, &left, &right).map_err(|err| err.to_string())?;
    let out_peak = peak_of(&left, &right);
    println!(
        "{out}  {seconds:.2}s  {sr:.0} Hz  raw {raw_peak:.3}  gain {gain:.2}  peak {out_peak:.3}  {}",
        preset.name
    );
    Ok(())
}

fn wants_samples(preset: &Preset) -> bool {
    preset.params.iter().any(|(id, value)| *id == "engine" && *value >= 2.5)
}

struct RhodesBank {
    zones: Vec<EpZone>,
    pcm: Vec<f32>,
}

/// Decode `public/samples/rhodes-mk2` (Opus) into the bank Ember engine 3 plays.
fn load_rhodes(sr: f64) -> Result<RhodesBank, String> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../public/samples/rhodes-mk2");
    let text = std::fs::read_to_string(dir.join("zones.txt")).map_err(|err| err.to_string())?;
    let mut zones = Vec::new();
    let mut pcm = Vec::new();
    let rate = sr.round() as u32;
    for line in text.lines().skip(1).filter(|l| !l.is_empty()) {
        let mut parts = line.split_whitespace();
        let root = parts.next().ok_or("zone")?.parse::<i16>().map_err(|_| "root".to_string())?;
        let lo = parts.next().ok_or("zone")?.parse::<i16>().map_err(|_| "lo".to_string())?;
        let hi = parts.next().ok_or("zone")?.parse::<i16>().map_err(|_| "hi".to_string())?;
        let tune = parts.next().ok_or("zone")?.parse::<f32>().map_err(|_| "tune".to_string())?;
        let file = parts.next().ok_or("zone")?;
        let samples = ffmpeg_f32(&dir.join(format!("{file}.webm")), rate)?;
        let offset = pcm.len() as u32;
        let frames = samples.len() as u32;
        pcm.extend(samples);
        zones.push(EpZone {
            root,
            lo,
            hi,
            vlo: 0.0,
            vhi: 1.0,
            offset,
            frames,
            rate,
            loop_a: 0,
            loop_b: 0,
            gain: 1.0,
            tune,
        });
    }
    if zones.is_empty() {
        return Err("rhodes-mk2 has no zones".into());
    }
    Ok(RhodesBank { zones, pcm })
}

fn ffmpeg_f32(path: &Path, rate: u32) -> Result<Vec<f32>, String> {
    let output = std::process::Command::new("ffmpeg")
        .args(["-v", "error", "-i"])
        .arg(path)
        .args(["-f", "f32le", "-ac", "1", "-ar", &rate.to_string(), "-"])
        .output()
        .map_err(|err| err.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).into_owned());
    }
    let mut pcm = Vec::with_capacity(output.stdout.len() / 4);
    for chunk in output.stdout.chunks(4) {
        if let Ok(bytes) = chunk.try_into() {
            pcm.push(f32::from_le_bytes(bytes));
        }
    }
    Ok(pcm)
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

fn notes_to_events(notes: &[Note]) -> Vec<ScoreEvent> {
    let mut score = Vec::with_capacity(notes.len() * 2);
    for (i, note) in notes.iter().enumerate() {
        let id = i as i32;
        score.push(ScoreEvent {
            time: note.start,
            kind: ScoreKind::On { pitch: note.pitch, velocity: note.velocity, id },
        });
        score.push(ScoreEvent {
            time: note.start + note.duration,
            kind: ScoreKind::Off { pitch: note.pitch, id },
        });
    }
    score
}

fn render(
    inst: &mut Instrument,
    sr: f64,
    seconds: f64,
    block: usize,
    score: &[ScoreEvent],
) -> (Vec<f32>, Vec<f32>) {
    let frames = (seconds * sr).max(1.0) as usize;
    let mut events: Vec<(u64, InstrumentEvent)> = score
        .iter()
        .map(|e| {
            let frame = (e.time * sr).max(0.0) as u64;
            let ev = match e.kind {
                ScoreKind::On { pitch, velocity, id } => {
                    InstrumentEvent { offset: 0, kind: event::NOTE_ON, id, pitch, value: velocity, param: 0 }
                }
                ScoreKind::Off { pitch, id } => {
                    InstrumentEvent { offset: 0, kind: event::NOTE_OFF, id, pitch, value: 0.0, param: 0 }
                }
                ScoreKind::Control { cc, value } => {
                    InstrumentEvent { offset: 0, kind: event::CONTROLLER, id: -1, pitch: 0, value, param: cc }
                }
            };
            (frame, ev)
        })
        .collect();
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

/// Insert chain matching the DAW: optional delay, then the built-in convolution reverb.
/// Reverb catalog: amount, size, tone Hz, type (0 hall, 1 room, 2 plate, 3 spring), predelay ms, lowcut Hz, dry.
/// The kernel adds `amount * 0.5` of the wet convolution onto `dry` times the input.
struct Space {
    reverb: [f64; 7],
    delay: Option<[f64; 10]>,
    /// threshold dB, ratio, attack ms, release ms, makeup dB.
    comp: Option<[f64; 5]>,
}

fn apply_space(left: &mut [f32], right: &mut [f32], sr: f64, space: &Space) -> Result<(), String> {
    if let Some(comp) = space.comp.as_ref() {
        run_comp(comp, left, right, sr)?;
    }
    if let Some(delay) = space.delay.as_ref() {
        run_delay(delay, left, right, sr)?;
    }
    let kind = space.reverb[3].round().clamp(0.0, 3.0) as usize;
    let ir_len = reverb::ir_len(sr, kind);
    let mut ir_l = vec![0.0f32; ir_len];
    let mut ir_r = vec![0.0f32; ir_len];
    let mut scratch = vec![0.0f32; reverb::ir_scratch_len(sr, kind)];
    if !reverb::generate_ir(sr, kind, space.reverb[1], &mut ir_l, &mut ir_r, &mut scratch) {
        return Err("reverb impulse did not fit".into());
    }
    let mut kernels = vec![0.0f32; reverb::kernel_len(ir_len)];
    if !reverb::prepare_kernels(&ir_l, &ir_r, ir_len, &mut kernels) {
        return Err("reverb kernels did not fit".into());
    }
    let mut storage = vec![0.0f32; Fx::storage_len(EffectKind::Reverb, sr, ir_len)];
    let mut fx = Fx::new(EffectKind::Reverb, sr, 72.0, &space.reverb, &mut storage, &kernels, ir_len)
        .map_err(|_| "reverb init failed".to_string())?;
    fx.process_planar(left, right);
    Ok(())
}

fn run_comp(values: &[f64; 5], left: &mut [f32], right: &mut [f32], sr: f64) -> Result<(), String> {
    let mut storage = vec![0.0f32; Fx::storage_len(EffectKind::Compressor, sr, 0)];
    let mut fx = Fx::new(EffectKind::Compressor, sr, 72.0, values, &mut storage, &[], 0)
        .map_err(|_| "compressor init failed".to_string())?;
    fx.process_planar(left, right);
    Ok(())
}

fn run_delay(values: &[f64; 10], left: &mut [f32], right: &mut [f32], sr: f64) -> Result<(), String> {
    let ir_len = 0usize;
    let mut storage = vec![0.0f32; Fx::storage_len(EffectKind::Delay, sr, ir_len)];
    let mut fx = Fx::new(EffectKind::Delay, sr, 72.0, values, &mut storage, &[], ir_len)
        .map_err(|_| "delay init failed".to_string())?;
    fx.process_planar(left, right);
    Ok(())
}

/// Per-preset insert, the same knobs a DAW device chain would use. Vintage factory presets only
/// store instrument parameters, so the suggested space lives here (and in the report) rather than
/// on the instrument preset itself.
fn space_for(id: &str) -> Space {
    // `dry` sits under 1 so the normalised file actually carries the hall. The convolution IR is
    // scaled to a small RMS, so amount 1 with dry 1 is only a hint of space.
    let rev = |amount, size, tone, kind, pre, low, dry| Space {
        reverb: [amount, size, tone, kind, pre, low, dry],
        delay: None,
        comp: None,
    };
    // Gentle polish: threshold, ratio, attack ms, release ms, makeup dB.
    let glue = [-16.0, 2.2, 8.0, 160.0, 1.2];
    // Delay catalog: amount, time, feedback, tone, lowcut, age, sync, ms, mode, dry.
    let slap = |ms: f64, amount: f64, feedback: f64| {
        Some([amount, 0.5, feedback, 4200.0, 180.0, 0.15, 0.0, ms, 0.0, 1.0])
    };
    match id {
        // Long plate (~3.2 s at size 1). A short plate's early energy is too thin to hear on a solo piano.
        "phase-ep" => {
            let mut s = rev(0.85, 0.85, 7200.0, 2.0, 22.0, 180.0, 0.68);
            s.comp = Some(glue);
            s
        }
        "coastline" => {
            let mut s = rev(0.42, 0.4, 9000.0, 2.0, 14.0, 200.0, 0.88);
            s.comp = Some(glue);
            s
        }
        "velvet-keys" => rev(1.0, 0.85, 6200.0, 2.0, 16.0, 180.0, 0.55),
        "glass-bells" => rev(1.0, 0.9, 14000.0, 2.0, 8.0, 260.0, 0.58),
        "silk-strings" => rev(1.0, 0.62, 6000.0, 0.0, 32.0, 150.0, 0.55),
        "swirl-strings" => rev(1.0, 0.78, 8600.0, 0.0, 22.0, 180.0, 0.52),
        "dusk-pad" => rev(1.0, 0.94, 4200.0, 0.0, 40.0, 120.0, 0.48),
        "haze-pop" => {
            let mut s = rev(0.85, 0.55, 10000.0, 2.0, 12.0, 210.0, 0.62);
            s.delay = slap(280.0, 0.22, 0.28);
            s
        }
        "hearth-reed" => rev(0.75, 0.4, 4200.0, 0.0, 12.0, 160.0, 0.7),
        "pulse-seq" => {
            let mut s = rev(0.7, 0.45, 9000.0, 2.0, 6.0, 250.0, 0.7);
            s.delay = slap(160.0, 0.22, 0.22);
            s
        }
        _ => rev(1.0, 0.6, 6000.0, 2.0, 20.0, 160.0, 0.6),
    }
}

fn peak_of(left: &[f32], right: &[f32]) -> f32 {
    left.iter().chain(right).map(|s| s.abs()).fold(0.0f32, f32::max)
}

/// Scales both channels so the peak is `target` (about −1 dBFS at 0.89). Silent input is left alone.
fn normalize(left: &mut [f32], right: &mut [f32], target: f32) -> f32 {
    let peak = peak_of(left, right);
    if peak < 1.0e-8 || !peak.is_finite() {
        return 1.0;
    }
    let gain = target / peak;
    for sample in left.iter_mut().chain(right.iter_mut()) {
        *sample *= gain;
    }
    gain
}

fn write_wav(path: &Path, sample_rate: u32, left: &[f32], right: &[f32]) -> io::Result<()> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }
    let frames = left.len().min(right.len());
    let mut file = BufWriter::new(File::create(path)?);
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
    file.flush()?;
    Ok(())
}

fn parse_midi(path: &Path) -> Result<Vec<ScoreEvent>, String> {
    let mut bytes = Vec::new();
    File::open(path).and_then(|mut f| f.read_to_end(&mut bytes)).map_err(|e| e.to_string())?;
    parse_midi_bytes(&bytes)
}

fn parse_midi_bytes(bytes: &[u8]) -> Result<Vec<ScoreEvent>, String> {
    if bytes.len() < 14 || bytes.get(..4) != Some(b"MThd") {
        return Err("not a standard MIDI file".into());
    }
    let division = u16::from_be_bytes([bytes[12], bytes[13]]) as u32;
    if division & 0x8000 != 0 || division == 0 {
        return Err("SMPTE MIDI division is not supported".into());
    }
    let mut pos = 14usize;
    let mut tempo = 500_000u32;
    let mut score = Vec::new();
    let mut next_id = 1i32;
    while pos + 8 <= bytes.len() {
        if bytes.get(pos..pos + 4) != Some(b"MTrk") {
            break;
        }
        let len =
            u32::from_be_bytes([bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]]) as usize;
        pos += 8;
        let end = pos + len;
        // Open notes stay on this track, so a bass note-off cannot steal a treble note.
        let mut open: Vec<(u32, i32)> = Vec::new();
        let mut running = 0u8;
        let mut track_tick = 0u64;
        while pos < end && pos < bytes.len() {
            let (delta, next) = vlq(bytes, pos)?;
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
                let (n, next) = vlq(bytes, pos)?;
                pos = next + n as usize;
                if meta == 0x51 && n == 3 && pos >= 3 {
                    let b = &bytes[pos - 3..pos];
                    tempo = u32::from_be_bytes([0, b[0], b[1], b[2]]);
                }
                continue;
            }
            if status == 0xF0 || status == 0xF7 {
                let (n, next) = vlq(bytes, pos)?;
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
            let time = seconds(track_tick, division, tempo);
            if status & 0xF0 == 0xB0 {
                // CC7/11/64 (and the rest) use the engine's 0..1 controller scale.
                score.push(ScoreEvent {
                    time,
                    kind: ScoreKind::Control { cc: u32::from(d1), value: f32::from(d2) / 127.0 },
                });
            } else if status & 0xF0 == 0x90 && d2 > 0 {
                let id = next_id;
                next_id += 1;
                open.push((u32::from(d1), id));
                score.push(ScoreEvent {
                    time,
                    kind: ScoreKind::On { pitch: u32::from(d1), velocity: f32::from(d2) / 127.0, id },
                });
            } else if (status & 0xF0 == 0x80 || (status & 0xF0 == 0x90 && d2 == 0))
                && let Some(i) = open.iter().rposition(|(p, _)| *p == u32::from(d1))
            {
                let (_, id) = open.remove(i);
                score.push(ScoreEvent { time, kind: ScoreKind::Off { pitch: u32::from(d1), id } });
            }
        }
        pos = end;
    }
    if !score.iter().any(|e| matches!(e.kind, ScoreKind::On { .. })) {
        return Err("MIDI file has no notes".into());
    }
    Ok(score)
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
            let score = notes_to_events(&notes);
            let mut a = Instrument::new(InstrumentKind::Ember, 48_000.0);
            let mut b = Instrument::new(InstrumentKind::Ember, 48_000.0);
            apply_preset(&mut a, preset).unwrap();
            apply_preset(&mut b, preset).unwrap();
            let (l1, r1) = render(&mut a, 48_000.0, 0.6, 128, &score);
            let (l2, r2) = render(&mut b, 48_000.0, 0.6, 97, &score);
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

    #[test]
    fn midi_sustain_and_velocity_round_trip() {
        // Format 0, 480 tpq, 120 bpm: CC64 down, note 60 vel 100, note off, CC64 up.
        let midi =
            tiny_midi(&[(0, 0xB0, 64, 127), (0, 0x90, 60, 100), (480, 0x90, 60, 0), (960, 0xB0, 64, 0)]);
        let score = parse_midi_bytes(&midi).unwrap();
        assert!(score.iter().any(|e| matches!(e.kind, ScoreKind::Control { cc: 64, value } if value > 0.99)));
        assert!(score.iter().any(|e| matches!(
            e.kind,
            ScoreKind::On { pitch: 60, velocity, .. } if (velocity - 100.0 / 127.0).abs() < 1e-6
        )));
    }

    #[test]
    fn sustain_pedal_holds_after_the_key_comes_up() {
        let pedal = [
            ScoreEvent {
                time: 0.0,
                kind: ScoreKind::Control { cc: garak_dsp::instruments::cc::SUSTAIN, value: 1.0 },
            },
            ScoreEvent { time: 0.0, kind: ScoreKind::On { pitch: 60, velocity: 0.8, id: 1 } },
            ScoreEvent { time: 0.25, kind: ScoreKind::Off { pitch: 60, id: 1 } },
            ScoreEvent {
                time: 1.2,
                kind: ScoreKind::Control { cc: garak_dsp::instruments::cc::SUSTAIN, value: 0.0 },
            },
        ];
        let bare = [
            ScoreEvent { time: 0.0, kind: ScoreKind::On { pitch: 60, velocity: 0.8, id: 1 } },
            ScoreEvent { time: 0.25, kind: ScoreKind::Off { pitch: 60, id: 1 } },
        ];
        let mut held = Instrument::new(InstrumentKind::Ember, 48_000.0);
        let mut plain = Instrument::new(InstrumentKind::Ember, 48_000.0);
        let (a, _) = render(&mut held, 48_000.0, 1.5, 128, &pedal);
        let (b, _) = render(&mut plain, 48_000.0, 1.5, 128, &bare);
        let rms = |x: &[f32]| -> f64 {
            let s: f64 = x.iter().map(|v| f64::from(*v) * f64::from(*v)).sum();
            (s / x.len().max(1) as f64).sqrt()
        };
        let late_a = rms(&a[24_000..48_000]);
        let late_b = rms(&b[24_000..48_000]);
        assert!(late_a > late_b * 8.0, "pedal {late_a} vs released {late_b}");
    }

    fn tiny_midi(events: &[(u32, u8, u8, u8)]) -> Vec<u8> {
        let mut track = Vec::new();
        let mut last = 0u32;
        for (tick, status, d1, d2) in events {
            push_vlq(&mut track, tick - last);
            last = *tick;
            track.push(*status);
            track.push(*d1);
            if status & 0xF0 != 0xC0 && status & 0xF0 != 0xD0 {
                track.push(*d2);
            }
        }
        track.extend_from_slice(&[0x00, 0xFF, 0x2F, 0x00]);
        let mut out = Vec::new();
        out.extend_from_slice(b"MThd");
        out.extend_from_slice(&6u32.to_be_bytes());
        out.extend_from_slice(&0u16.to_be_bytes());
        out.extend_from_slice(&1u16.to_be_bytes());
        out.extend_from_slice(&480u16.to_be_bytes());
        out.extend_from_slice(b"MTrk");
        out.extend_from_slice(&(track.len() as u32).to_be_bytes());
        out.extend_from_slice(&track);
        out
    }

    fn push_vlq(out: &mut Vec<u8>, mut value: u32) {
        let mut buf = [0u8; 4];
        buf[0] = (value & 0x7f) as u8;
        value >>= 7;
        let mut i = 1;
        while value > 0 {
            buf[i] = (value & 0x7f) as u8;
            value >>= 7;
            i += 1;
        }
        while i > 1 {
            i -= 1;
            out.push(buf[i] | 0x80);
        }
        out.push(buf[0]);
    }
}
