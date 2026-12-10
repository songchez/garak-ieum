//! Ember-RB706: one lightweight polysynth for the synthesis presets.
//!
//! `engine` 0 is a modal tine (Ember Phase EP). `engine` 1 is 2-operator FM (Coastline EP,
//! Glass Bells). `engine` 2 is a two-oscillator subtractive voice (poly keys, strings, pad, reed,
//! sequence). All three share one envelope, tone/drive and the phaser → tremolo → chorus chain.
//! Only the selected engine runs. No samples, no allocation, arithmetic only through [`super::dmath`].

mod chorus;
mod params;
mod phaser;
mod tine;

use super::dmath::{self, Noise, clampf};
use super::{Controls, InstrumentEvent, cc, event};
use chorus::Chorus;
pub use params::PARAMS;
use phaser::Phaser;
use tine::Mode;

const VOICES: usize = 16;
const CONTROL: usize = 32;
/// 10–90% of a one-pole rise is τ·ln(9).
const ATTACK_LN9: f64 = 2.197_224_577;
/// −60 dB is about 6.908 time constants.
const T60_TAUS: f64 = 6.907_755_279;

#[derive(Clone, Copy, Debug, PartialEq)]
struct Voice {
    active: bool,
    held: bool,
    sustained: bool,
    released: bool,
    id: i32,
    pitch: u8,
    order: u64,
    velocity: f64,
    amp: f64,
    env: f64,
    /// 0 attack, 1 decay, 2 sustain, 3 release.
    stage: u8,
    modes: [Mode; 6],
    div: [f64; 6],
    w0: f64,
    drive: f64,
    hammer: f64,
    hammer_k: f64,
    hammer_lp: f64,
    car: f64,
    mod_phase: f64,
    mod_prev: f64,
    mod_env: f64,
    phase: f64,
    phase2: f64,
    dt: f64,
    dt2: f64,
    mod_dt: f64,
    g: f64,
    k: f64,
    ic1: f64,
    ic2: f64,
    /// Engine 3: a zone of the bound Rhodes PCM, pitch-shifted.
    samp: bool,
    pos: f64,
    step: f64,
    step_base: f64,
    off: u32,
    len: u32,
    loop_a: u32,
    loop_b: u32,
    zg: f64,
    lp: f64,
    lp_k: f64,
    /// 0..1, how hard the strike is. Opens the high band and a little bark.
    bright: f64,
    drift: f64,
    drift0: f64,
}

impl Default for Voice {
    fn default() -> Self {
        Self {
            active: false,
            held: false,
            sustained: false,
            released: false,
            id: -1,
            pitch: 0,
            order: 0,
            velocity: 0.0,
            amp: 0.0,
            env: 0.0,
            stage: 3,
            modes: [Mode::default(); 6],
            div: [1.0; 6],
            w0: 0.0,
            drive: 0.0,
            hammer: 0.0,
            hammer_k: 0.0,
            hammer_lp: 0.0,
            car: 0.0,
            mod_phase: 0.0,
            mod_prev: 0.0,
            mod_env: 0.0,
            phase: 0.0,
            phase2: 0.0,
            dt: 0.0,
            dt2: 0.0,
            mod_dt: 0.0,
            g: 0.0,
            k: 1.0,
            ic1: 0.0,
            ic2: 0.0,
            samp: false,
            pos: 0.0,
            step: 1.0,
            step_base: 1.0,
            off: 0,
            len: 0,
            loop_a: 0,
            loop_b: 0,
            zg: 1.0,
            lp: 0.0,
            lp_k: 1.0,
            bright: 0.0,
            drift: 0.0,
            drift0: 0.0,
        }
    }
}

/// One zone of the Rhodes sample bank. PCM is mono, packed in the buffer passed to [`Ember::bind_ep`].
#[derive(Clone, Copy, Debug)]
pub struct EpZone {
    pub root: i16,
    pub lo: i16,
    pub hi: i16,
    pub vlo: f32,
    pub vhi: f32,
    pub offset: u32,
    pub frames: u32,
    pub rate: u32,
    pub loop_a: u32,
    pub loop_b: u32,
    pub gain: f32,
    pub tune: f32,
}

#[derive(Clone, Debug)]
pub struct Ember {
    rate: f64,
    p: [f64; params::N],
    voices: [Voice; VOICES],
    order: u64,
    controls: Controls,
    noise: Noise,
    engine: u8,
    pitch_factor: f64,
    bend: f64,
    tone: f64,
    drive: f64,
    level: f64,
    trem_depth: f64,
    attack_k: f64,
    decay_k: f64,
    release_k: f64,
    mod_decay_k: f64,
    hammer_decay: f64,
    bass_k: f64,
    treble_k: f64,
    speaker_k: f64,
    bass_lp: f64,
    treble_lp: f64,
    speaker_lp: f64,
    speaker_lp2: f64,
    /// One-pole state for a fixed ~85 Hz high-pass. Chords in the left hand were sitting on
    /// sub-bass that the tone shelf then boosted; this trims that rumble before the shelves.
    rumble_lp: f64,
    rumble_k: f64,
    trem_phase: f64,
    dc_l: f64,
    dc_r: f64,
    dc_y_l: f64,
    dc_y_r: f64,
    dc_r_coef: f64,
    smooth: f64,
    phaser: Phaser,
    chorus: Chorus,
    until_control: usize,
    /// Bound sample bank (engine 3). Null until [`Self::bind_ep`]. The pointers are only read
    /// during `render`, after the owner has rebound them for this block.
    ep_zones: *const EpZone,
    ep_count: usize,
    ep_pcm: *const f32,
}

fn snap_engine(v: f64) -> u8 {
    let r = dmath::floor(v + 0.5);
    if r <= 0.0 {
        0
    } else if r >= 3.0 {
        3
    } else {
        r as u8
    }
}

fn snap_chorus(v: f64) -> i32 {
    let r = dmath::floor(v + 0.5);
    if r <= 0.0 {
        0
    } else if r >= 3.0 {
        3
    } else {
        r as i32
    }
}

fn env_k(seconds: f64, rate: f64) -> f64 {
    dmath::one_pole(seconds.max(1.0e-4), rate)
}

impl Ember {
    pub fn new(rate: f64, params: &[f64]) -> Self {
        let mut p = [0.0; params::N];
        for (i, (slot, def)) in p.iter_mut().zip(PARAMS).enumerate() {
            *slot = params.get(i).copied().unwrap_or(def.default);
        }
        let engine = snap_engine(p[params::ENGINE]);
        let phaser = Phaser::new(
            rate,
            p[params::PH_MIX],
            p[params::PH_RATE],
            p[params::PH_DEPTH],
            p[params::PH_MANUAL],
            p[params::PH_FEEDBACK],
            p[params::PH_SPREAD],
        );
        let mut ember = Self {
            rate,
            p,
            voices: [Voice::default(); VOICES],
            order: 0,
            controls: Controls::new(),
            noise: Noise(0xEB70_6A11),
            engine,
            pitch_factor: 1.0,
            bend: 0.0,
            tone: p[params::TONE],
            drive: p[params::DRIVE],
            level: p[params::LEVEL],
            trem_depth: p[params::TREM_DEPTH],
            attack_k: 0.0,
            decay_k: 0.0,
            release_k: 0.0,
            mod_decay_k: 0.0,
            hammer_decay: dmath::t60_multiplier(0.014, rate),
            bass_k: dmath::one_pole(1.0 / (core::f64::consts::TAU * 180.0), rate),
            treble_k: dmath::one_pole(1.0 / (core::f64::consts::TAU * 2_200.0), rate),
            speaker_k: 0.0,
            bass_lp: 0.0,
            treble_lp: 0.0,
            speaker_lp: 0.0,
            speaker_lp2: 0.0,
            rumble_lp: 0.0,
            rumble_k: dmath::one_pole(1.0 / (core::f64::consts::TAU * 85.0), rate),
            trem_phase: 0.0,
            dc_l: 0.0,
            dc_r: 0.0,
            dc_y_l: 0.0,
            dc_y_r: 0.0,
            dc_r_coef: 1.0 - core::f64::consts::TAU * 10.0 / rate,
            smooth: dmath::one_pole(0.012, rate / CONTROL as f64),
            phaser,
            chorus: Chorus::new(rate),
            until_control: 0,
            ep_zones: core::ptr::null(),
            ep_count: 0,
            ep_pcm: core::ptr::null(),
        };
        ember.refresh_rates();
        ember.pitch_factor = dmath::exp2(ember.p[params::TUNE] / 1200.0);
        ember.speaker_from_tone(ember.tone);
        ember
    }

    fn refresh_rates(&mut self) {
        let p = &self.p;
        self.attack_k = env_k(p[params::ATTACK] / ATTACK_LN9, self.rate);
        self.decay_k = env_k(p[params::DECAY] / T60_TAUS, self.rate);
        self.release_k = env_k(p[params::RELEASE] / T60_TAUS, self.rate);
        self.mod_decay_k = env_k((p[params::DECAY] * 0.22) / T60_TAUS, self.rate);
    }

    /// Engine 3 with no bank plays the tine, so a project still sounds before samples load.
    fn sounding_engine(&self) -> u8 {
        if self.engine == 3 && self.ep_count > 0 {
            3
        } else if self.engine == 3 {
            0
        } else {
            self.engine
        }
    }

    /// Install the Rhodes bank for this block. `zones` and `pcm` must outlive the next `render`.
    pub fn bind_ep(&mut self, zones: *const EpZone, count: usize, pcm: *const f32) {
        if count == 0 || zones.is_null() || pcm.is_null() {
            self.ep_zones = core::ptr::null();
            self.ep_count = 0;
            self.ep_pcm = core::ptr::null();
        } else {
            self.ep_zones = zones;
            self.ep_count = count;
            self.ep_pcm = pcm;
        }
    }

    fn zone_at(&self, index: usize) -> Option<EpZone> {
        if index >= self.ep_count || self.ep_zones.is_null() {
            return None;
        }
        // The owner rebound these pointers at the start of the block.
        Some(unsafe { *self.ep_zones.add(index) })
    }

    fn pick_zone(&self, pitch: i16, vel: f32) -> Option<EpZone> {
        let mut nearest: Option<(i32, EpZone)> = None;
        let mut matched: Option<(i32, EpZone)> = None;
        for i in 0..self.ep_count {
            let Some(z) = self.zone_at(i) else { continue };
            let dist = i32::from((pitch - z.root).abs());
            if nearest.is_none_or(|(d, _)| dist < d) {
                nearest = Some((dist, z));
            }
            let in_key = pitch >= z.lo && pitch <= z.hi;
            let in_vel = vel + 1.0e-4 >= z.vlo && vel <= z.vhi + 1.0e-4;
            if in_key && in_vel && matched.is_none_or(|(d, _)| dist < d) {
                matched = Some((dist, z));
            }
        }
        matched.or(nearest).map(|(_, z)| z)
    }

    fn speaker_from_tone(&mut self, tone: f64) {
        // Two poles. Tone −1 sits near 260 Hz; tone 0 opens to about 1.8 kHz; tone +1 is bright.
        let fc = (260.0 * dmath::exp2(2.8 * (tone + 1.0))).min(self.rate * 0.42);
        self.speaker_k = dmath::one_pole(1.0 / (core::f64::consts::TAU * fc), self.rate);
    }

    pub fn set_param(&mut self, index: usize, value: f64) {
        if let Some(slot) = self.p.get_mut(index) {
            *slot = value;
        }
        if index == params::ENGINE {
            let next = snap_engine(value);
            if next != self.engine {
                self.engine = next;
                self.voices = [Voice::default(); VOICES];
            }
        }
        if index == params::ATTACK || index == params::DECAY || index == params::RELEASE {
            self.refresh_rates();
        }
        if (index == params::DECAY || index == params::RELEASE) && self.sounding_engine() == 0 {
            self.redamp_all();
        }
    }

    fn redamp_all(&mut self) {
        let p = self.p;
        let rate = self.rate;
        for v in self.voices.iter_mut() {
            if v.active {
                damp_modes(v, &p, rate);
            }
        }
    }

    #[inline(never)]
    pub fn reset(&mut self) {
        let p = self.p;
        self.voices = [Voice::default(); VOICES];
        self.controls = Controls::new();
        self.bend = 0.0;
        self.tone = p[params::TONE];
        self.drive = p[params::DRIVE];
        self.level = p[params::LEVEL];
        self.trem_depth = p[params::TREM_DEPTH];
        self.bass_lp = 0.0;
        self.treble_lp = 0.0;
        self.speaker_lp = 0.0;
        self.speaker_lp2 = 0.0;
        self.rumble_lp = 0.0;
        self.trem_phase = 0.0;
        self.dc_l = 0.0;
        self.dc_r = 0.0;
        self.dc_y_l = 0.0;
        self.dc_y_r = 0.0;
        self.pitch_factor = dmath::exp2(p[params::TUNE] / 1200.0);
        self.engine = snap_engine(p[params::ENGINE]);
        self.phaser.reset(
            p[params::PH_MIX],
            p[params::PH_RATE],
            p[params::PH_DEPTH],
            p[params::PH_MANUAL],
            p[params::PH_FEEDBACK],
            p[params::PH_SPREAD],
        );
        self.chorus.reset();
        self.speaker_from_tone(self.tone);
        self.until_control = 0;
        self.refresh_rates();
    }

    pub fn active_voices(&self) -> usize {
        self.voices.iter().filter(|v| v.active).count()
    }

    pub fn tail_seconds(&self) -> f64 {
        let release = self.p[params::RELEASE];
        let decay = self.p[params::DECAY];
        let sustain = self.p[params::SUSTAIN];
        let attack = self.p[params::ATTACK];
        if self.sounding_engine() == 0 {
            let natural = (decay * tine::shear_ratio(84.0)).min(40.0);
            (release.max(natural) + 0.25).min(30.0)
        } else if self.sounding_engine() == 3 {
            (release + 5.5).min(30.0)
        } else {
            (release.max(decay * (1.0 - sustain)) + attack + 0.05).min(30.0)
        }
    }

    #[inline(never)]
    pub fn handle(&mut self, e: &InstrumentEvent) {
        match e.kind {
            event::NOTE_ON => {
                if e.value > 0.0 {
                    self.note_on(e.pitch.min(127) as u8, f64::from(e.value), e.id);
                } else {
                    self.note_off(e.pitch.min(127) as u8, e.id);
                }
            }
            event::NOTE_OFF => self.note_off(e.pitch.min(127) as u8, e.id),
            event::ALL_NOTES_OFF => {
                self.controls.sustain = false;
                self.release_where(|v| v.active);
            }
            event::CONTROLLER => {
                if e.param == cc::ALL_SOUND_OFF {
                    self.voices = [Voice::default(); VOICES];
                } else if e.param == cc::ALL_NOTES_OFF {
                    self.controls.sustain = false;
                    self.release_where(|v| v.active);
                } else if let Some(down) = self.controls.apply(e.param, f64::from(e.value))
                    && !down
                {
                    self.release_where(|v| v.sustained);
                }
            }
            event::RESET => self.reset(),
            _ => {}
        }
    }

    fn release_where(&mut self, pick: impl Fn(&Voice) -> bool) {
        let p = self.p;
        let rate = self.rate;
        let engine = self.sounding_engine();
        for v in self.voices.iter_mut() {
            if !pick(v) || !v.active {
                continue;
            }
            v.held = false;
            v.sustained = false;
            if v.released {
                continue;
            }
            v.released = true;
            v.stage = 3;
            if engine == 0 {
                damp_modes(v, &p, rate);
            }
        }
    }

    fn pick_voice(&self, pitch: u8) -> usize {
        if let Some(i) = self.voices.iter().position(|v| v.active && v.pitch == pitch) {
            return i;
        }
        if let Some(i) = self.voices.iter().position(|v| !v.active) {
            return i;
        }
        let mut best: Option<(usize, f64)> = None;
        for (i, v) in self.voices.iter().enumerate() {
            if v.released {
                let e = v.env + v.modes.first().map(Mode::energy).unwrap_or(0.0);
                if best.is_none_or(|(_, b)| e < b) {
                    best = Some((i, e));
                }
            }
        }
        if let Some((i, _)) = best {
            return i;
        }
        let mut oldest = (0usize, u64::MAX);
        for (i, v) in self.voices.iter().enumerate() {
            if v.order < oldest.1 {
                oldest = (i, v.order);
            }
        }
        oldest.0
    }

    #[inline(never)]
    fn note_on(&mut self, pitch: u8, velocity: f64, id: i32) {
        let vel = clampf(velocity, 0.0, 1.0);
        let i = self.pick_voice(pitch);
        self.order += 1;
        let same = self.voices.get(i).is_some_and(|v| v.active && v.pitch == pitch);
        let order = self.order;
        let engine = self.sounding_engine();
        let factor = self.pitch_factor;
        let rate = self.rate;
        let p = self.p;
        let zone = if engine == 3 { self.pick_zone(i16::from(pitch), vel as f32) } else { None };
        let Some(v) = self.voices.get_mut(i) else { return };
        if !same {
            *v = Voice::default();
        }
        v.active = true;
        v.held = true;
        v.sustained = false;
        v.released = false;
        v.id = id;
        v.pitch = pitch;
        v.order = order;
        v.velocity = vel;
        let dyned = p[params::DYNAMICS];
        v.amp = (1.0 - dyned) * 0.55 + dyned * dmath::powf(vel.max(1.0e-4), 1.55);
        if v.env < 0.999 {
            v.stage = 0;
        } else if v.stage == 3 {
            v.stage = 2;
        }
        if let Some(z) = zone {
            arm_sample(v, &z, vel, rate, factor);
        } else if engine == 0 {
            excite_tine(v, &p, factor, rate, vel, same);
        } else if engine == 1 && !same {
            v.mod_env = 0.0;
            v.mod_prev = 0.0;
        }
        if engine == 2 && !same {
            v.phase2 = 0.37;
        }
        tune_voice(v, &p, factor, rate, engine);
        if engine == 0 {
            damp_modes(v, &p, rate);
        }
    }

    fn note_off(&mut self, pitch: u8, id: i32) {
        let hit = |v: &Voice| v.active && v.held && if id >= 0 { v.id == id } else { v.pitch == pitch };
        if self.controls.sustain {
            for v in self.voices.iter_mut().filter(|v| hit(v)) {
                v.held = false;
                v.sustained = true;
            }
        } else {
            self.release_where(hit);
        }
    }

    pub fn render(&mut self, left: &mut [f32], right: &mut [f32]) {
        let n = left.len().min(right.len());
        let mut start = 0;
        while start < n {
            if self.until_control == 0 {
                self.control();
                self.until_control = CONTROL;
            }
            let end = (start + self.until_control).min(n);
            if let (Some(l), Some(r)) = (left.get_mut(start..end), right.get_mut(start..end)) {
                self.render_chunk(l, r);
            }
            self.until_control -= end - start;
            start = end;
        }
    }

    fn control(&mut self) {
        self.retire();
        let k = self.smooth;
        let tune = self.p[params::TUNE];
        let tone_target = self.p[params::TONE];
        let drive_target = self.p[params::DRIVE];
        let level_target = self.p[params::LEVEL];
        let trem_target = self.p[params::TREM_DEPTH];
        let ph_mix = self.p[params::PH_MIX];
        let ph_rate = self.p[params::PH_RATE];
        let ph_depth = self.p[params::PH_DEPTH];
        let ph_manual = self.p[params::PH_MANUAL];
        let ph_feedback = self.p[params::PH_FEEDBACK];
        let ph_spread = self.p[params::PH_SPREAD];
        let chorus_mode = snap_chorus(self.p[params::CHORUS]);
        let chorus_mix = self.p[params::CHORUS_MIX];
        self.tone += (tone_target - self.tone) * k;
        self.drive += (drive_target - self.drive) * k;
        self.level += (level_target - self.level) * k;
        let depth = (trem_target + self.controls.modulation() * 0.5).min(1.0);
        self.trem_depth += (depth - self.trem_depth) * k;
        self.speaker_from_tone(self.tone);
        let bend = self.bend + (self.controls.bend - self.bend) * 0.35;
        self.bend = if (bend - self.controls.bend).abs() < 1.0e-4 { self.controls.bend } else { bend };
        let factor = dmath::exp2((self.bend + tune / 100.0) / 12.0);
        self.pitch_factor = factor;
        let engine = self.sounding_engine();
        let rate = self.rate;
        let params = self.p;
        for v in self.voices.iter_mut() {
            if v.active {
                tune_voice(v, &params, factor, rate, engine);
            }
        }
        self.phaser.control(ph_mix, ph_rate, ph_depth, ph_manual, ph_feedback, ph_spread, k);
        self.chorus.control(chorus_mode, chorus_mix, k);
        self.bass_lp = dmath::flush(self.bass_lp);
        self.treble_lp = dmath::flush(self.treble_lp);
        self.speaker_lp = dmath::flush(self.speaker_lp);
        self.speaker_lp2 = dmath::flush(self.speaker_lp2);
        self.rumble_lp = dmath::flush(self.rumble_lp);
    }

    fn retire(&mut self) {
        let engine = self.sounding_engine();
        for v in self.voices.iter_mut() {
            if !v.active {
                continue;
            }
            for m in v.modes.iter_mut() {
                m.flush();
            }
            v.hammer = dmath::flush(v.hammer);
            v.hammer_lp = dmath::flush(v.hammer_lp);
            v.ic1 = dmath::flush(v.ic1);
            v.ic2 = dmath::flush(v.ic2);
            let energy: f64 = v.modes.iter().map(Mode::energy).sum();
            let silent = if v.samp || engine != 0 {
                v.released && v.env < 1.0e-4
            } else {
                v.released && v.env < 1.0e-4 && energy < 1.0e-12 && v.hammer < 1.0e-6
            };
            if silent {
                *v = Voice::default();
            }
        }
    }

    fn render_chunk(&mut self, left: &mut [f32], right: &mut [f32]) {
        let n = left.len().min(right.len()).min(CONTROL);
        let mut mono = [0.0f64; CONTROL];
        let mut lbuf = [0.0f64; CONTROL];
        let mut rbuf = [0.0f64; CONTROL];
        if let Some(m) = mono.get_mut(..n) {
            self.voices_into(m);
            self.tone_drive(m);
        }
        if let (Some(m), Some(lb), Some(rb)) = (mono.get(..n), lbuf.get_mut(..n), rbuf.get_mut(..n)) {
            self.phaser.process(m, lb, rb);
        }
        if let (Some(lb), Some(rb)) = (lbuf.get_mut(..n), rbuf.get_mut(..n)) {
            self.tremolo(lb, rb);
            self.chorus.process(lb, rb);
        }
        if let (Some(lb), Some(rb)) = (lbuf.get(..n), rbuf.get(..n)) {
            self.finish(lb, rb, left, right);
        }
    }

    fn voices_into(&mut self, mono: &mut [f64]) {
        let engine = self.sounding_engine();
        let pcm = self.ep_pcm;
        let attack_k = self.attack_k;
        let decay_k = self.decay_k;
        let release_k = self.release_k;
        let mod_decay_k = self.mod_decay_k;
        let sustain = self.p[params::SUSTAIN];
        let shape = self.p[params::SHAPE];
        let fm_index = self.p[params::FM_INDEX];
        let fm_ratio = self.p[params::FM_RATIO].max(0.5);
        let hammer_decay = self.hammer_decay;
        let mut noise = self.noise;
        for sample in mono.iter_mut() {
            let mut sum = 0.0;
            for v in self.voices.iter_mut() {
                if !v.active {
                    continue;
                }
                let raw = if v.samp {
                    tick_sample(v, pcm)
                } else {
                    match engine {
                        1 => tick_fm(v, fm_index, fm_ratio, attack_k, mod_decay_k),
                        2 => tick_sub(v, shape),
                        _ => tick_tine(v, &mut noise, hammer_decay),
                    }
                };
                tick_env(v, attack_k, decay_k, release_k, sustain);
                sum += raw * v.env * v.amp;
            }
            *sample = sum;
        }
        self.noise = noise;
    }

    fn tone_drive(&mut self, mono: &mut [f64]) {
        let tone = self.tone;
        let low_gain = dmath::exp2(-1.15 * tone);
        let high_gain = dmath::exp2(2.1 * tone);
        let drive = self.drive;
        let g = 1.0 + drive * 2.2;
        let bass_k = self.bass_k;
        let treble_k = self.treble_k;
        let speaker_k = self.speaker_k;
        let rumble_k = self.rumble_k;
        for s in mono.iter_mut() {
            self.rumble_lp += (*s - self.rumble_lp) * rumble_k;
            let hp = *s - self.rumble_lp;
            self.bass_lp += (hp - self.bass_lp) * bass_k;
            let with_low = hp + (low_gain - 1.0) * self.bass_lp;
            self.treble_lp += (with_low - self.treble_lp) * treble_k;
            let y = self.treble_lp + (with_low - self.treble_lp) * high_gain;
            let x = if drive > 1.0e-4 {
                let d = y * g;
                d - drive * d * d * d * 0.1
            } else {
                y
            };
            self.speaker_lp += (x - self.speaker_lp) * speaker_k;
            self.speaker_lp2 += (self.speaker_lp - self.speaker_lp2) * speaker_k;
            *s = self.speaker_lp2;
        }
    }

    fn tremolo(&mut self, left: &mut [f64], right: &mut [f64]) {
        let depth = self.trem_depth;
        let step = self.p[params::TREM_RATE] / self.rate;
        let n = left.len().min(right.len());
        for i in 0..n {
            self.trem_phase += step;
            if self.trem_phase >= 1.0 {
                self.trem_phase -= dmath::floor(self.trem_phase);
            }
            if depth < 1.0e-5 {
                continue;
            }
            let s = dmath::sin_cycles(self.trem_phase);
            let g = 1.0 - depth * 0.45 * (1.0 - s);
            if let Some(l) = left.get_mut(i) {
                *l *= g;
            }
            if let Some(r) = right.get_mut(i) {
                *r *= g;
            }
        }
    }

    fn finish(&mut self, left: &[f64], right: &[f64], out_l: &mut [f32], out_r: &mut [f32]) {
        let gain_target = self.controls.gain_target();
        let gain_k = 1.0 / (0.005 * self.rate).max(1.0);
        let trim = self.level * 0.30;
        let coef = self.dc_r_coef;
        let n = left.len().min(right.len()).min(out_l.len()).min(out_r.len());
        for i in 0..n {
            let x_l = left.get(i).copied().unwrap_or(0.0);
            let x_r = right.get(i).copied().unwrap_or(0.0);
            let y_l = x_l - self.dc_l + coef * self.dc_y_l;
            let y_r = x_r - self.dc_r + coef * self.dc_y_r;
            self.dc_l = x_l;
            self.dc_r = x_r;
            self.dc_y_l = dmath::flush(y_l);
            self.dc_y_r = dmath::flush(y_r);
            self.controls.gain += (gain_target - self.controls.gain) * gain_k;
            let g = trim * self.controls.gain;
            if let Some(o) = out_l.get_mut(i) {
                *o = (y_l * g) as f32;
            }
            if let Some(o) = out_r.get_mut(i) {
                *o = (y_r * g) as f32;
            }
        }
    }
}

fn tick_env(v: &mut Voice, attack_k: f64, decay_k: f64, release_k: f64, sustain: f64) {
    match v.stage {
        0 => {
            v.env += (1.15 - v.env) * attack_k;
            if v.env >= 1.0 {
                v.env = 1.0;
                v.stage = 1;
            }
        }
        1 => {
            v.env += (sustain - v.env) * decay_k;
            if (v.env - sustain).abs() < 1.0e-4 {
                v.env = sustain;
                v.stage = 2;
            }
        }
        2 => v.env += (sustain - v.env) * decay_k,
        _ => {
            v.env -= v.env * release_k;
            if v.env < 1.0e-5 {
                v.env = 0.0;
            }
        }
    }
}

fn detune_cents(pitch: u8) -> f64 {
    let h = u32::from(pitch).wrapping_mul(0x45d9_f3b3) >> 16;
    (f64::from(h & 0xffff) / 65535.0 - 0.5) * 6.0
}

fn arm_sample(v: &mut Voice, z: &EpZone, vel: f64, rate: f64, factor: f64) {
    // A few cents of fixed detune per key, so a chord shimmers instead of stacking identical samples.
    let semis = (f64::from(v.pitch) - f64::from(z.root)) / 12.0
        + (f64::from(z.tune) + detune_cents(v.pitch)) / 1200.0;
    let ratio = dmath::exp2(semis) * f64::from(z.rate.max(1)) / rate;
    // Soft stays round; hard opens past 6 kHz and adds a little edge in tick_sample.
    let fc = 900.0 + 7_200.0 * vel * vel;
    v.samp = true;
    v.pos = 0.0;
    v.step_base = ratio;
    v.step = ratio * factor;
    v.off = z.offset;
    v.len = z.frames;
    v.loop_a = z.loop_a;
    v.loop_b = z.loop_b;
    v.zg = f64::from(z.gain) * 0.42;
    v.lp = 0.0;
    v.lp_k = dmath::one_pole(1.0 / (core::f64::consts::TAU * fc), rate);
    v.bright = vel * vel;
    v.drift = 0.0;
    v.drift0 = (f64::from(v.pitch) * 0.173) % 1.0;
}

fn hermite(xm1: f64, x0: f64, x1: f64, x2: f64, t: f64) -> f64 {
    let c1 = 0.5 * (x1 - xm1);
    let c2 = xm1 - 2.5 * x0 + 2.0 * x1 - 0.5 * x2;
    let c3 = 0.5 * (x2 - xm1) + 1.5 * (x0 - x1);
    x0 + t * (c1 + t * (c2 + t * c3))
}

fn tick_sample(v: &mut Voice, pcm: *const f32) -> f64 {
    if !v.samp || pcm.is_null() || v.len < 2 {
        return 0.0;
    }
    let mut pos = v.pos;
    if v.loop_b > v.loop_a.saturating_add(8) && pos >= f64::from(v.loop_b) {
        let span = f64::from(v.loop_b - v.loop_a);
        pos = f64::from(v.loop_a) + (pos - f64::from(v.loop_b)) % span;
    }
    if pos >= f64::from(v.len.saturating_sub(1)) {
        v.pos = f64::from(v.len);
        v.env = 0.0;
        return 0.0;
    }
    let i = pos as u32;
    let frac = pos - f64::from(i);
    let last = v.len.saturating_sub(1);
    let at = |k: u32| {
        let k = k.min(last);
        unsafe { f64::from(*pcm.add((v.off + k) as usize)) }
    };
    let s = hermite(at(i.saturating_sub(1)), at(i), at(i + 1), at(i + 2), frac);
    v.lp += (s - v.lp) * v.lp_k;
    let hp = s - v.lp;
    // Hard strikes fold the top a little (tine bark) instead of only opening a lowpass.
    let edge = hp - v.bright * hp * hp * hp * 0.22;
    let open = 0.28 + 0.85 * v.bright;
    v.drift += 0.15 / 48_000.0 * (v.step.max(0.25));
    if v.drift >= 1.0 {
        v.drift -= dmath::floor(v.drift);
    }
    let wobble = 1.0 + 0.0007 * dmath::sin_cycles(v.drift + v.drift0);
    v.pos = pos + v.step * wobble;
    (v.lp + open * edge) * v.zg
}

fn tick_tine(v: &mut Voice, noise: &mut Noise, hammer_decay: f64) -> f64 {
    let mut u = 0.0;
    let mut ud = 0.0;
    for (m, div) in v.modes.iter_mut().zip(v.div) {
        let (re, im) = m.tick();
        let d = if div > 0.2 { div } else { 1.0 };
        u += im / d;
        ud += re;
    }
    let mut s = tine::pickup(v.w0, v.drive, u, ud);
    if v.hammer > 1.0e-6 {
        v.hammer_lp += (noise.sample() - v.hammer_lp) * v.hammer_k;
        s += v.hammer_lp * v.hammer;
        v.hammer *= hammer_decay;
    }
    s * 1.0
}

fn tick_fm(v: &mut Voice, index: f64, ratio: f64, attack_k: f64, mod_decay_k: f64) -> f64 {
    if v.stage == 0 {
        v.mod_env += (1.0 - v.mod_env) * attack_k;
    } else {
        v.mod_env -= v.mod_env * mod_decay_k;
        if v.mod_env < 1.0e-5 {
            v.mod_env = 0.0;
        }
    }
    let f0 = v.dt;
    let room = if f0 > 1.0e-6 { ((0.40 / f0) - 1.0) / ratio } else { 0.0 };
    let beta = index * (0.4 + 0.6 * v.velocity) * clampf(room, 0.0, 1.0);
    let fb = 0.2 * (index / 8.0);
    let m = dmath::sin_cycles(v.mod_phase + fb * v.mod_prev);
    v.mod_prev = m;
    v.mod_phase += v.mod_dt;
    if v.mod_phase >= 1.0 {
        v.mod_phase -= dmath::floor(v.mod_phase);
    }
    let y = dmath::sin_cycles(v.car + (beta * v.mod_env) * m / core::f64::consts::TAU);
    v.car += v.dt;
    if v.car >= 1.0 {
        v.car -= dmath::floor(v.car);
    }
    y * 0.48
}

fn tick_sub(v: &mut Voice, shape: f64) -> f64 {
    let shape = clampf(shape, 0.0, 1.0);
    let pw = 0.16 + 0.5 * (1.0 - shape);
    let a = osc(v.phase, v.dt, shape, pw);
    let b = osc(v.phase2, v.dt2, shape, pw);
    v.phase += v.dt;
    if v.phase >= 1.0 {
        v.phase -= dmath::floor(v.phase);
    }
    v.phase2 += v.dt2;
    if v.phase2 >= 1.0 {
        v.phase2 -= dmath::floor(v.phase2);
    }
    let x = (a + 0.82 * b) * 0.62;
    svf_lp(&mut v.ic1, &mut v.ic2, x, v.g, v.k)
}

fn osc(phase: f64, dt: f64, shape: f64, pw: f64) -> f64 {
    let saw = poly_saw(phase, dt);
    if shape < 1.0e-4 {
        return saw;
    }
    let pulse = poly_pulse(phase, dt, pw);
    saw * (1.0 - shape) + pulse * shape
}

#[inline(always)]
fn blep(t: f64, dt: f64) -> f64 {
    if dt <= 1.0e-8 {
        return 0.0;
    }
    if t < dt {
        let x = t / dt;
        x + x - x * x - 1.0
    } else if t > 1.0 - dt {
        let x = (t - 1.0) / dt;
        x * x + x + x + 1.0
    } else {
        0.0
    }
}

fn poly_saw(t: f64, dt: f64) -> f64 {
    2.0 * t - 1.0 - blep(t, dt)
}

fn poly_pulse(t: f64, dt: f64, w: f64) -> f64 {
    let w = clampf(w, 0.05, 0.95);
    let naive = if t < w { 1.0 } else { -1.0 };
    let mut u = t + 1.0 - w;
    if u >= 1.0 {
        u -= 1.0;
    }
    naive + blep(t, dt) - blep(u, dt) - (2.0 * w - 1.0)
}

fn svf_lp(ic1: &mut f64, ic2: &mut f64, v: f64, g: f64, k: f64) -> f64 {
    let denom = 1.0 + g * (g + k);
    if denom <= 1.0e-8 {
        return v;
    }
    let a1 = 1.0 / denom;
    let v3 = v - *ic2;
    let v1 = a1 * *ic1 + g * a1 * v3;
    let v2 = *ic2 + g * v1;
    *ic1 = dmath::flush(2.0 * v1 - *ic1);
    *ic2 = dmath::flush(2.0 * v2 - *ic2);
    v2
}

fn excite_tine(v: &mut Voice, p: &[f64; params::N], factor: f64, rate: f64, vel: f64, same: bool) {
    if !same {
        v.modes = [Mode::default(); 6];
    }
    let f0 = dmath::note_hz(f64::from(v.pitch)) * factor;
    // Soft strikes stay round (low hammer corner, little bell). Hard strikes open the partials.
    let fc = 420.0 + 3_200.0 * vel * vel;
    let amp = (1.0 - p[params::DYNAMICS]) * 0.45 + p[params::DYNAMICS] * dmath::powf(vel.max(1.0e-4), 1.6);
    let bell = p[params::BELL] * (0.12 + 0.88 * vel * vel);
    let tonebar = p[params::TONEBAR];
    let ny = 0.45 * rate;
    for i in 0..6 {
        let ratio = mode_ratio(i, f0, tonebar);
        let freq = f0 * ratio;
        let Some(m) = v.modes.get_mut(i) else { continue };
        if freq >= ny || freq < 1.0 {
            continue;
        }
        let color = if i == 1 {
            tonebar
        } else if i >= 2 {
            bell
        } else {
            1.0
        };
        let sign = tine::STRIKE.get(i).copied().unwrap_or(0.0);
        let w = sign * tine::hammer_weight(freq, fc) * color;
        m.re += amp * w * 0.62;
    }
    let hammer_hz = (700.0 + 16.0 * f64::from(v.pitch)).min(0.3 * rate);
    let add = p[params::HAMMER] * (0.18 + 0.82 * vel * vel) * 0.1;
    v.hammer = (v.hammer + add).min(0.22);
    v.hammer_k = dmath::one_pole(1.0 / (core::f64::consts::TAU * hammer_hz), rate);
    v.w0 = tine::voicing_w0(p[params::VOICING]);
    v.drive = tine::pickup_drive(p[params::BARK], vel, f0, rate);
}

fn mode_ratio(i: usize, f0: f64, tonebar: f64) -> f64 {
    if i == 0 {
        1.0
    } else if i == 1 {
        tonebar_ratio(f0, tonebar)
    } else {
        tine::PARTIALS.get(i - 2).copied().unwrap_or(1.0)
    }
}

fn tonebar_ratio(f0: f64, tonebar: f64) -> f64 {
    if f0 <= 1.0 {
        return 1.0;
    }
    let extra = 0.000_35 * tonebar;
    let hz = 0.08 * tonebar;
    let ftb = (f0 * (1.0 + extra)).max(f0 + hz);
    ftb / f0
}

fn tune_voice(v: &mut Voice, p: &[f64; params::N], factor: f64, rate: f64, engine: u8) {
    if v.samp {
        v.step = v.step_base * factor;
        return;
    }
    let f0 = dmath::note_hz(f64::from(v.pitch)) * factor;
    let dt = (f0 / rate).min(0.45);
    v.dt = dt;
    let cents = p[params::DETUNE] * 14.0;
    v.dt2 = (dt * dmath::exp2(cents / 1200.0)).min(0.45);
    let ratio = p[params::FM_RATIO].max(0.5);
    v.mod_dt = (dt * ratio).min(0.45);
    if engine == 0 {
        let tonebar = p[params::TONEBAR];
        let ny = 0.45 * rate;
        for i in 0..6 {
            let r = mode_ratio(i, f0, tonebar);
            let freq = f0 * r;
            if let Some(slot) = v.div.get_mut(i) {
                *slot = r.max(0.25);
            }
            if let Some(m) = v.modes.get_mut(i) {
                if freq < ny && freq > 1.0 {
                    m.tune(freq / rate);
                } else {
                    *m = Mode::default();
                }
            }
        }
        v.w0 = tine::voicing_w0(p[params::VOICING]);
        v.drive = tine::pickup_drive(p[params::BARK], v.velocity, f0, rate);
    }
    if engine == 2 {
        let env = v.env.max(0.0);
        let oct = p[params::ENV_AMOUNT] * env * 3.2 + 0.4 * (f64::from(v.pitch) - 60.0) / 12.0;
        let bright = 0.62 + 0.95 * p[params::DYNAMICS] * v.velocity * v.velocity;
        let fc = clampf(p[params::CUTOFF] * dmath::exp2(oct) * bright, 28.0, rate * 0.45);
        v.g = dmath::tan_pi(fc / rate);
        v.k = 2.0 - 1.82 * clampf(p[params::RESONANCE], 0.0, 1.0);
    }
}

fn damp_modes(v: &mut Voice, p: &[f64; params::N], rate: f64) {
    let t0 = tine::fundamental_t60(f64::from(v.pitch), p[params::DECAY]);
    let damp = clampf((96.0 - f64::from(v.pitch)) / 12.0, 0.0, 1.0);
    let release = p[params::RELEASE];
    for (m, div) in v.modes.iter_mut().zip(v.div) {
        let mut t = tine::partial_t60(t0, div);
        if v.released && damp > 0.0 {
            t = t * (1.0 - damp) + t.min(release) * damp;
        }
        m.r = dmath::t60_multiplier(t.max(0.02), rate);
    }
}

#[cfg(test)]
mod tests {
    use std::vec::Vec;

    use super::super::test_support::*;
    use super::super::{Instrument, InstrumentKind};
    use super::*;

    fn ember() -> Instrument {
        Instrument::new(InstrumentKind::Ember, 48_000.0)
    }

    fn chord() -> Vec<(u64, InstrumentEvent)> {
        // Held cluster from the measured Phase EP window (D3 F3 A3 D4 E4 F4).
        [50u32, 53, 57, 62, 64, 65]
            .into_iter()
            .enumerate()
            .map(|(i, p)| (0, on(0, p, 0.72, i as i32)))
            .collect()
    }

    #[test]
    fn phase_ep_rings_in_stereo_and_damps() {
        let mut inst = ember();
        let (l, r) = render(&mut inst, 1.6, &[(0, on(0, 60, 0.8, 1)), (48_000, off(0, 60, 1))]);
        assert!(peak(&l[..8_000]) > 0.02, "attack {}", peak(&l[..8_000]));
        assert!(l != r, "phaser should move the image");
        let late = peak(&l[64_000..]);
        assert!(late < peak(&l[..24_000]) * 0.2, "release should fall, late {late}");
        assert!(l.iter().chain(r.iter()).all(|v| v.is_finite()));
    }

    #[test]
    fn velocity_changes_level_and_brightness() {
        let bright = |vel: f32| {
            let mut inst = ember();
            inst.set_param(params::PH_MIX, 0.0);
            inst.set_param(params::TREM_DEPTH, 0.0);
            inst.set_param(params::TONE, 0.15);
            inst.set_param(params::BELL, 0.85);
            inst.set_param(params::BARK, 0.7);
            let (l, _) = render(&mut inst, 0.25, &[(0, on(0, 52, vel, 1))]);
            let body = &l[4_000..10_000];
            let diff: Vec<f32> = body.windows(2).map(|w| w[1] - w[0]).collect();
            (rms(body), rms(&diff) / rms(body).max(1e-9))
        };
        let (soft, soft_b) = bright(0.25);
        let (hard, hard_b) = bright(1.0);
        assert!(hard > soft * 1.8, "level {soft} {hard}");
        assert!(hard_b > soft_b * 1.05, "brightness {soft_b} {hard_b}");
    }

    #[test]
    fn bypassed_effects_are_mono() {
        let mut inst = ember();
        inst.set_param(params::PH_MIX, 0.0);
        inst.set_param(params::CHORUS, 0.0);
        inst.set_param(params::TREM_DEPTH, 0.0);
        let (l, r) = render(&mut inst, 0.4, &[(0, on(0, 60, 0.8, 1))]);
        let diff: f32 = l.iter().zip(&r).skip(8_000).map(|(a, b)| (a - b).abs()).sum();
        assert!(diff < 1.0e-3, "mono diff {diff}");
    }

    #[test]
    fn sustain_pedal_holds_the_note() {
        let mut inst = ember();
        let events = [
            (0, controller(0, cc::SUSTAIN, 1.0)),
            (0, on(0, 64, 0.75, 1)),
            (4_800, off(0, 64, 1)),
            (48_000, controller(0, cc::SUSTAIN, 0.0)),
        ];
        let (l, _) = render(&mut inst, 2.0, &events);
        assert!(rms(&l[20_000..40_000]) > 1.0e-3, "under the pedal");
        assert!(peak(&l[48_000 + 36_000..]) < 0.02, "after pedal up");
    }

    #[test]
    fn fm_and_subtractive_make_sound_and_stay_finite() {
        for (engine, extra) in [(1.0, params::FM_INDEX), (2.0, params::CUTOFF)] {
            let mut inst = ember();
            inst.set_param(params::ENGINE, engine);
            inst.set_param(params::TONE, 0.1);
            inst.set_param(params::PH_MIX, 0.0);
            inst.set_param(params::SUSTAIN, 0.6);
            inst.set_param(params::DECAY, 0.8);
            inst.set_param(extra, if engine == 1.0 { 2.5 } else { 1_400.0 });
            let (l, r) = render(&mut inst, 0.5, &[(0, on(0, 64, 0.8, 1)), (0, on(0, 67, 0.7, 2))]);
            assert!(peak(&l) > 0.01, "engine {engine} silent {}", peak(&l));
            assert!(l.iter().chain(r.iter()).all(|v| v.is_finite()));
            assert!(peak(&l) < 2.0, "engine {engine} peak {}", peak(&l));
        }
    }

    /// Same load as the C++ gate: 8 held voices, subtractive + chorus + phaser, 48 kHz.
    /// Ignored in the default suite; `cargo test --release … cpu_budget -- --ignored` prints the percent.
    #[test]
    #[ignore = "timed against one core; the enforced gate is native/tests/rust_instrument_test.cpp"]
    fn cpu_budget_eight_voices() {
        let mut inst = ember();
        inst.set_param(params::ENGINE, 2.0);
        inst.set_param(params::SUSTAIN, 1.0);
        inst.set_param(params::DECAY, 8.0);
        inst.set_param(params::SHAPE, 0.5);
        inst.set_param(params::CUTOFF, 3000.0);
        inst.set_param(params::RESONANCE, 0.85);
        inst.set_param(params::CHORUS, 3.0);
        inst.set_param(params::CHORUS_MIX, 1.0);
        inst.set_param(params::PH_MIX, 1.0);
        inst.set_param(params::PH_FEEDBACK, 0.8);
        inst.set_param(params::DETUNE, 1.0);
        let notes: Vec<_> = (0..8u32).map(|i| (0, on(0, 40 + i * 5, 0.8, i as i32))).collect();
        let _ = render(&mut inst, 0.3, &notes);
        let started = std::time::Instant::now();
        let seconds = 4.0;
        let _ = render(&mut inst, seconds, &[]);
        let elapsed = started.elapsed().as_secs_f64();
        let percent = elapsed / seconds * 100.0;
        std::println!("ember worst-case 8 voices: {percent:.2}% of one core");
        assert!(percent < 3.0, "{percent:.2}%");
    }

    #[test]
    fn sampled_engine_plays_a_bound_zone_through_the_phaser() {
        let mut inst = ember();
        let sr = 48_000u32;
        let mut pcm = std::vec![0.0f32; sr as usize];
        for (i, s) in pcm.iter_mut().enumerate() {
            *s = (i as f32 * 0.09).sin() * 0.5;
        }
        let zone = EpZone {
            root: 60,
            lo: 0,
            hi: 127,
            vlo: 0.0,
            vhi: 1.0,
            offset: 0,
            frames: sr,
            rate: sr,
            loop_a: 0,
            loop_b: 0,
            gain: 1.0,
            tune: 0.0,
        };
        inst.bind_ep(core::ptr::from_ref(&zone), 1, pcm.as_ptr());
        let (l, r) = render(&mut inst, 0.35, &[(0, on(0, 60, 0.85, 1))]);
        assert!(peak(&l) > 0.008, "silent {}", peak(&l));
        assert!(l != r, "phaser should move the image");
        assert!(l.iter().chain(r.iter()).all(|v| v.is_finite()));
    }

    #[test]
    fn phase_ep_chord_sits_near_the_measured_tone() {
        let mut inst = ember();
        let events = chord();
        let (l, r) = render(&mut inst, 3.2, &events);
        let start = 48_000usize;
        let end = 96_000usize;
        let centroid = spectral_centroid(&l[start..end], 48_000.0);
        let rolloff = spectral_rolloff(&l[start..end], 48_000.0, 0.85);
        let corr = correlation(&l[start..end], &r[start..end]);
        let slope = db_per_sec(&l, 48_000.0);
        std::println!(
            "phase-ep centroid {centroid:.1} Hz rolloff {rolloff:.1} corr {corr:.3} slope {slope:.2} dB/s peak {}",
            peak(&l)
        );
        // Power centroid of this mid cluster sits on the fundamentals. The reference 361 Hz is the
        // median of a whole performance that reaches up to G5, so the gate is "dark and stable",
        // not that one voicing equals the performance median.
        assert!((140.0..340.0).contains(&centroid), "centroid {centroid}");
        assert!((180.0..650.0).contains(&rolloff), "rolloff {rolloff}");
        assert!((0.48..0.82).contains(&corr), "correlation {corr}");
        assert!((-3.6..-1.8).contains(&slope), "slope {slope}");
        assert!(peak(&l) < 1.2 && peak(&l) > 0.04, "peak {}", peak(&l));
    }

    fn spectral_centroid(x: &[f32], sr: f64) -> f64 {
        let n = 4096usize;
        let from = x.len() / 5;
        let (mut num, mut den) = (0.0, 0.0);
        let max_k = ((4_000.0 / sr) * n as f64) as usize;
        for k in 1..max_k {
            let w = core::f64::consts::TAU * k as f64 / n as f64;
            let (mut re, mut im) = (0.0, 0.0);
            for (i, s) in x.get(from..from + n).unwrap_or(&[]).iter().enumerate() {
                let p = w * i as f64;
                re += f64::from(*s) * p.cos();
                im += f64::from(*s) * p.sin();
            }
            let power = re * re + im * im;
            let f = k as f64 * sr / n as f64;
            num += f * power;
            den += power;
        }
        if den < 1.0e-12 { 0.0 } else { num / den }
    }

    fn spectral_rolloff(x: &[f32], sr: f64, frac: f64) -> f64 {
        let n = 4096usize;
        let from = x.len() / 5;
        let max_k = ((6_000.0 / sr) * n as f64) as usize;
        let mut mags = std::vec::Vec::with_capacity(max_k);
        let mut total = 0.0;
        for k in 1..max_k {
            let w = core::f64::consts::TAU * k as f64 / n as f64;
            let (mut re, mut im) = (0.0, 0.0);
            for (i, s) in x.get(from..from + n).unwrap_or(&[]).iter().enumerate() {
                let p = w * i as f64;
                re += f64::from(*s) * p.cos();
                im += f64::from(*s) * p.sin();
            }
            let power = re * re + im * im;
            total += power;
            mags.push(power);
        }
        let mut acc = 0.0;
        for (k, mag) in mags.iter().enumerate() {
            acc += mag;
            if acc >= total * frac {
                return (k + 1) as f64 * sr / n as f64;
            }
        }
        0.0
    }

    fn correlation(l: &[f32], r: &[f32]) -> f64 {
        let n = l.len().min(r.len()).max(1) as f64;
        let (mut ml, mut mr) = (0.0, 0.0);
        for i in 0..l.len().min(r.len()) {
            ml += f64::from(l[i]);
            mr += f64::from(r[i]);
        }
        ml /= n;
        mr /= n;
        let (mut num, mut dl, mut dr) = (0.0, 0.0, 0.0);
        for i in 0..l.len().min(r.len()) {
            let a = f64::from(l[i]) - ml;
            let b = f64::from(r[i]) - mr;
            num += a * b;
            dl += a * a;
            dr += b * b;
        }
        num / (dl.sqrt() * dr.sqrt() + 1.0e-12)
    }

    fn db_per_sec(x: &[f32], sr: f64) -> f64 {
        let win = (0.4 * sr) as usize;
        let mut db = std::vec::Vec::new();
        let mut at = (0.6 * sr) as usize;
        let last = x.len().saturating_sub(win);
        while at < last && db.len() < 6 {
            let e = rms(&x[at..at + win]).max(1e-12);
            db.push(20.0 * e.log10());
            at += win;
        }
        if db.len() < 2 {
            return 0.0;
        }
        let n = db.len() as f64;
        (db[db.len() - 1] - db[0]) / ((n - 1.0) * 0.4)
    }
}
