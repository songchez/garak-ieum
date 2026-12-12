//! Audio region windows: engine.cpp `pcmChannel`, `pcmSample`, `fadeShape` and the window loop of
//! `TrackRuntime::render` (gain, fades of five shapes, the 4 ms click guard, resampling by linear
//! interpolation, speaker downmix). Crossfades are two overlapping windows with complementary fades,
//! summed in the track buffer exactly like the C++ loop.
//!
//! Same-rate playback (source rate equals the engine rate, integer source offset — warp, pitch and a
//! fractional trim keep a non-integer step) does not resample. Outside the fades and the click guard
//! the envelope is a constant, so those samples are a copy or one gain multiply. The shaped edges
//! stay on the per-sample interpolator, which keeps the five curves, the guard and the boundary
//! samples bit-identical.

use alloc::sync::Arc;

use crate::math;
use crate::plan::{AudioWindow, PcmAsset};

/// A window with its PCM resolved on the control thread.
#[derive(Debug)]
pub(crate) struct Window {
    pub w: AudioWindow,
    pub asset: Arc<PcmAsset>,
}

/// Gain of a region fade at progress x (0 = silent end, 1 = full level); clipEnvelope.ts fadeShape().
pub fn fade_shape(curve: i32, x: f64) -> f64 {
    let t = x.clamp(0.0, 1.0);
    const PI: f64 = core::f64::consts::PI;
    match curve {
        1 => math::sin(t * PI / 2.0),
        2 => (1.0 - math::cos(t * PI)) / 2.0,
        3 => t * t,
        4 => math::mul_add(-(1.0 - t), 1.0 - t, 1.0),
        _ => t,
    }
}

#[inline]
fn pcm_channel(a: &PcmAsset, frames: u64, position: f64, channel: u32) -> f32 {
    if position < 0.0 || position >= frames as f64 {
        return 0.0;
    }
    let index = position as u64;
    let c = channel.min(a.channels.saturating_sub(1)) as usize;
    let stride = a.channels as usize;
    let at = index as usize * stride + c;
    let left = a.samples.get(at).copied().unwrap_or(0.0);
    let right = if index + 1 < frames { a.samples.get(at + stride).copied().unwrap_or(0.0) } else { 0.0 };
    math::mul_add_f32((position - index as f64) as f32, right - left, left)
}

#[inline]
fn pcm_sample(a: &PcmAsset, frames: u64, position: f64, channel: u32) -> f32 {
    match a.channels {
        4 => {
            0.5 * (pcm_channel(a, frames, position, channel) + pcm_channel(a, frames, position, channel + 2))
        }
        6 => math::mul_add_f32(
            0.707_106_77,
            pcm_channel(a, frames, position, 2) + pcm_channel(a, frames, position, channel + 4),
            pcm_channel(a, frames, position, channel),
        ),
        _ => pcm_channel(a, frames, position, channel),
    }
}

/// `pcm_channel` at an integer frame. For a finite sample whose neighbor difference is finite,
/// `0 * (next - sample) + sample` is `sample` with `-0` flushed to `+0` — every PCM asset the
/// engine plays. Non-finite samples stay on [`pcm_channel`] (the caller does not use this).
#[inline(always)]
fn pcm_integer(a: &PcmAsset, frames: u64, index: u64, channel: u32) -> f32 {
    if index >= frames || a.channels == 0 {
        return 0.0;
    }
    let load = |channel: u32| -> f32 {
        let c = channel.min(a.channels - 1) as usize;
        let at = index as usize * a.channels as usize + c;
        let s = a.samples.get(at).copied().unwrap_or(0.0);
        if s == 0.0 { 0.0 } else { s }
    };
    match a.channels {
        4 => 0.5 * (load(channel) + load(channel + 2)),
        6 => math::mul_add_f32(0.707_106_77, load(2) + load(channel + 4), load(channel)),
        _ => load(channel),
    }
}

/// `(delta * rate) / rate == delta` and `source_start + delta` are exact, so the read index is the
/// integer the interpolator would compute (a fractional trim, or a product that no longer fits in
/// the 53-bit mantissa, stays on the interpolator).
fn identity_ratio(source_sr: f64, engine_sr: f64, source_start: f64, delta_max: i64) -> bool {
    if !(source_sr == engine_sr && engine_sr > 0.0 && source_start >= 0.0 && delta_max >= 0) {
        return false;
    }
    // `fract` is not in this crate's `no_std` core; a non-negative value equals its floor iff it is integral.
    if source_start != math::floor(source_start) || engine_sr != math::floor(engine_sr) {
        return false;
    }
    // Integers through 2^53 are exact. The largest delta in the block has to multiply and add there.
    const MANTISSA: u64 = 1 << 53;
    let sr = engine_sr as u64;
    let start = source_start as u64;
    if sr as f64 != engine_sr || start as f64 != source_start || sr == 0 || sr > MANTISSA {
        return false;
    }
    let dmax = delta_max as u64;
    dmax <= MANTISSA / sr && start <= MANTISSA && dmax <= MANTISSA - start
}

/// First `delta` in `[lo, hi)` for which `pred` is true, or `hi` when it never is.
/// `pred` is false on a prefix and true afterwards (fade and click ramps are). One copy: the four
/// ramps share it through a function pointer so the wasm build does not monomorphize the search.
fn first_true(
    mut lo: i64,
    mut hi: i64,
    pred: fn(i64, i64, i64, i64, f64) -> bool,
    a: i64,
    b: i64,
    c: i64,
    k: f64,
) -> i64 {
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        if pred(mid, a, b, c, k) {
            hi = mid;
        } else {
            lo = mid + 1;
        }
    }
    lo
}

fn fade_in_done(delta: i64, offset: i64, frames: i64, _: i64, _: f64) -> bool {
    (offset + delta) as f64 / (frames as f64) >= 1.0
}

fn fade_out_started(delta: i64, offset: i64, frames: i64, clip: i64, _: f64) -> bool {
    (clip as f64 - (offset + delta) as f64) / (frames as f64) < 1.0
}

fn click_in_done(delta: i64, _: i64, _: i64, _: i64, click: f64) -> bool {
    (delta as f64) / click >= 1.0
}

fn click_out_started(delta: i64, start: i64, end: i64, _: i64, click: f64) -> bool {
    ((end - (start + delta)) as f64) / click < 1.0
}

/// Window-relative deltas `[start, end)` whose fade progress is clamped at 1 and whose click-guard
/// factor is exactly 1. The gain there is [`steady_gain`]; `* 1` does not change it.
fn steady_deltas(w: &AudioWindow, click: f64) -> (i64, i64) {
    let len = w.end_frame.saturating_sub(w.start_frame);
    if len <= 0 {
        return (0, 0);
    }
    let fade_in = if w.fade_in_frames <= 0 {
        0
    } else {
        first_true(0, len, fade_in_done, w.clip_offset_frames, w.fade_in_frames, 0, 0.0)
    };
    // Exclusive end: the first delta where the fade-out progress drops below 1.
    let fade_out = if w.fade_out_frames <= 0 {
        len
    } else {
        first_true(
            0,
            len,
            fade_out_started,
            w.clip_offset_frames,
            w.fade_out_frames,
            w.clip_length_frames,
            0.0,
        )
    };
    let click_in = if click > 0.0 { first_true(0, len, click_in_done, 0, 0, 0, click) } else { 0 };
    let click_out = if click > 0.0 {
        first_true(0, len, click_out_started, w.start_frame, w.end_frame, 0, click)
    } else {
        len
    };
    let from = fade_in.max(click_in);
    let to = fade_out.min(click_out);
    if from >= to { (from, from) } else { (from, to) }
}

/// Gain of a sample whose fades are both clamped at full scale. `fade_shape(curve, 1)` is what the
/// per-sample loop computes for every later sample (the input is clamped), including equal-power
/// and S-curve, whose sine and cosine of π are not necessarily 1.
fn steady_gain(w: &AudioWindow, gain0: f64) -> f64 {
    let mut gain = gain0;
    if w.fade_in_frames > 0 {
        gain *= fade_shape(w.fade_in_curve, 1.0);
    }
    if w.fade_out_frames > 0 {
        let out_gain = gain0 * fade_shape(w.fade_out_curve, 1.0);
        gain = math::std_min(gain, out_gain);
    }
    gain
}

#[inline(never)]
fn render_interpolated(
    window: &Window,
    out: &mut [f32],
    start: i64,
    sample_rate: f64,
    click: f64,
    gain0: f64,
) {
    let w = &window.w;
    let frames = window.asset.frames();
    for (k, [a, b]) in out.as_chunks_mut::<2>().0.iter_mut().enumerate() {
        let absolute = start + k as i64;
        let delta = absolute - w.start_frame;
        let envelope = (w.clip_offset_frames + delta) as f64;
        let mut gain = gain0;
        if w.fade_in_frames > 0 {
            gain *= fade_shape(w.fade_in_curve, envelope / w.fade_in_frames as f64);
        }
        if w.fade_out_frames > 0 {
            let out_gain = gain0
                * fade_shape(
                    w.fade_out_curve,
                    (w.clip_length_frames as f64 - envelope) / w.fade_out_frames as f64,
                );
            gain = math::std_min(gain, out_gain);
        }
        if click > 0.0 {
            // std::min({1.0, a, b}): the first smallest.
            let mut m = 1.0;
            let edge = delta as f64 / click;
            if edge < m {
                m = edge;
            }
            let tail = (w.end_frame - absolute) as f64 / click;
            if tail < m {
                m = tail;
            }
            gain *= m;
        }
        let position = w.source_start_frame + delta as f64 * w.source_sample_rate / sample_rate;
        let l = (f64::from(pcm_sample(&window.asset, frames, position, 0)) * gain) as f32;
        let r = (f64::from(pcm_sample(&window.asset, frames, position, 1)) * gain) as f32;
        *a += l;
        *b += r;
    }
}

#[inline(never)]
fn render_identity(
    asset: &PcmAsset,
    source_start: f64,
    window_start: i64,
    abs_start: i64,
    gain: f64,
    out: &mut [f32],
) {
    let frames = asset.frames();
    let origin = source_start as u64;
    let base = (abs_start - window_start) as u64;
    let mono = asset.channels <= 1;
    // One loop for unity and every other gain. `f64::from(s) * 1` rounds back to `s`, so a separate
    // copy loop would not change the bits and (measured) did not change the speed.
    for (k, [a, b]) in out.as_chunks_mut::<2>().0.iter_mut().enumerate() {
        let index = origin + base + k as u64;
        let l = pcm_integer(asset, frames, index, 0);
        let r = if mono { l } else { pcm_integer(asset, frames, index, 1) };
        *a += (f64::from(l) * gain) as f32;
        *b += (f64::from(r) * gain) as f32;
    }
}

impl Window {
    /// Adds this window's samples for project frames `[frame, frame + count)` into `buffer`
    /// (interleaved stereo). `sample_rate` is the engine rate.
    pub fn render(&self, buffer: &mut [f32], frame: i64, count: u32, sample_rate: f64) {
        let w = &self.w;
        let start = frame.max(w.start_frame);
        let end = (frame + i64::from(count)).min(w.end_frame);
        if start >= end {
            return;
        }
        // A frozen render already carries its own edges: no click guard.
        let click = if w.freeze {
            0.0
        } else {
            math::std_min(sample_rate * 0.004, (w.end_frame - w.start_frame) as f64 / 4.0)
        };
        let gain0 = f64::from(w.gain);
        let first = (start - frame) as usize;
        let span = (end - start) as usize;
        let Some(out) = buffer.get_mut(first * 2..(first + span) * 2) else { return };
        let delta0 = start - w.start_frame;
        let last_delta = end - w.start_frame - 1;
        if identity_ratio(w.source_sample_rate, sample_rate, w.source_start_frame, last_delta) {
            let (body0, body1) = steady_deltas(w, click);
            let from = body0.max(delta0);
            let to = body1.min(end - w.start_frame);
            if from < to {
                let head = (from - delta0) as usize;
                let mid = (to - delta0) as usize;
                if head <= mid && mid <= span {
                    let head_n = head * 2;
                    let body_n = (mid - head) * 2;
                    if let Some((head_s, rest)) = out.split_at_mut_checked(head_n)
                        && let Some((body_s, tail_s)) = rest.split_at_mut_checked(body_n)
                    {
                        if !head_s.is_empty() {
                            render_interpolated(self, head_s, start, sample_rate, click, gain0);
                        }
                        render_identity(
                            &self.asset,
                            w.source_start_frame,
                            w.start_frame,
                            start + head as i64,
                            steady_gain(w, gain0),
                            body_s,
                        );
                        if !tail_s.is_empty() {
                            render_interpolated(self, tail_s, start + mid as i64, sample_rate, click, gain0);
                        }
                        return;
                    }
                }
            }
        }
        render_interpolated(self, out, start, sample_rate, click, gain0);
    }
}

/// The pre-change per-sample render, for the timing comparison. Not in release builds.
#[cfg(test)]
#[inline(never)]
fn render_previous(window: &Window, buffer: &mut [f32], frame: i64, count: u32, sample_rate: f64) {
    let w = &window.w;
    let start = frame.max(w.start_frame);
    let end = (frame + i64::from(count)).min(w.end_frame);
    if start >= end {
        return;
    }
    let click = if w.freeze {
        0.0
    } else {
        math::std_min(sample_rate * 0.004, (w.end_frame - w.start_frame) as f64 / 4.0)
    };
    let gain0 = f64::from(w.gain);
    let first = (start - frame) as usize;
    let span = (end - start) as usize;
    let Some(out) = buffer.get_mut(first * 2..(first + span) * 2) else { return };
    render_interpolated(window, out, start, sample_rate, click, gain0);
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::string::String;
    use alloc::vec;
    use alloc::vec::Vec;

    fn window(gain: f32, fade_in: i64, fade_out: i64, curve: i32) -> Window {
        Window {
            w: AudioWindow {
                id: 0,
                asset_id: String::from("a"),
                start_frame: 100,
                end_frame: 1100,
                source_start_frame: 0.0,
                source_sample_rate: 48_000.0,
                clip_offset_frames: 0,
                clip_length_frames: 1000,
                gain,
                fade_in_frames: fade_in,
                fade_out_frames: fade_out,
                fade_in_curve: curve,
                fade_out_curve: curve,
                freeze: false,
                tail_seconds: 0.0,
            },
            asset: Arc::new(PcmAsset { sample_rate: 48_000, channels: 1, samples: vec![0.5; 2000] }),
        }
    }

    /// The loop `Window::render` had before the identity fast path, shadows included.
    fn legacy_render(win: &Window, buffer: &mut [f32], frame: i64, count: u32, sample_rate: f64) {
        let w = &win.w;
        let start = frame.max(w.start_frame);
        let end = (frame + i64::from(count)).min(w.end_frame);
        if start >= end {
            return;
        }
        let click = if w.freeze {
            0.0
        } else {
            math::std_min(sample_rate * 0.004, (w.end_frame - w.start_frame) as f64 / 4.0)
        };
        let gain0 = f64::from(w.gain);
        let frames = win.asset.frames();
        let first = (start - frame) as usize;
        let span = (end - start) as usize;
        let Some(out) = buffer.get_mut(first * 2..(first + span) * 2) else { return };
        for (k, [a, b]) in out.as_chunks_mut::<2>().0.iter_mut().enumerate() {
            let absolute = start + k as i64;
            let delta = absolute - w.start_frame;
            let envelope = (w.clip_offset_frames + delta) as f64;
            let mut gain = gain0;
            if w.fade_in_frames > 0 {
                gain *= fade_shape(w.fade_in_curve, envelope / w.fade_in_frames as f64);
            }
            if w.fade_out_frames > 0 {
                let out_gain = gain0
                    * fade_shape(
                        w.fade_out_curve,
                        (w.clip_length_frames as f64 - envelope) / w.fade_out_frames as f64,
                    );
                gain = math::std_min(gain, out_gain);
            }
            if click > 0.0 {
                let mut m = 1.0;
                let a = delta as f64 / click;
                if a < m {
                    m = a;
                }
                let b = (w.end_frame - absolute) as f64 / click;
                if b < m {
                    m = b;
                }
                gain *= m;
            }
            let position = w.source_start_frame + delta as f64 * w.source_sample_rate / sample_rate;
            let l = (f64::from(pcm_sample(&win.asset, frames, position, 0)) * gain) as f32;
            let r = (f64::from(pcm_sample(&win.asset, frames, position, 1)) * gain) as f32;
            *a += l;
            *b += r;
        }
    }

    fn bits_eq(got: &[f32], want: &[f32]) {
        assert_eq!(got.len(), want.len());
        for (i, (x, y)) in got.iter().zip(want).enumerate() {
            assert_eq!(x.to_bits(), y.to_bits(), "sample {i}: {x:e} vs {y:e}");
        }
    }

    fn assert_matches_legacy(w: &Window, frame: i64, count: u32, rate: f64) {
        let n = (frame.max(0) + i64::from(count)) as usize * 2 + 8;
        let mut got = vec![0.0f32; n];
        let mut want = vec![0.0f32; n];
        w.render(&mut got, frame, count, rate);
        legacy_render(w, &mut want, frame, count, rate);
        bits_eq(&got, &want);
    }

    fn assert_blocks_match(w: &Window, total: i64, rate: f64) {
        let n = total as usize * 2;
        let mut once = vec![0.0f32; n];
        legacy_render(w, &mut once, 0, total as u32, rate);
        for block in [1u32, 2, 3, 64, 100, 191, 192, 193, 512, 4096] {
            let mut got = vec![0.0f32; n];
            let mut frame = 0i64;
            while frame < total {
                let count = block.min((total - frame) as u32);
                let i = frame as usize;
                let end = i + count as usize;
                w.render(&mut got[i * 2..end * 2], frame, count, rate);
                frame += i64::from(count);
            }
            bits_eq(&got, &once);
        }
    }

    #[test]
    fn gain_fades_and_click_guard() {
        let w = window(2.0, 0, 0, 0);
        let mut buf = vec![0.0f32; 2 * 2000];
        w.render(&mut buf, 0, 2000, 48_000.0);
        assert_eq!(buf[2 * 99], 0.0);
        assert_eq!(buf[2 * 100], 0.0); // click guard starts at zero
        assert_eq!(buf[2 * 600], 1.0);
        assert_eq!(buf[2 * 600 + 1], 1.0); // mono duplicated
        assert_eq!(buf[2 * 1100], 0.0);
        let f = window(1.0, 500, 500, 1);
        let mut buf = vec![0.0f32; 2 * 2000];
        f.render(&mut buf, 0, 2000, 48_000.0);
        assert!(buf[2 * 350] < buf[2 * 599]);
        for curve in 0..5 {
            assert_eq!(fade_shape(curve, 0.0), 0.0);
            assert!((fade_shape(curve, 1.0) - 1.0).abs() < 1e-15);
        }
    }

    #[test]
    fn identity_fast_path_matches_the_sample_loop() {
        // Unity copy, a non-unity gain, every fade curve, both engine rates (44100's guard is 176.4).
        for &rate in &[48_000.0f64, 44_100.0] {
            for curve in 0..5 {
                for &(fade_in, fade_out, gain) in
                    &[(0, 0, 1.0f32), (0, 0, 0.8), (800, 900, 1.25), (400, 0, 2.0), (0, 700, 0.5)]
                {
                    let mut w = window(gain, fade_in, fade_out, curve);
                    w.w.fade_out_curve = (curve + 3) % 5;
                    w.w.source_sample_rate = rate;
                    w.asset = Arc::new(PcmAsset {
                        sample_rate: rate as u32,
                        channels: 1,
                        samples: (0..4000).map(|i| ((i % 17) as f32 - 8.0) / 8.0).collect(),
                    });
                    w.w.end_frame = 100 + 3000;
                    w.w.clip_length_frames = 3000;
                    assert_matches_legacy(&w, 0, 4000, rate);
                    assert_blocks_match(&w, 3200, rate);
                }
            }
        }
    }

    #[test]
    fn stereo_downmix_fractional_trim_and_resample_stay_bit_exact() {
        let mut stereo = Vec::with_capacity(8000);
        for frame in 0..4000 {
            stereo.push(frame as f32);
            stereo.push(-(frame as f32));
        }
        let mut w = window(1.1, 200, 300, 2);
        w.asset = Arc::new(PcmAsset { sample_rate: 48_000, channels: 2, samples: stereo });
        assert_matches_legacy(&w, 0, 2000, 48_000.0);
        // A half-sample trim still interpolates: copying the left neighbor would be the wrong bits.
        w.w.source_start_frame = 10.5;
        w.w.freeze = true;
        w.w.fade_in_frames = 0;
        w.w.fade_out_frames = 0;
        w.w.gain = 1.0;
        let mut buf = vec![0.0f32; 4000];
        w.render(&mut buf, 100, 64, 48_000.0);
        assert_ne!(buf[0].to_bits(), 10.0f32.to_bits());
        assert_eq!(buf[0].to_bits(), 10.5f32.to_bits());
        assert_matches_legacy(&w, 50, 500, 48_000.0);
        // 44.1 kHz asset at 48 kHz is a real resample (warp/pitch ratios take this path too).
        w.w.freeze = false;
        w.w.source_start_frame = 3.0;
        w.w.source_sample_rate = 44_100.0;
        w.asset = Arc::new(PcmAsset {
            sample_rate: 44_100,
            channels: 2,
            samples: (0..8000).map(|i| (i % 100) as f32 / 50.0 - 1.0).collect(),
        });
        assert_matches_legacy(&w, 0, 2000, 48_000.0);
        assert_blocks_match(&w, 1500, 48_000.0);
    }

    #[test]
    fn quad_and_surround_integer_reads_match_the_downmix() {
        for &channels in &[4u32, 6] {
            let mut w = window(1.0, 0, 0, 0);
            w.w.freeze = true;
            w.w.gain = 1.7;
            w.asset = Arc::new(PcmAsset {
                sample_rate: 48_000,
                channels,
                samples: (0..channels as usize * 64).map(|i| (i as f32) * 0.01 - 0.3).collect(),
            });
            w.w.source_start_frame = 2.0;
            w.w.start_frame = 0;
            w.w.end_frame = 20;
            w.w.clip_length_frames = 20;
            assert_matches_legacy(&w, 0, 20, 48_000.0);
        }
    }

    #[test]
    fn asset_edges_and_negative_zero_match() {
        let mut samples = vec![0.25f32, -0.0, 0.75, -1.0, 0.0];
        samples[1] = -0.0;
        let mut w = window(1.0, 0, 0, 0);
        w.w.freeze = true;
        w.w.start_frame = 0;
        w.w.end_frame = 8;
        w.w.clip_length_frames = 8;
        w.w.source_start_frame = 1.0;
        w.asset = Arc::new(PcmAsset { sample_rate: 48_000, channels: 1, samples });
        // Reads index 1.. then past the asset: silence, not a read of a missing neighbor.
        assert_matches_legacy(&w, 0, 8, 48_000.0);
        w.w.gain = 0.0;
        assert_matches_legacy(&w, 0, 8, 48_000.0);
    }

    #[test]
    fn parity_project_windows_match_in_every_block_size() {
        use crate::protocol::timeline_from_bytes;
        use crate::testkit::project;
        let p = project(4, 0.5, 48_000);
        let plan = timeline_from_bytes(p.json.as_bytes(), &[]).unwrap();
        let rate = f64::from(plan.sample_rate);
        for track in &plan.tracks {
            for audio in &track.audio {
                let Some((_, asset)) = p.assets.iter().find(|(id, _)| id == &audio.asset_id) else {
                    continue;
                };
                let w = Window { w: audio.clone(), asset: Arc::new(asset.clone()) };
                let total = plan.length_frames.min(8_000);
                assert_blocks_match(&w, total, rate);
            }
        }
    }

    fn timed(mut body: impl FnMut()) -> u128 {
        use std::time::Instant;
        for _ in 0..2 {
            body();
        }
        let start = Instant::now();
        for _ in 0..8 {
            body();
        }
        start.elapsed().as_nanos()
    }

    #[test]
    #[ignore = "release timing of the same-rate region fast path"]
    fn bench_same_rate_region() {
        use core::hint::black_box;
        use std::println;
        let frames = 48_000u32;
        let mut samples = Vec::with_capacity(frames as usize * 2);
        for i in 0..frames {
            let x = ((i % 200) as f32 - 100.0) / 100.0;
            samples.push(x);
            samples.push(-0.5 * x);
        }
        let mut w = window(1.0, 0, 0, 0);
        w.w.start_frame = 0;
        w.w.end_frame = i64::from(frames);
        w.w.clip_length_frames = i64::from(frames);
        w.asset = Arc::new(PcmAsset { sample_rate: 48_000, channels: 2, samples });
        let mut buf = vec![0.0f32; frames as usize * 2];
        let report = |label: &str, ns: u128| {
            let per = ns / 8 / u128::from(frames);
            println!("clip {label}: {per} ns/frame ({ns} ns / 8 x {frames} frames)");
        };
        report(
            "buffer fill only",
            timed(|| {
                buf.fill(0.0);
                black_box(&buf);
            }),
        );
        report(
            "previous unity",
            timed(|| {
                buf.fill(0.0);
                render_previous(&w, &mut buf, 0, frames, 48_000.0);
                black_box(&buf);
            }),
        );
        report(
            "fast unity",
            timed(|| {
                buf.fill(0.0);
                w.render(&mut buf, 0, frames, 48_000.0);
                black_box(&buf);
            }),
        );
        w.w.gain = 0.8;
        report(
            "previous gain 0.8",
            timed(|| {
                buf.fill(0.0);
                render_previous(&w, &mut buf, 0, frames, 48_000.0);
                black_box(&buf);
            }),
        );
        report(
            "fast gain 0.8",
            timed(|| {
                buf.fill(0.0);
                w.render(&mut buf, 0, frames, 48_000.0);
                black_box(&buf);
            }),
        );
        // Callback-sized blocks, the shape the audio thread actually renders. Gain stays 0.8.
        let block = 128u32;
        let blocks = frames / block;
        report(
            "previous 128-frame blocks",
            timed(|| {
                for i in 0..blocks {
                    let frame = i64::from(i * block);
                    let at = (i * block) as usize * 2;
                    let n = block as usize * 2;
                    buf[at..at + n].fill(0.0);
                    render_previous(&w, &mut buf[at..at + n], frame, block, 48_000.0);
                }
                black_box(&buf);
            }),
        );
        report(
            "fast 128-frame blocks",
            timed(|| {
                for i in 0..blocks {
                    let frame = i64::from(i * block);
                    let at = (i * block) as usize * 2;
                    let n = block as usize * 2;
                    buf[at..at + n].fill(0.0);
                    w.render(&mut buf[at..at + n], frame, block, 48_000.0);
                }
                black_box(&buf);
            }),
        );
    }
}
