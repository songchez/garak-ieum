//! Two-tap BBD-style chorus. One fixed line, two reads in opposite phase.
//!
//! Rates follow published MN3009 ensemble measurements (chorus I ≈ 0.393 Hz, II ≈ 0.797 Hz,
//! about ±2.33 ms around a 5 ms centre). I+II runs both clocks at a slightly smaller depth so the
//! sum stays inside the line. Mode 0 is an exact bypass. The line is f32 to match the other
//! built-in chorus's memory, and the taps are linearly interpolated.

use super::super::dmath::{self, clampf};

const LINE: usize = 2048;
const MASK: usize = LINE - 1;
const CENTER_MS: f64 = 5.0;

#[derive(Clone, Debug)]
pub(crate) struct Chorus {
    sample_rate: f64,
    line: [f32; LINE],
    write: usize,
    phase_a: f64,
    phase_b: f64,
    rate_a: f64,
    rate_b: f64,
    center: f64,
    depth: f64,
    wet: f64,
    lp_l: f64,
    lp_r: f64,
    lp_k: f64,
}

impl Chorus {
    pub(crate) fn new(sample_rate: f64) -> Self {
        Self {
            sample_rate,
            line: [0.0; LINE],
            write: 0,
            phase_a: 0.0,
            phase_b: 0.25,
            rate_a: 0.393,
            rate_b: 0.0,
            center: CENTER_MS,
            depth: 0.0,
            wet: 0.0,
            lp_l: 0.0,
            lp_r: 0.0,
            lp_k: dmath::one_pole(1.0 / (core::f64::consts::TAU * 6_500.0), sample_rate),
        }
    }

    pub(crate) fn reset(&mut self) {
        let sr = self.sample_rate;
        *self = Self::new(sr);
    }

    pub(crate) fn control(&mut self, mode: i32, mix: f64, smooth: f64) {
        let (rate_a, rate_b, depth) = motion(mode);
        let wet = if mode <= 0 { 0.0 } else { clampf(mix, 0.0, 1.0) };
        self.rate_a = rate_a;
        self.rate_b = rate_b;
        self.center += (CENTER_MS - self.center) * smooth;
        self.depth += (depth - self.depth) * smooth;
        self.wet += (wet - self.wet) * smooth;
        if (self.wet - wet).abs() < 1.0e-6 {
            self.wet = wet;
        }
        if self.wet < 1.0e-5 {
            self.wet = 0.0;
        }
    }

    pub(crate) fn process(&mut self, left: &mut [f64], right: &mut [f64]) {
        let wet = self.wet;
        let ms = self.sample_rate / 1000.0;
        let center = self.center * ms;
        let depth = self.depth * ms;
        let step_a = self.rate_a / self.sample_rate;
        let step_b = self.rate_b / self.sample_rate;
        let k = self.lp_k;
        let n = left.len().min(right.len());
        for i in 0..n {
            let l = left.get(i).copied().unwrap_or(0.0);
            let r = right.get(i).copied().unwrap_or(0.0);
            let mid = 0.5 * (l + r);
            if let Some(slot) = self.line.get_mut(self.write & MASK) {
                *slot = mid as f32;
            }
            if wet > 0.0 {
                self.phase_a += step_a;
                if self.phase_a >= 1.0 {
                    self.phase_a -= dmath::floor(self.phase_a);
                }
                self.phase_b += step_b;
                if self.phase_b >= 1.0 {
                    self.phase_b -= dmath::floor(self.phase_b);
                }
                let tri_a = 4.0 * (self.phase_a - 0.5).abs() - 1.0;
                let tri_b = if step_b > 0.0 { 4.0 * (self.phase_b - 0.5).abs() - 1.0 } else { 0.0 };
                let mod_l = tri_a + 0.65 * tri_b;
                let mod_r = -tri_a - 0.65 * tri_b;
                let tap_l = self.read(center + depth * mod_l);
                let tap_r = self.read(center + depth * mod_r);
                self.lp_l += (tap_l - self.lp_l) * k;
                self.lp_r += (tap_r - self.lp_r) * k;
                self.lp_l = dmath::flush(self.lp_l);
                self.lp_r = dmath::flush(self.lp_r);
                let keep = 1.0 - 0.18 * wet;
                if let Some(o) = left.get_mut(i) {
                    *o = l * keep + self.lp_l * wet;
                }
                if let Some(o) = right.get_mut(i) {
                    *o = r * keep + self.lp_r * wet;
                }
            }
            self.write = (self.write + 1) & MASK;
        }
    }

    fn read(&self, delay: f64) -> f64 {
        let delay = clampf(delay, 1.0, (LINE - 4) as f64);
        let pos = self.write as f64 + LINE as f64 - delay;
        let i = dmath::floor(pos);
        let frac = pos - i;
        let i = i as usize;
        let a = f64::from(self.line.get(i & MASK).copied().unwrap_or(0.0));
        let b = f64::from(self.line.get((i + 1) & MASK).copied().unwrap_or(0.0));
        a + (b - a) * frac
    }
}

fn motion(mode: i32) -> (f64, f64, f64) {
    match mode {
        1 => (0.393, 0.0, 2.33),
        2 => (0.797, 0.0, 2.33),
        3 => (0.393, 0.797, 1.35),
        _ => (0.393, 0.0, 0.0),
    }
}
