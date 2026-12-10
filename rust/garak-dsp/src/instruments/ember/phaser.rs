//! Four identical first-order allpasses (two notches), stereo, with the right LFO offset.
//!
//! Coefficients are recomputed every 32 samples from `tan` and interpolated per sample, so a
//! block split cannot move the sweep and the coefficient does not staircase. Feedback is inside
//! the allpass loop. Mix 0 is an exact bypass; 0.5 is an equal dry/wet sum; the Phase EP preset
//! sits a little above 0.5 because feedback shifts the deepest null.
//!
//! `phDepth` 1 sweeps the allpass centre by ±[`SWEEP_OCTAVES`]. The preset (manual 1200 Hz, depth
//! 0.72, rate 1.25 Hz, spread ~172°) puts the lower notch through roughly 280–880 Hz and leaves
//! the bass only lightly touched, matching the measured Phase EP notches.

use super::super::dmath::{self, clampf};

/// Full-scale centre sweep, octaves either side of `phManual`.
pub(crate) const SWEEP_OCTAVES: f64 = 1.15;
const STAGES: usize = 4;

#[derive(Clone, Debug)]
pub(crate) struct Phaser {
    sample_rate: f64,
    z_l: [f64; STAGES],
    z_r: [f64; STAGES],
    fb_l: f64,
    fb_r: f64,
    a_l: f64,
    a_r: f64,
    a_l_step: f64,
    a_r_step: f64,
    phase: f64,
    mix: f64,
    feedback: f64,
    depth: f64,
    manual_log: f64,
    spread: f64,
    rate: f64,
}

impl Phaser {
    pub(crate) fn new(
        sample_rate: f64,
        mix: f64,
        rate: f64,
        depth: f64,
        manual: f64,
        feedback: f64,
        spread_deg: f64,
    ) -> Self {
        let manual_log = dmath::log2(manual.max(1.0));
        let spread = clampf(spread_deg, 0.0, 180.0) / 360.0;
        let mut s = Self {
            sample_rate,
            z_l: [0.0; STAGES],
            z_r: [0.0; STAGES],
            fb_l: 0.0,
            fb_r: 0.0,
            a_l: 0.0,
            a_r: 0.0,
            a_l_step: 0.0,
            a_r_step: 0.0,
            phase: 0.0,
            mix,
            feedback,
            depth,
            manual_log,
            spread,
            rate,
        };
        s.a_l = s.coeff(0.0);
        s.a_r = s.coeff(spread);
        s
    }

    pub(crate) fn reset(
        &mut self,
        mix: f64,
        rate: f64,
        depth: f64,
        manual: f64,
        feedback: f64,
        spread_deg: f64,
    ) {
        *self = Self::new(self.sample_rate, mix, rate, depth, manual, feedback, spread_deg);
    }

    fn coeff(&self, phase: f64) -> f64 {
        let lfo = dmath::sin_cycles(phase);
        let fc = dmath::exp2(self.manual_log + lfo * self.depth * SWEEP_OCTAVES);
        let fc = clampf(fc, 20.0, self.sample_rate * 0.45);
        let t = dmath::tan_pi(fc / self.sample_rate);
        (t - 1.0) / (t + 1.0)
    }

    /// Glide the knobs and aim the coefficient ramp at the next 32 samples.
    pub(crate) fn control(
        &mut self,
        mix: f64,
        rate: f64,
        depth: f64,
        manual: f64,
        feedback: f64,
        spread_deg: f64,
        smooth: f64,
    ) {
        self.mix += (mix - self.mix) * smooth;
        self.depth += (depth - self.depth) * smooth;
        self.feedback += (feedback - self.feedback) * smooth;
        let spread = clampf(spread_deg, 0.0, 180.0) / 360.0;
        self.spread += (spread - self.spread) * smooth;
        let log_t = dmath::log2(manual.max(1.0));
        self.manual_log += (log_t - self.manual_log) * smooth;
        self.rate = rate;
        if (self.mix - mix).abs() < 1.0e-6 {
            self.mix = mix;
        }
        if self.mix < 1.0e-5 {
            self.z_l = [0.0; STAGES];
            self.z_r = [0.0; STAGES];
            self.fb_l = 0.0;
            self.fb_r = 0.0;
        }
        let frames = 32.0;
        self.a_l_step = (self.coeff(self.phase) - self.a_l) / frames;
        self.a_r_step = (self.coeff(self.phase + self.spread) - self.a_r) / frames;
    }

    pub(crate) fn process(&mut self, mono: &[f64], left: &mut [f64], right: &mut [f64]) {
        let mix = self.mix;
        let fb = self.feedback;
        let step = self.rate / self.sample_rate;
        let n = mono.len().min(left.len()).min(right.len());
        for i in 0..n {
            let x = mono.get(i).copied().unwrap_or(0.0);
            if mix < 1.0e-5 {
                if let Some(l) = left.get_mut(i) {
                    *l = x;
                }
                if let Some(r) = right.get_mut(i) {
                    *r = x;
                }
                self.phase += step;
                if self.phase >= 1.0 {
                    self.phase -= dmath::floor(self.phase);
                }
                continue;
            }
            self.a_l += self.a_l_step;
            self.a_r += self.a_r_step;
            let yl = cascade(&mut self.z_l, &mut self.fb_l, x, self.a_l, fb);
            let yr = cascade(&mut self.z_r, &mut self.fb_r, x, self.a_r, fb);
            let dry = 1.0 - mix;
            if let Some(l) = left.get_mut(i) {
                *l = x * dry + yl * mix;
            }
            if let Some(r) = right.get_mut(i) {
                *r = x * dry + yr * mix;
            }
            self.phase += step;
            if self.phase >= 1.0 {
                self.phase -= dmath::floor(self.phase);
            }
        }
    }
}

#[inline(always)]
fn cascade(z: &mut [f64; STAGES], fb_state: &mut f64, x: f64, a: f64, feedback: f64) -> f64 {
    let mut y = x + feedback * *fb_state;
    for stage in z.iter_mut() {
        let out = a * y + *stage;
        *stage = dmath::flush(y - a * out);
        y = out;
    }
    *fb_state = dmath::flush(y);
    y
}
