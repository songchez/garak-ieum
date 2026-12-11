//! Release timing for three plate reverbs (the profiled spike). Not a correctness test.
//! `cargo test -p garak-dsp --release --test plate_bench -- --nocapture --ignored`

use core::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Instant;

use garak_dsp::fx::reverb;
use garak_dsp::{EffectKind, Fx};

fn percentile(sorted: &[u128], p: f64) -> u128 {
    if sorted.is_empty() {
        return 0;
    }
    let i = ((sorted.len() as f64 - 1.0) * p).round() as usize;
    sorted.get(i.min(sorted.len() - 1)).copied().unwrap_or(0)
}

fn bench(block: usize, tracks: usize, worker: bool) -> (u128, u128, u128) {
    reverb::tail_arm(false);
    reverb::tail_barrier();
    reverb::set_convolution_offline(false);
    let stop = Arc::new(AtomicBool::new(false));
    let pump = if worker {
        reverb::tail_arm(true);
        let stop = stop.clone();
        Some(thread::spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                if !reverb::tail_pump() {
                    thread::yield_now();
                }
            }
            while reverb::tail_pump() {}
        }))
    } else {
        None
    };
    let sr = 48_000.0;
    let space = 2usize;
    let ir_len = reverb::ir_len(sr, space);
    let mut left = vec![0.0f32; ir_len];
    let mut right = vec![0.0f32; ir_len];
    let mut scratch = vec![0.0f32; reverb::ir_scratch_len(sr, space)];
    assert!(reverb::generate_ir(sr, space, 1.0, &mut left, &mut right, &mut scratch));
    let mut kernels = vec![0.0f32; reverb::kernel_len(ir_len)];
    assert!(reverb::prepare_kernels(&left, &right, ir_len, &mut kernels));
    let params = [0.35, 1.0, 9000.0, 2.0, 0.0, 80.0, 1.0];
    let mut storage: Vec<Vec<f32>> =
        (0..tracks).map(|_| vec![0.0f32; Fx::storage_len(EffectKind::Reverb, sr, ir_len)]).collect();
    let mut fx: Vec<Fx<'_>> = storage
        .iter_mut()
        .filter_map(|s| Fx::new(EffectKind::Reverb, sr, 120.0, &params, s, &kernels, ir_len).ok())
        .collect();
    assert_eq!(fx.len(), tracks);
    let frames = 48_000usize;
    let mut buf = vec![0.0f32; block * 2];
    let mut times = Vec::with_capacity(frames / block);
    let mut n = 0usize;
    while n < frames {
        for (i, s) in buf.iter_mut().enumerate() {
            let t = n + i / 2;
            *s = if t.is_multiple_of(240) { 0.25 } else { 0.0 };
        }
        let t0 = Instant::now();
        for f in &mut fx {
            f.process_interleaved(&mut buf);
        }
        times.push(t0.elapsed().as_micros());
        n += block;
    }
    times.sort_unstable();
    let sum: u128 = times.iter().sum();
    let median = percentile(&times, 0.50);
    let p99 = percentile(&times, 0.99);
    let worst = times.last().copied().unwrap_or(0);
    let mean = sum / times.len() as u128;
    if let Some(pump) = pump {
        stop.store(true, Ordering::Relaxed);
        let _ = pump.join();
    }
    reverb::tail_arm(false);
    reverb::tail_barrier();
    let mode = if worker { "worker" } else { "sliced" };
    println!(
        "{mode} tracks={tracks} block={block} blocks={} median={median}us mean={mean}us p99={p99}us worst={worst}us late={}",
        times.len(),
        reverb::tail_late_jobs()
    );
    (median, p99, worst)
}

#[test]
#[ignore]
fn plate_reverb_blocks() {
    for worker in [false, true] {
        for tracks in [1usize, 3] {
            for block in [128usize, 64] {
                let _ = bench(block, tracks, worker);
            }
        }
    }
}
