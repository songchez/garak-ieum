//! Ember-RB706 catalog. Ids persist in projects: append only.
//! `src/devices/vintage/params.ts` mirrors ids, order, defaults and ranges.
//!
//! Thirty-two parameters is the instrument limit. One `engine` selector shares the
//! envelope, tone and effect chain between a modal tine, a 2-op FM voice and a
//! subtractive voice, so Phase EP and the other synthesis presets fit in one kind.

use super::super::ParamDef;

const fn d(id: &'static str, default: f64, min: f64, max: f64) -> ParamDef {
    ParamDef { id, default, min, max }
}

/// Defaults are the Ember Phase EP preset (measured Phase EP 2: dark, slow, phaser ≈ 1.25 Hz).
pub const PARAMS: &[ParamDef] = &[
    // `tone` is index 0, like the other vintage instruments: the shared parity scene drives
    // parameter 0 to its maximum, and that must not switch the engine (which clears voices).
    d("tone", -0.55, -1.0, 1.0),
    d("engine", 0.0, 0.0, 2.0),
    d("attack", 0.028, 0.001, 4.0),
    d("decay", 22.0, 0.05, 30.0),
    d("sustain", 1.0, 0.0, 1.0),
    d("release", 0.4, 0.02, 8.0),
    d("dynamics", 0.65, 0.0, 1.0),
    d("drive", 0.06, 0.0, 1.0),
    d("tune", 0.0, -100.0, 100.0),
    d("level", 1.0, 0.0, 2.0),
    d("bark", 0.1, 0.0, 1.0),
    d("bell", 0.08, 0.0, 1.0),
    d("voicing", 0.98, 0.0, 1.0),
    d("hammer", 0.16, 0.0, 1.0),
    d("tonebar", 0.22, 0.0, 1.0),
    d("fmRatio", 2.0, 0.5, 12.0),
    d("fmIndex", 1.5, 0.0, 8.0),
    d("shape", 0.25, 0.0, 1.0),
    d("cutoff", 1800.0, 40.0, 8000.0),
    d("resonance", 0.12, 0.0, 1.0),
    d("envAmount", 0.3, -1.0, 1.0),
    d("phMix", 0.55, 0.0, 1.0),
    d("phRate", 1.25, 0.05, 8.0),
    d("phDepth", 0.72, 0.0, 1.0),
    d("phManual", 1200.0, 80.0, 4000.0),
    d("phFeedback", 0.66, -0.85, 0.85),
    d("phSpread", 158.0, 0.0, 180.0),
    d("chorus", 0.0, 0.0, 3.0),
    d("chorusMix", 0.35, 0.0, 1.0),
    d("tremRate", 4.5, 0.1, 12.0),
    d("tremDepth", 0.0, 0.0, 1.0),
    d("detune", 0.2, 0.0, 1.0),
];

pub(crate) const TONE: usize = 0;
pub(crate) const ENGINE: usize = 1;
pub(crate) const ATTACK: usize = 2;
pub(crate) const DECAY: usize = 3;
pub(crate) const SUSTAIN: usize = 4;
pub(crate) const RELEASE: usize = 5;
pub(crate) const DYNAMICS: usize = 6;
pub(crate) const DRIVE: usize = 7;
pub(crate) const TUNE: usize = 8;
pub(crate) const LEVEL: usize = 9;
pub(crate) const BARK: usize = 10;
pub(crate) const BELL: usize = 11;
pub(crate) const VOICING: usize = 12;
pub(crate) const HAMMER: usize = 13;
pub(crate) const TONEBAR: usize = 14;
pub(crate) const FM_RATIO: usize = 15;
pub(crate) const FM_INDEX: usize = 16;
pub(crate) const SHAPE: usize = 17;
pub(crate) const CUTOFF: usize = 18;
pub(crate) const RESONANCE: usize = 19;
pub(crate) const ENV_AMOUNT: usize = 20;
pub(crate) const PH_MIX: usize = 21;
pub(crate) const PH_RATE: usize = 22;
pub(crate) const PH_DEPTH: usize = 23;
pub(crate) const PH_MANUAL: usize = 24;
pub(crate) const PH_FEEDBACK: usize = 25;
pub(crate) const PH_SPREAD: usize = 26;
pub(crate) const CHORUS: usize = 27;
pub(crate) const CHORUS_MIX: usize = 28;
pub(crate) const TREM_RATE: usize = 29;
pub(crate) const TREM_DEPTH: usize = 30;
pub(crate) const DETUNE: usize = 31;

pub(crate) const N: usize = PARAMS.len();
