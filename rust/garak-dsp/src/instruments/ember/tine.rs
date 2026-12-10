//! Modal tine: fundamental, a barely-detuned tonebar, and four cantilever partials.
//!
//! Decay *shape* follows the Mark I Q curve published by Shear (2011): E♭2 3.88 s, E♭3 1.50,
//! E♭4 1.56, E♭5 1.11, E♭6 0.45, log-interpolated. The absolute scale is the `decay` parameter
//! (T60 at MIDI 60). Phase EP's held chords fall at about −2.5 dB/s, so the preset uses ~22 s,
//! not the raw acoustic taus (those include no pedal and are much shorter).
//!
//! Cantilever ratios 6.267, 17.547, 34.386, 56.843 are the published clamp-free beam eigenvalues
//! (βn/β1)². The pickup is a degree-5 Taylor piece of w(1+w²)⁻³, the leading term of the
//! derivative of the Faraday flux (1+w²)⁻². Voicing 1 sits at w = 1/√5, where that slope is steepest
//! (most linear). Higher partials are quiet in the Phase EP preset: the reference tone is harmonic
//! to ~0.1 cent, so the inharmonic modes are only an attack colour.

use super::super::dmath::{self, clampf};

/// Linear-response voicing offset 1/√5.
pub(crate) const W_LINEAR: f64 = 0.447_213_595_499_957_9;
/// slope(W_LINEAR) of the degree-5 polynomial below (w² = 1/5 → inner factor 0.64).
const SLOPE_NORM: f64 = 1.0 / (W_LINEAR * 0.64);

const KNOTS: [(f64, f64); 5] = [(39.0, 3.88), (51.0, 1.50), (63.0, 1.56), (75.0, 1.11), (87.0, 0.45)];

/// Unscaled Shear τ in seconds.
pub(crate) fn shear_tau(note: f64) -> f64 {
    let note = clampf(note, 24.0, 108.0);
    let mut i = 0usize;
    while i + 1 < KNOTS.len() - 1 && note > KNOTS.get(i + 1).map_or(note, |k| k.0) {
        i += 1;
    }
    let (n0, t0) = KNOTS.get(i).copied().unwrap_or((39.0, 3.88));
    let (n1, t1) = KNOTS.get(i + 1).copied().unwrap_or((n0, t0));
    let span = (n1 - n0).max(1.0);
    let u = (note - n0) / span;
    let ln = dmath::log2(t0) + (dmath::log2(t1) - dmath::log2(t0)) * u;
    clampf(dmath::exp2(ln), 0.05, 12.0)
}

/// τ(note) / τ(60). About 1 in the middle register, longer in the bass.
pub(crate) fn shear_ratio(note: f64) -> f64 {
    let mid = shear_tau(60.0).max(1.0e-3);
    shear_tau(note) / mid
}

/// Held fundamental T60 for a `decay` knob (seconds at MIDI 60).
pub(crate) fn fundamental_t60(note: f64, decay: f64) -> f64 {
    clampf(decay * shear_ratio(note), 0.05, 40.0)
}

pub(crate) fn partial_t60(fundamental: f64, ratio: f64) -> f64 {
    if ratio <= 1.02 { fundamental } else { (fundamental / dmath::powf(ratio, 1.2)).max(0.012) }
}

/// Degree-5 Taylor of w(1+w²)⁻³, clamped so the polynomial cannot run away.
pub(crate) fn faraday_slope(w: f64) -> f64 {
    let w = clampf(w, -1.15, 1.15);
    let w2 = w * w;
    w * (1.0 + w2 * (-3.0 + 6.0 * w2))
}

pub(crate) fn voicing_w0(voicing: f64) -> f64 {
    clampf(voicing, 0.0, 1.0) * W_LINEAR
}

/// Pickup output. `drive` is the displacement scale (velocity × bark). Small-signal gain is ~1 at
/// the linear voicing point.
pub(crate) fn pickup(w0: f64, drive: f64, displacement: f64, velocity: f64) -> f64 {
    faraday_slope(w0 + drive * displacement) * velocity * SLOPE_NORM
}

/// How hard the pickup is driven. Shrinks when the 5th harmonic of f0 would cross 0.45 fs.
pub(crate) fn pickup_drive(bark: f64, velocity: f64, f0: f64, sample_rate: f64) -> f64 {
    let ceiling = 5.0 * f0.max(1.0);
    let guard = clampf(0.45 * sample_rate / ceiling, 0.0, 1.0);
    let v = clampf(velocity, 0.0, 1.0);
    (0.05 + bark * (0.1 + 1.6 * v * v)) * guard
}

/// One-pole hammer spectrum at `freq` for a contact frequency `fc`.
pub(crate) fn hammer_weight(freq: f64, fc: f64) -> f64 {
    let x = freq / fc.max(1.0);
    1.0 / dmath::sqrt(1.0 + x * x)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Mode {
    pub re: f64,
    pub im: f64,
    pub c: f64,
    pub s: f64,
    pub r: f64,
}

impl Default for Mode {
    fn default() -> Self {
        Self { re: 0.0, im: 0.0, c: 1.0, s: 0.0, r: 0.0 }
    }
}

impl Mode {
    #[inline(always)]
    pub(crate) fn tick(&mut self) -> (f64, f64) {
        let re = self.re * self.c - self.im * self.s;
        let im = self.re * self.s + self.im * self.c;
        self.re = re * self.r;
        self.im = im * self.r;
        (self.re, self.im)
    }

    #[inline(never)]
    pub(crate) fn tune(&mut self, cycles: f64) {
        let cyc = clampf(cycles, 0.0, 0.45);
        self.c = dmath::cos_cycles(cyc);
        self.s = dmath::sin_cycles(cyc);
    }

    #[inline(always)]
    pub(crate) fn energy(&self) -> f64 {
        self.re * self.re + self.im * self.im
    }

    pub(crate) fn flush(&mut self) {
        self.re = dmath::flush(self.re);
        self.im = dmath::flush(self.im);
    }
}

/// Alternating strike signs, decaying with mode order (a hammer's modal participation).
pub(crate) const STRIKE: [f64; 6] = [1.0, 0.62, 0.34, -0.16, 0.08, -0.035];
pub(crate) const PARTIALS: [f64; 4] = [6.267, 17.547, 34.386, 56.843];
