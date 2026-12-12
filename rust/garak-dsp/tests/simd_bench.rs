//! Release timing of the stereo kernels that run both channels through [`garak_dsp::simd::F2`]:
//! the drive's 2x oversampler and the phaser's all-pass ladder.
//!
//! Not a correctness test. The scalar build and the desktop `f64x2` build use the same harness;
//! only the processing loop is timed (construction, reset, and the input copy stay outside).
//!
//! ```text
//! cargo test -p garak-dsp --release --test simd_bench -- --nocapture --ignored
//! ```

use core::f64::consts::TAU;
use core::hint::black_box;
use std::time::Instant;

use garak_dsp::fx::color::Saturator;
use garak_dsp::{EffectKind, Fx};

const SR: f64 = 48_000.0;
const BLOCK: usize = 128;
const SECONDS: f64 = 8.0;
const PASSES: usize = 7;

fn stereo_tone(frames: usize) -> Vec<f32> {
    let mut buf = vec![0.0f32; frames * 2];
    for (i, frame) in buf.as_chunks_mut::<2>().0.iter_mut().enumerate() {
        let t = i as f64 / SR;
        let l = (t * 440.0 * TAU).sin();
        let r = (t * 440.0 * 1.5 * TAU).sin();
        *frame = [(0.65 * l) as f32, (0.4 * r) as f32];
    }
    buf
}

fn frames_of(seconds: f64) -> usize {
    let n = (SR * seconds) as usize;
    n - n % BLOCK
}

fn report(name: &str, elapsed_ns: u128, frames: usize) {
    let seconds = elapsed_ns as f64 / 1e9;
    let audio = frames as f64 / SR;
    let realtime = audio / seconds;
    let ns_per_frame = elapsed_ns as f64 / frames as f64;
    println!(
        "{name}: {seconds:.4}s for {audio:.2}s audio ({realtime:.1}x realtime, {ns_per_frame:.1} ns/frame)"
    );
}

fn median(mut times: Vec<u128>) -> u128 {
    times.sort_unstable();
    times.get(times.len() / 2).copied().unwrap_or(0)
}

#[test]
#[ignore]
fn drive_and_phaser() {
    let frames = frames_of(SECONDS);
    let input = stereo_tone(frames);
    println!("simd bench: {frames} frames, block {BLOCK}, median of {PASSES} passes (process loop only)");

    let mut sat = Saturator::new(2.5, 0.1);
    let mut sat_times = Vec::with_capacity(PASSES);
    for pass in 0..=PASSES {
        sat.reset();
        let t0 = Instant::now();
        let mut acc = 0.0f32;
        for &[l, r] in input.as_chunks::<2>().0 {
            let (l, r) = sat.sample_pair(l, r);
            acc += l + r;
        }
        let dt = t0.elapsed().as_nanos();
        black_box(acc);
        if pass > 0 {
            sat_times.push(dt);
        }
    }
    report("saturator sample_pair", median(sat_times), frames);

    let mut storage = vec![0.0f32; Fx::storage_len(EffectKind::Drive, SR, 0)];
    let mut drive = Fx::new(EffectKind::Drive, SR, 120.0, &[18.0, 6000.0, 1.0, 0.0], &mut storage, &[], 0)
        .expect("drive");
    let mut buf = vec![0.0f32; input.len()];
    let mut drive_times = Vec::with_capacity(PASSES);
    for pass in 0..=PASSES {
        drive.reset();
        buf.copy_from_slice(&input);
        let t0 = Instant::now();
        for block in buf.as_chunks_mut::<{ BLOCK * 2 }>().0 {
            drive.process_interleaved(block);
        }
        let dt = t0.elapsed().as_nanos();
        black_box(buf.first().copied());
        if pass > 0 {
            drive_times.push(dt);
        }
    }
    report("drive process_interleaved", median(drive_times), frames);

    let mut storage = vec![0.0f32; Fx::storage_len(EffectKind::Phaser, SR, 0)];
    let mut phaser = Fx::new(EffectKind::Phaser, SR, 120.0, &[0.8, 0.85, 0.55, 1.0], &mut storage, &[], 0)
        .expect("phaser");
    let mut phaser_times = Vec::with_capacity(PASSES);
    for pass in 0..=PASSES {
        phaser.reset();
        buf.copy_from_slice(&input);
        let t0 = Instant::now();
        for block in buf.as_chunks_mut::<{ BLOCK * 2 }>().0 {
            phaser.process_interleaved(block);
        }
        let dt = t0.elapsed().as_nanos();
        black_box(buf.first().copied());
        if pass > 0 {
            phaser_times.push(dt);
        }
    }
    report("phaser process_interleaved", median(phaser_times), frames);
}
