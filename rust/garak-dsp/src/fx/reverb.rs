//! Convolution reverb. The impulse response is synthesised exactly like the former C++ DSP
//! (`impulse`) and `src/devices/effects/reverb.ts` `reverbImpulse`, so a precomputed or cached IR
//! can be handed to [`prepare_kernels`].
//!
//! Partitioning is non-uniform (Gardner / Wefers, [`super::nupc`]): a 128-frame direct head, then
//! FFT segments at 128, 256, 512, 1024, 2048 and a 4096-frame tail. Nothing is delayed past its
//! impulse offset, so the effect reports 0 frames to PDC. Large partitions are spread across the
//! samples before they are needed; the desktop host may run those same steps on a background
//! thread. Web, offline and the fallback path stay on the audio thread and match the worker bit
//! for bit.
//!
//! Memory: everything lives in caller storage. The *kernel* storage (FFT'd IR partitions + twiddle
//! tables) is immutable after `prepare_kernels` and may be shared by reverbs using the same IR; the
//! *state* storage (input history, overlap buffers, pre-delay) belongs to one reverb.

use super::nupc::{self, HEAD};

pub(crate) use super::nupc::StereoConvolver;
pub use super::nupc::{
    set_convolution_offline, tail_arm, tail_barrier, tail_late_jobs, tail_pump, tail_reset_stats,
    tail_resume, tail_suspend,
};

use super::Kernel;
use crate::biquad::{Biquad, FilterType};
use crate::lines::{Carver, DelayLine};
use crate::math;
use crate::params::{ParamSet, REVERB, index_of};
use crate::{PI, clamp};

const AMOUNT: usize = index_of(REVERB, "amount");
const SIZE: usize = index_of(REVERB, "size");
const TONE: usize = index_of(REVERB, "tone");
const TYPE: usize = index_of(REVERB, "type");
const PREDELAY: usize = index_of(REVERB, "predelay");
const LOWCUT: usize = index_of(REVERB, "lowcut");
const DRY: usize = index_of(REVERB, "dry");

/// Space 0 hall, 1 room, 2 plate, 3 spring: (short seconds, seed, long seconds, seed).
const SPACES: [(f64, u32, f64, u32); 4] =
    [(1.7, 9183, 4.2, 61427), (0.35, 4421, 1.2, 7717), (1.1, 3301, 3.2, 8803), (0.9, 5153, 2.6, 6007)];

/// `type` parameter -> space index (lround, clamped).
pub fn space_of(type_param: f64) -> usize {
    clamp(math::round(type_param), 0.0, 3.0) as usize
}

fn spec(space: usize) -> (f64, u32, f64, u32) {
    SPACES.get(space).copied().unwrap_or(SPACES[0])
}

fn impulse_len(sample_rate: f64, seconds: f64) -> usize {
    math::ceil(sample_rate * seconds) as usize
}

/// Frames of the impulse response of `space` (its long variant).
pub fn ir_len(sample_rate: f64, space: usize) -> usize {
    impulse_len(sample_rate, spec(space).2)
}

/// Scratch floats `generate_ir` needs (the short variant, both channels).
pub fn ir_scratch_len(sample_rate: f64, space: usize) -> usize {
    2 * impulse_len(sample_rate, spec(space).0)
}

/// the former C++ DSP (0.3.2) `impulse()`: seeded noise shaped per space, normalised to a fixed RMS.
fn impulse(sample_rate: f64, mut seed: u32, space: usize, left: &mut [f32], right: &mut [f32]) {
    let length = left.len().min(right.len());
    let comb = math::floor(0.0293 * sample_rate + 0.5) as usize;
    let mut power = 0.0f64;
    for channel in [&mut *left, &mut *right] {
        let (mut previous, mut dark) = (0.0f64, 0.0f64);
        for i in 0..length {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let noise = f64::from(seed) / 4_294_967_295.0 * 2.0 - 1.0;
            let t = i as f64 / length as f64;
            let value = match space {
                0 => (noise * math::pow(1.0 - t, 3.6)) as f32,
                1 => (noise * math::pow(1.0 - t, 4.5)) as f32,
                2 => ((noise - 0.65 * previous) * math::pow(1.0 - t, 2.4)) as f32,
                _ => {
                    dark += 0.45 * (noise - dark);
                    let echo = if i >= comb {
                        0.55 * f64::from(channel.get(i - comb).copied().unwrap_or(0.0))
                    } else {
                        0.0
                    };
                    (dark * math::pow(1.0 - t, 3.0) + echo) as f32
                }
            };
            if let Some(slot) = channel.get_mut(i) {
                *slot = value;
            }
            previous = noise;
            power += f64::from(value) * f64::from(value);
        }
    }
    let power = math::sqrt(power / (length * 2) as f64).max(0.000125);
    let scale = (0.00125 / power * 44100.0 / sample_rate) as f32;
    for v in left.iter_mut().take(length).chain(right.iter_mut().take(length)) {
        *v *= scale;
    }
}

/// The reverb's impulse response for `space` and `size` (the former C++ DSP (0.3.2) `Reverb` constructor): the long
/// and short variants cross-faded by size. `left` / `right` hold `ir_len` frames, `scratch`
/// `ir_scratch_len` floats. Returns false (and leaves the output untouched) when a buffer is short.
pub fn generate_ir(
    sample_rate: f64,
    space: usize,
    size: f64,
    left: &mut [f32],
    right: &mut [f32],
    scratch: &mut [f32],
) -> bool {
    let (short_seconds, short_seed, long_seconds, long_seed) = spec(space);
    let long = impulse_len(sample_rate, long_seconds);
    let short = impulse_len(sample_rate, short_seconds);
    let (Some(left), Some(right), Some((small_l, rest))) =
        (left.get_mut(..long), right.get_mut(..long), scratch.split_at_mut_checked(short))
    else {
        return false;
    };
    let Some(small_r) = rest.get_mut(..short) else { return false };
    impulse(sample_rate, long_seed, space, left, right);
    impulse(sample_rate, short_seed, space, small_l, small_r);
    let size = size as f32;
    for (large, small) in [(left, &*small_l), (right, &*small_r)] {
        for (i, v) in large.iter_mut().enumerate() {
            *v = *v * size + small.get(i).map_or(0.0, |s| s * (1.0 - size));
        }
    }
    true
}

/// Kernel storage floats (both channels) for an IR of `ir_len` frames.
pub fn kernel_len(ir_len: usize) -> usize {
    2 * nupc::channel_kernel_floats(ir_len)
}

fn predelay_frames(sample_rate: f64) -> usize {
    (sample_rate * 0.25) as usize + 4
}

/// State storage floats of one reverb.
pub fn state_len(sample_rate: f64, ir_len: usize) -> usize {
    2 * nupc::channel_state_floats(ir_len) + DelayLine::len_for(predelay_frames(sample_rate))
}

/// FFTs the IR partitions and twiddles into `out` (`kernel_len(ir_len)` floats). Control thread
/// only (this is the reverb's heavy initialisation). False when a buffer is too short.
pub fn prepare_kernels(left: &[f32], right: &[f32], ir_len: usize, out: &mut [f32]) -> bool {
    let (Some(left), Some(right)) = (left.get(..ir_len), right.get(..ir_len)) else { return false };
    let per = nupc::channel_kernel_floats(ir_len);
    let Some((out_l, rest)) = out.split_at_mut_checked(per) else { return false };
    let Some(out_r) = rest.get_mut(..per) else { return false };
    for (ir, out) in [(left, out_l), (right, out_r)] {
        let (head, mut rest) = out.split_at_mut(HEAD.min(out.len()));
        head.fill(0.0);
        for (h, x) in head.iter_mut().zip(ir) {
            *h = *x;
        }
        for g in nupc::group_specs(ir_len).into_iter().flatten() {
            let n = g.n();
            let Some((region, tail)) = core::mem::take(&mut rest).split_at_mut_checked(g.kernel_floats())
            else {
                return false;
            };
            rest = tail;
            let (roots, kernels) = region.split_at_mut(n);
            for (i, root) in roots.as_chunks_mut::<2>().0.iter_mut().enumerate() {
                let theta = (-2.0 * PI * i as f64 / n as f64) as f32;
                *root = [math::cosf(theta), math::sinf(theta)];
            }
            let roots = roots.as_chunks::<2>().0;
            let segment = ir.get(g.offset..g.offset + g.len).unwrap_or(&[]);
            for (p, kernel) in kernels.as_chunks_mut::<2>().0.chunks_exact_mut(n).enumerate() {
                for (i, k) in kernel.iter_mut().enumerate() {
                    let source = if i < g.block { segment.get(p * g.block + i).copied() } else { None };
                    *k = [source.unwrap_or(0.0), 0.0];
                }
                nupc::fft(kernel, roots, false);
            }
        }
    }
    true
}

/// No samples of algorithmic delay: the direct head covers the start of the impulse and every
/// FFT segment is aligned to its offset. PDC should report 0.
pub fn convolution_latency_frames() -> u32 {
    0
}

/// Convolution reverb with pre-delay, tone low-pass and optional low cut. Size, type and
/// pre-delay shape the prepared impulse response; amount, dry, tone and low cut follow automation.
#[derive(Debug)]
pub struct Reverb<'a> {
    sample_rate: f64,
    channels: [nupc::Convolver<'a>; 2],
    tone: Biquad,
    highpass: Biquad,
    wet: f64,
    dry: f64,
    tail: f64,
    predelay: DelayLine<'a>,
    delay_frames: f64,
    lowcut: bool,
}

impl<'a> Reverb<'a> {
    /// `kernels` comes from `prepare_kernels` for an IR of `ir_len` frames (for this reverb's
    /// type, size and sample rate). `carver` provides `state_len(sample_rate, ir_len)` floats.
    pub fn new(
        sample_rate: f64,
        p: &ParamSet,
        kernels: &'a [f32],
        ir_len: usize,
        carver: &mut Carver<'a>,
    ) -> Self {
        let per = nupc::channel_kernel_floats(ir_len);
        let (kl, rest) = kernels.split_at(per.min(kernels.len()));
        let kr = rest.get(..per).unwrap_or(&[]);
        let channels = [nupc::Convolver::new(ir_len, kl, carver), nupc::Convolver::new(ir_len, kr, carver)];
        let predelay = DelayLine::new(carver, predelay_frames(sample_rate));
        let (short, _, long, _) = spec(space_of(p.get(TYPE)));
        let mut s = Self {
            sample_rate,
            channels,
            tone: Biquad::new(),
            highpass: Biquad::new(),
            wet: p.get(AMOUNT) * 0.5,
            dry: p.get(DRY),
            tail: 0.85 + short + p.get(SIZE) * (long - short) + p.get(PREDELAY) * 0.001,
            predelay,
            delay_frames: p.get(PREDELAY) * 0.001 * sample_rate,
            lowcut: p.get(LOWCUT) > 20.5,
        };
        s.tone.configure(FilterType::Lowpass, sample_rate, p.get(TONE), 1.0, 0.0);
        s.highpass.configure(FilterType::Highpass, sample_rate, p.get(LOWCUT), 0.5, 0.0);
        s
    }

    /// `kernels` must have been checked to hold `kernel_len(ir_len)` floats (for `Fx::new`).
    pub fn kernels_fit(kernels: &[f32], ir_len: usize) -> bool {
        kernels.len() >= kernel_len(ir_len)
    }

    pub fn take_state_from(&mut self, p: &mut Self) -> bool {
        let whole = self.channels.iter().zip(p.channels.iter()).all(|(a, b)| a.same_layout(b))
            && self.predelay.same_size(&p.predelay);
        for (c, pc) in self.channels.iter_mut().zip(p.channels.iter_mut()) {
            c.take_state_from(pc, whole);
        }
        self.tone.take_history_from(&p.tone);
        self.highpass.take_history_from(&p.highpass);
        if whole {
            self.predelay.swap_with(&mut p.predelay);
        } else {
            self.predelay.copy_from(&p.predelay);
        }
        whole
    }
}

impl Kernel for Reverb<'_> {
    fn automate(&mut self, p: &ParamSet) {
        self.wet = p.get(AMOUNT) * 0.5;
        self.dry = p.get(DRY);
        self.lowcut = p.get(LOWCUT) > 20.5;
        self.tone.retarget(FilterType::Lowpass, self.sample_rate, p.get(TONE), 1.0, 0.0);
        self.highpass.retarget(FilterType::Highpass, self.sample_rate, p.get(LOWCUT), 0.5, 0.0);
    }

    #[inline(always)]
    fn frame(&mut self, l: f32, r: f32) -> (f32, f32) {
        let mut input = [l, r];
        if self.delay_frames > 0.0 {
            self.predelay.put(l, r);
            input = [self.predelay.read(self.delay_frames, 0), self.predelay.read(self.delay_frames, 1)];
            self.predelay.advance();
        }
        let mut out = [l, r];
        for (c, ((o, x), conv)) in out.iter_mut().zip(input).zip(self.channels.iter_mut()).enumerate() {
            let mut wet = self.tone.sample(conv.sample(x), c);
            if self.lowcut {
                wet = self.highpass.sample(wet, c);
            }
            // dry = 1 must stay bit-identical to the former `s += wet` (float sum of the two terms).
            *o = (self.dry * f64::from(*o)) as f32 + (self.wet * f64::from(wet)) as f32;
        }
        (out[0], out[1])
    }

    fn reset(&mut self) {
        for c in &mut self.channels {
            c.reset();
        }
        self.tone.reset();
        self.highpass.reset();
        self.predelay.reset();
    }

    fn tail_seconds(&self) -> f64 {
        if self.wet > 0.0 { self.tail } else { 0.0 }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Mutex, MutexGuard};
    use std::vec;

    /// The tail queue, arm flag and late counter are process-global. These tests must not overlap.
    fn tail_test_lock() -> MutexGuard<'static, ()> {
        static LOCK: Mutex<()> = Mutex::new(());
        LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    #[test]
    fn convolution_reports_no_latency() {
        assert_eq!(convolution_latency_frames(), 0);
        let sr = 48_000.0;
        let len = ir_len(sr, 2);
        let (mut l, mut r) = (vec![0.0f32; len], vec![0.0f32; len]);
        let mut scratch = vec![0.0f32; ir_scratch_len(sr, 2)];
        assert!(generate_ir(sr, 2, 1.0, &mut l, &mut r, &mut scratch));
        let mut kernels = vec![0.0f32; kernel_len(len)];
        assert!(prepare_kernels(&l, &r, len, &mut kernels));
        let mut state = vec![0.0f32; state_len(sr, len)];
        let params = crate::params::ParamSet::from_values(
            crate::params::EffectKind::Reverb,
            &[0.4, 1.0, 8000.0, 2.0, 0.0, 80.0, 1.0],
        );
        let mut carver = Carver::new(&mut state);
        let rev = Reverb::new(sr, &params, &kernels, len, &mut carver);
        assert!(carver.ok());
        assert_eq!(rev.latency_frames(), 0);
    }

    #[test]
    fn late_worker_matches_the_sliced_convolver() {
        let _guard = tail_test_lock();
        use core::sync::atomic::Ordering;
        let ir_len: usize = 24_000;
        let ir: std::vec::Vec<f32> =
            (0..ir_len).map(|i| math::sinf(i as f32 * 0.02) * (1.0 - i as f32 / ir_len as f32)).collect();
        let input: std::vec::Vec<f32> = (0..28_000).map(|i| if i % 200 == 0 { 0.8 } else { 0.0 }).collect();
        let run = |arm: bool, pump: bool| {
            nupc::tail_arm(false);
            nupc::tail_barrier();
            nupc::set_convolution_offline(false);
            nupc::tail_reset_stats();
            if arm {
                nupc::tail_arm(true);
            }
            let stop = std::sync::Arc::new(core::sync::atomic::AtomicBool::new(false));
            let worker = if pump {
                let stop = stop.clone();
                Some(std::thread::spawn(move || {
                    while !stop.load(Ordering::Relaxed) {
                        if !nupc::tail_pump() {
                            std::thread::yield_now();
                        }
                    }
                    while nupc::tail_pump() {}
                }))
            } else {
                None
            };
            let mut kernels = vec![0.0f32; kernel_len(ir_len)];
            assert!(prepare_kernels(&ir, &ir, ir_len, &mut kernels));
            let mut state = vec![0.0f32; 2 * nupc::channel_state_floats(ir_len)];
            let mut carver = Carver::new(&mut state);
            let mut conv =
                nupc::Convolver::new(ir_len, &kernels[..nupc::channel_kernel_floats(ir_len)], &mut carver);
            assert!(carver.ok());
            let out: std::vec::Vec<f32> = input.iter().map(|x| conv.sample(*x)).collect();
            if let Some(worker) = worker {
                stop.store(true, Ordering::Relaxed);
                let _ = worker.join();
            }
            nupc::tail_arm(false);
            nupc::tail_barrier();
            out
        };
        let sliced = run(false, false);
        let late_before = nupc::tail_late_jobs();
        let fallen = run(true, false);
        assert_eq!(sliced, fallen, "late fallback diverged from the time-sliced path");
        assert!(nupc::tail_late_jobs() > late_before, "a missed deadline was not counted");
        nupc::tail_reset_stats();
        let threaded = run(true, true);
        assert_eq!(sliced, threaded, "the tail worker diverged from the time-sliced path");
    }

    /// The guitar rack's RigReverb is this stereo convolver. It must publish to the same tail
    /// queue as the insert reverb: with the worker armed and nobody pumping, the deadline fallback
    /// runs and still matches the time-sliced render.
    #[test]
    fn rig_convolver_publishes_tail_jobs() {
        let _guard = tail_test_lock();
        let sr = 48_000.0;
        let len = ir_len(sr, 0);
        let (mut l, mut r) = (vec![0.0f32; len], vec![0.0f32; len]);
        let mut scratch = vec![0.0f32; ir_scratch_len(sr, 0)];
        assert!(generate_ir(sr, 0, 1.0, &mut l, &mut r, &mut scratch));
        let mut kernels = vec![0.0f32; kernel_len(len)];
        assert!(prepare_kernels(&l, &r, len, &mut kernels));
        let input: std::vec::Vec<f32> =
            (0..len.min(20_000)).map(|i| if i % 300 == 0 { 0.4 } else { 0.0 }).collect();
        let render = |arm: bool| {
            nupc::tail_arm(arm);
            nupc::tail_barrier();
            nupc::set_convolution_offline(false);
            if !arm {
                nupc::tail_reset_stats();
            }
            let mut state = vec![0.0f32; nupc::StereoConvolver::state_len(len)];
            let mut carver = Carver::new(&mut state);
            let mut conv = nupc::StereoConvolver::new(len, &kernels, &mut carver);
            assert!(carver.ok());
            let mut out = std::vec::Vec::with_capacity(input.len() * 2);
            for &x in &input {
                let l = conv.sample(x, 0);
                let r = conv.sample(x, 1);
                out.push(l);
                out.push(r);
            }
            nupc::tail_arm(false);
            nupc::tail_barrier();
            out
        };
        let sliced = render(false);
        let late_before = nupc::tail_late_jobs();
        let fallen = render(true);
        assert_eq!(sliced, fallen);
        assert!(nupc::tail_late_jobs() > late_before, "the rack convolver did not queue a tail job");
    }

    /// Offline has no callback budget, so each deferred partition runs in one shot. The mix is
    /// still committed on the same sample as the spread path, and the samples match.
    #[test]
    fn offline_render_matches_the_spread_path() {
        let _guard = tail_test_lock();
        let sr = 48_000.0;
        let len = ir_len(sr, 0);
        let (mut l, mut r) = (vec![0.0f32; len], vec![0.0f32; len]);
        let mut scratch = vec![0.0f32; ir_scratch_len(sr, 0)];
        assert!(generate_ir(sr, 0, 1.0, &mut l, &mut r, &mut scratch));
        let mut kernels = vec![0.0f32; kernel_len(len)];
        assert!(prepare_kernels(&l, &r, len, &mut kernels));
        let input: std::vec::Vec<f32> = (0..12_000).map(|i| if i % 500 == 0 { 0.5 } else { 0.0 }).collect();
        let render = |offline: bool| {
            nupc::tail_arm(false);
            nupc::tail_barrier();
            nupc::set_convolution_offline(offline);
            let mut state = vec![0.0f32; nupc::StereoConvolver::state_len(len)];
            let mut carver = Carver::new(&mut state);
            let mut conv = nupc::StereoConvolver::new(len, &kernels, &mut carver);
            assert!(carver.ok());
            let mut out = std::vec::Vec::with_capacity(input.len() * 2);
            for &x in &input {
                out.push(conv.sample(x, 0));
                out.push(conv.sample(x, 1));
            }
            out
        };
        let sliced = render(false);
        let offline = render(true);
        nupc::set_convolution_offline(false);
        assert_eq!(sliced, offline);
    }

    #[test]
    fn generated_ir_is_normalised() {
        let sr = 8000.0;
        let len = ir_len(sr, 1);
        let (mut l, mut r, mut scratch) =
            (vec![0.0f32; len], vec![0.0f32; len], vec![0.0f32; ir_scratch_len(sr, 1)]);
        assert!(generate_ir(sr, 1, 1.0, &mut l, &mut r, &mut scratch));
        let rms = math::sqrt(
            l.iter().chain(&r).map(|v| f64::from(*v) * f64::from(*v)).sum::<f64>() / (2 * len) as f64,
        );
        assert!((rms - 0.00125 * 44100.0 / sr).abs() < 1e-6, "{rms}");
        assert!(!generate_ir(sr, 1, 1.0, &mut l[..10], &mut r, &mut scratch));
    }

    /// Another engine keeps the process-wide tail thread armed while this convolver is freed.
    /// 1056 frames fires the 1024-point partition and stops inside its slack, so the job is still
    /// in flight. The worker is parked inside that job; freeing without waiting is the Windows
    /// native-engine access violation (`live edits preserve voices and tails`).
    #[test]
    fn freeing_an_in_flight_tail_does_not_race_the_worker() {
        let _guard = tail_test_lock();
        let ir_len: usize = 12_000;
        let ir: std::vec::Vec<f32> =
            (0..ir_len).map(|i| math::sinf(i as f32 * 0.02) * (1.0 - i as f32 / ir_len as f32)).collect();
        let mut kernels = vec![0.0f32; kernel_len(ir_len)];
        assert!(prepare_kernels(&ir, &ir, ir_len, &mut kernels));
        nupc::tail_arm(false);
        nupc::tail_barrier();
        nupc::set_convolution_offline(false);
        nupc::tail_arm(true);
        let stop = std::sync::Arc::new(core::sync::atomic::AtomicBool::new(false));
        let worker = {
            let stop = std::sync::Arc::clone(&stop);
            std::thread::spawn(move || {
                while !stop.load(core::sync::atomic::Ordering::Relaxed) {
                    if !nupc::tail_pump() {
                        std::thread::yield_now();
                    }
                }
            })
        };
        // Declared first so it resumes after `conv` / `state` go out of scope, still inside the suspend.
        #[derive(Debug)]
        struct TailHold(bool);
        impl Drop for TailHold {
            fn drop(&mut self) {
                if self.0 {
                    nupc::tail_resume();
                }
            }
        }
        let mut entered = 0u32;
        for _ in 0..8 {
            let mut hold = TailHold(false);
            nupc::pause_tail_jobs(true);
            let mut state = vec![0.0f32; nupc::channel_state_floats(ir_len)];
            let mut carver = Carver::new(&mut state);
            let mut conv =
                nupc::Convolver::new(ir_len, &kernels[..nupc::channel_kernel_floats(ir_len)], &mut carver);
            assert!(carver.ok());
            for i in 0..1056 {
                let _ = conv.sample(if i == 0 { 0.2 } else { 0.0 });
            }
            let mut saw_busy = false;
            for _ in 0..100_000 {
                if nupc::tail_worker_busy() {
                    saw_busy = true;
                    break;
                }
                std::thread::yield_now();
            }
            if saw_busy {
                entered += 1;
                let release = std::thread::spawn(|| {
                    std::thread::sleep(core::time::Duration::from_millis(2));
                    nupc::pause_tail_jobs(false);
                });
                // Returns only after the parked worker has left the job. The convolver is freed
                // before `hold` resumes; freeing first is the use-after-free.
                nupc::tail_suspend();
                hold.0 = true;
                assert!(release.join().is_ok());
            } else {
                nupc::pause_tail_jobs(false);
                nupc::tail_suspend();
                hold.0 = true;
            }
            // Scope ends: `conv`, then `carver`, then `state`, then `hold` (which resumes).
        }
        assert!(entered > 0, "the tail worker never entered a queued partition");
        nupc::pause_tail_jobs(false);
        stop.store(true, core::sync::atomic::Ordering::Relaxed);
        assert!(worker.join().is_ok());
        nupc::tail_arm(false);
        nupc::tail_barrier();
    }
}
