//! Two `f64` lanes, one per channel, for kernels whose left and right paths are independent chains
//! of the same operations (the drive's oversampling filters, the phaser's all-pass ladder).
//!
//! Each lane computes exactly what the scalar code computes for its channel: the same operations in
//! the same order, IEEE `mul` / `add` / `sub` / `div` with one rounding each and never fused, so the
//! output is bit-identical to running the channels one after the other (the C++ kernels' order).
//! Fused multiply-add (`fma`, `mul_add`, NEON `vmla` / `vfma`, SSE `fmadd`) is not used: one
//! rounding would disagree with the scalar `a * b + c`.
//!
//! Where the baseline target has a two-wide `f64` instruction, one instruction does both channels:
//! - **wasm32** `simd128` (`f64x2`), on by default in `rust/.cargo/config.toml`. The value is a
//!   `v128` (the wasm ABI already requires that alignment).
//! - **aarch64** NEON and **x86_64** SSE2. The bits stay in a `[f64; 2]` (align 8), the same layout
//!   as the scalar pair. The effect object is caller-owned (`garak_rs_fx_align`) and is moved
//!   through the engine graph; storing an `__m128d` / `float64x2_t` raised that object's alignment
//!   to 16 and Windows faulted on the aligned move. Each operation loads with an unaligned move
//!   (`movupd`, or a NEON lane insert), computes, and stores the bits back. SSE2 is baseline on
//!   every x86_64 target. Two lanes are a 128-bit vector; AVX does not make the pair wider. When a
//!   build also enables AVX, LLVM encodes these SSE2 intrinsics with the VEX prefix (`vmulpd` /
//!   `vaddpd`), still two lanes and still not fused.
//!
//! Any other target keeps two scalar operations, which is what the desktop kernels did before.
#![allow(clippy::should_implement_trait)]

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod imp {
    use core::arch::wasm32::{
        f64x2, f64x2_abs, f64x2_add, f64x2_div, f64x2_extract_lane, f64x2_lt, f64x2_mul, f64x2_splat,
        f64x2_sub, v128, v128_andnot,
    };

    #[derive(Clone, Copy)]
    pub struct F2(v128);

    impl F2 {
        #[inline(always)]
        pub fn new(a: f64, b: f64) -> Self {
            Self(f64x2(a, b))
        }
        #[inline(always)]
        pub fn splat(x: f64) -> Self {
            Self(f64x2_splat(x))
        }
        #[inline(always)]
        pub fn lanes(self) -> [f64; 2] {
            [f64x2_extract_lane::<0>(self.0), f64x2_extract_lane::<1>(self.0)]
        }
        #[inline(always)]
        pub fn add(self, o: Self) -> Self {
            Self(f64x2_add(self.0, o.0))
        }
        #[inline(always)]
        pub fn sub(self, o: Self) -> Self {
            Self(f64x2_sub(self.0, o.0))
        }
        #[inline(always)]
        pub fn mul(self, o: Self) -> Self {
            Self(f64x2_mul(self.0, o.0))
        }
        #[inline(always)]
        pub fn div(self, o: Self) -> Self {
            Self(f64x2_div(self.0, o.0))
        }
        /// Each lane, or 0.0 where `|lane| < limit` (the kernels' denormal flush).
        #[inline(always)]
        pub fn flush_below(self, limit: f64) -> Self {
            Self(v128_andnot(self.0, f64x2_lt(f64x2_abs(self.0), f64x2_splat(limit))))
        }
    }
}

/// AArch64 Advanced SIMD. `f64` vectors are part of baseline NEON, not an optional extension.
/// The value itself stays two `f64`s so the effect object keeps its align-8 layout.
#[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
mod imp {
    use core::arch::aarch64::{
        float64x2_t, vabsq_f64, vaddq_f64, vbslq_f64, vcltq_f64, vdivq_f64, vdupq_n_f64, vgetq_lane_f64,
        vmulq_f64, vsetq_lane_f64, vsubq_f64,
    };

    #[derive(Clone, Copy)]
    pub struct F2([f64; 2]);

    const _: () = assert!(core::mem::align_of::<F2>() == core::mem::align_of::<f64>());
    const _: () = assert!(core::mem::size_of::<F2>() == 16);

    impl F2 {
        #[inline(always)]
        fn load(self) -> float64x2_t {
            let [a, b] = self.0;
            // SAFETY: baseline `neon`. Lane 0 is `a`, lane 1 is `b`. The insert copies bits.
            unsafe { vsetq_lane_f64::<1>(b, vdupq_n_f64(a)) }
        }
        #[inline(always)]
        fn store(v: float64x2_t) -> Self {
            // SAFETY: baseline `neon`. Extracts lane bits, no rounding.
            unsafe { Self([vgetq_lane_f64::<0>(v), vgetq_lane_f64::<1>(v)]) }
        }
        #[inline(always)]
        pub fn new(a: f64, b: f64) -> Self {
            Self([a, b])
        }
        #[inline(always)]
        pub fn splat(x: f64) -> Self {
            Self([x, x])
        }
        #[inline(always)]
        pub fn lanes(self) -> [f64; 2] {
            self.0
        }
        #[inline(always)]
        pub fn add(self, o: Self) -> Self {
            // SAFETY: baseline `neon`. `vadd` is IEEE add, one rounding, not a fused multiply-add.
            unsafe { Self::store(vaddq_f64(self.load(), o.load())) }
        }
        #[inline(always)]
        pub fn sub(self, o: Self) -> Self {
            // SAFETY: baseline `neon`. `vsub` is IEEE sub, one rounding.
            unsafe { Self::store(vsubq_f64(self.load(), o.load())) }
        }
        #[inline(always)]
        pub fn mul(self, o: Self) -> Self {
            // SAFETY: baseline `neon`. `vmul` is IEEE mul, one rounding. Not `vmla` / `vfma`.
            unsafe { Self::store(vmulq_f64(self.load(), o.load())) }
        }
        #[inline(always)]
        pub fn div(self, o: Self) -> Self {
            // SAFETY: baseline `neon`. `vdiv` is IEEE div, one rounding.
            unsafe { Self::store(vdivq_f64(self.load(), o.load())) }
        }
        /// Each lane, or +0.0 where `|lane| < limit` (the kernels' denormal flush).
        #[inline(always)]
        pub fn flush_below(self, limit: f64) -> Self {
            // SAFETY: baseline `neon`. `vabs` clears the sign bit (same as `f64::abs` for the
            // comparison), `vclt` is a strict IEEE `<` (false on NaN, false when equal), and
            // `vbsl` is bitwise: the original lane where the compare is false, else +0.0.
            unsafe {
                let v = self.load();
                let mask = vcltq_f64(vabsq_f64(v), vdupq_n_f64(limit));
                Self::store(vbslq_f64(mask, vdupq_n_f64(0.0), v))
            }
        }
    }
}

/// x86_64 SSE2. The value stays two `f64`s; `__m128d` is only the register the operation uses.
#[cfg(all(target_arch = "x86_64", target_feature = "sse2"))]
mod imp {
    use core::arch::x86_64::{
        __m128d, _mm_add_pd, _mm_andnot_pd, _mm_cmplt_pd, _mm_div_pd, _mm_loadu_pd, _mm_mul_pd, _mm_set1_pd,
        _mm_storeu_pd, _mm_sub_pd,
    };

    #[derive(Clone, Copy)]
    pub struct F2([f64; 2]);

    const _: () = assert!(core::mem::align_of::<F2>() == core::mem::align_of::<f64>());
    const _: () = assert!(core::mem::size_of::<F2>() == 16);

    impl F2 {
        #[inline(always)]
        fn load(self) -> __m128d {
            // SAFETY: baseline `sse2`. `movupd` loads both lanes from an align-8 pair. Lane 0 is
            // the first `f64`. The move copies bits.
            unsafe { _mm_loadu_pd(self.0.as_ptr()) }
        }
        #[inline(always)]
        fn store(v: __m128d) -> Self {
            let mut lanes = [0.0; 2];
            // SAFETY: baseline `sse2`. `movupd` writes both lanes back, no rounding.
            unsafe { _mm_storeu_pd(lanes.as_mut_ptr(), v) };
            Self(lanes)
        }
        #[inline(always)]
        pub fn new(a: f64, b: f64) -> Self {
            Self([a, b])
        }
        #[inline(always)]
        pub fn splat(x: f64) -> Self {
            Self([x, x])
        }
        #[inline(always)]
        pub fn lanes(self) -> [f64; 2] {
            self.0
        }
        #[inline(always)]
        pub fn add(self, o: Self) -> Self {
            // SAFETY: baseline `sse2`. `addpd` is IEEE add, one rounding, not `fmadd`.
            unsafe { Self::store(_mm_add_pd(self.load(), o.load())) }
        }
        #[inline(always)]
        pub fn sub(self, o: Self) -> Self {
            // SAFETY: baseline `sse2`. `subpd` is IEEE sub, one rounding.
            unsafe { Self::store(_mm_sub_pd(self.load(), o.load())) }
        }
        #[inline(always)]
        pub fn mul(self, o: Self) -> Self {
            // SAFETY: baseline `sse2`. `mulpd` is IEEE mul, one rounding. Not `fmadd`.
            unsafe { Self::store(_mm_mul_pd(self.load(), o.load())) }
        }
        #[inline(always)]
        pub fn div(self, o: Self) -> Self {
            // SAFETY: baseline `sse2`. `divpd` is IEEE div, one rounding.
            unsafe { Self::store(_mm_div_pd(self.load(), o.load())) }
        }
        /// Each lane, or +0.0 where `|lane| < limit` (the kernels' denormal flush).
        #[inline(always)]
        pub fn flush_below(self, limit: f64) -> Self {
            // SAFETY: baseline `sse2`. Clearing the IEEE sign bit is `f64::abs` for the comparison
            // (NaN payloads are only compared, and a NaN compare is false, so the stored lane is
            // kept intact). `cmplt` is a strict IEEE `<`. `andnot(mask, v)` is `v` where the
            // compare is false and +0.0 where it is true.
            unsafe {
                let v = self.load();
                let abs = _mm_andnot_pd(_mm_set1_pd(-0.0), v);
                let mask = _mm_cmplt_pd(abs, _mm_set1_pd(limit));
                Self::store(_mm_andnot_pd(mask, v))
            }
        }
    }
}

#[cfg(not(any(
    all(target_arch = "wasm32", target_feature = "simd128"),
    all(target_arch = "aarch64", target_feature = "neon"),
    all(target_arch = "x86_64", target_feature = "sse2"),
)))]
mod imp {
    #[derive(Clone, Copy)]
    pub struct F2([f64; 2]);

    impl F2 {
        #[inline(always)]
        pub fn new(a: f64, b: f64) -> Self {
            Self([a, b])
        }
        #[inline(always)]
        pub fn splat(x: f64) -> Self {
            Self([x, x])
        }
        #[inline(always)]
        pub fn lanes(self) -> [f64; 2] {
            self.0
        }
        #[inline(always)]
        pub fn add(self, o: Self) -> Self {
            Self([self.0[0] + o.0[0], self.0[1] + o.0[1]])
        }
        #[inline(always)]
        pub fn sub(self, o: Self) -> Self {
            Self([self.0[0] - o.0[0], self.0[1] - o.0[1]])
        }
        #[inline(always)]
        pub fn mul(self, o: Self) -> Self {
            Self([self.0[0] * o.0[0], self.0[1] * o.0[1]])
        }
        #[inline(always)]
        pub fn div(self, o: Self) -> Self {
            Self([self.0[0] / o.0[0], self.0[1] / o.0[1]])
        }
        #[inline(always)]
        pub fn flush_below(self, limit: f64) -> Self {
            let f = |x: f64| if x.abs() < limit { 0.0 } else { x };
            Self([f(self.0[0]), f(self.0[1])])
        }
    }
}

pub use imp::F2;

impl Default for F2 {
    fn default() -> Self {
        Self::splat(0.0)
    }
}

impl core::fmt::Debug for F2 {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_tuple("F2").field(&self.lanes()).finish()
    }
}

#[cfg(test)]
mod tests {
    use super::F2;

    fn assert_bits(got: [f64; 2], exp0: f64, exp1: f64) {
        assert_eq!(
            got[0].to_bits(),
            exp0.to_bits(),
            "lane 0: got {} ({:#x}) expected {} ({:#x})",
            got[0],
            got[0].to_bits(),
            exp0,
            exp0.to_bits()
        );
        assert_eq!(
            got[1].to_bits(),
            exp1.to_bits(),
            "lane 1: got {} ({:#x}) expected {} ({:#x})",
            got[1],
            got[1].to_bits(),
            exp1,
            exp1.to_bits()
        );
    }

    /// The scalar expressions are the baseline. Rust does not contract `a * b + c`, so these bits
    /// are the two-rounding result the kernels promised, on every target.
    fn samples() -> [f64; 24] {
        [
            0.0,
            -0.0,
            1.0,
            -1.0,
            0.1,
            -3.7,
            1.3,
            2.9,
            0.5,
            2.0,
            1e-30,
            -1e-30,
            1e-31,
            -1e-31,
            1e-29,
            f64::MIN_POSITIVE,
            f64::EPSILON,
            1.0 + f64::EPSILON,
            f64::MAX,
            f64::MIN,
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::from_bits(1),
            f64::from_bits(0x8000_0000_0000_0001),
        ]
    }

    #[test]
    fn lanes_match_scalar_bits() {
        let values = samples();
        for &a0 in &values {
            for &a1 in &values {
                let [x, y] = F2::new(a0, a1).lanes();
                assert_eq!(x.to_bits(), a0.to_bits(), "new/lanes dropped lane 0");
                assert_eq!(y.to_bits(), a1.to_bits(), "new/lanes dropped lane 1");
                let [s0, s1] = F2::splat(a0).lanes();
                assert_eq!(s0.to_bits(), a0.to_bits());
                assert_eq!(s1.to_bits(), a0.to_bits());
            }
        }
        let [z0, z1] = F2::default().lanes();
        assert_eq!(z0.to_bits(), 0.0f64.to_bits());
        assert_eq!(z1.to_bits(), 0.0f64.to_bits());

        let flush = |x: f64, limit: f64| if x.abs() < limit { 0.0 } else { x };
        for &a0 in &values {
            for &a1 in &values {
                for &b0 in &values {
                    for &b1 in &values {
                        let (a, b) = (F2::new(a0, a1), F2::new(b0, b1));
                        assert_bits(a.add(b).lanes(), a0 + b0, a1 + b1);
                        assert_bits(a.sub(b).lanes(), a0 - b0, a1 - b1);
                        assert_bits(a.mul(b).lanes(), a0 * b0, a1 * b1);
                        assert_bits(a.div(b).lanes(), a0 / b0, a1 / b1);
                    }
                }
                for &limit in &[1e-30, 0.0, 1.0] {
                    assert_bits(
                        F2::new(a0, a1).flush_below(limit).lanes(),
                        flush(a0, limit),
                        flush(a1, limit),
                    );
                }
            }
        }

        // NaN payloads and signs have to survive a round-trip and a flush that does not fire.
        for bits in [0x7ff8_0000_0000_0001, 0xfff8_0000_0000_00ab, f64::NAN.to_bits()] {
            let nan = f64::from_bits(bits);
            let [x, y] = F2::new(nan, -0.0).lanes();
            assert_eq!(x.to_bits(), bits);
            assert_eq!(y.to_bits(), (-0.0f64).to_bits());
            let [f0, f1] = F2::new(nan, -2.0).flush_below(1e-30).lanes();
            assert_eq!(f0.to_bits(), bits, "flush must keep a NaN it does not consider small");
            assert_eq!(f1.to_bits(), (-2.0f64).to_bits());
        }
    }

    #[test]
    fn mul_add_chains_are_not_fused() {
        // `acc + (c * s)` is the drive FIR. `y - (a * out)` is one phaser all-pass stage.
        // Each pair below is a case where one fused rounding differs from the scalar two-rounding
        // result, so a backend that emitted `fmadd` would fail `to_bits`.
        // (acc, c, s). `0.1 * 0.1 + -0.01` is the usual case where one fused rounding leaves a
        // different bit than rounding the product first.
        let fir: [(f64, f64, f64); 3] = [(-0.01, 0.1, 0.1), (0.1, 0.1, 0.1), (0.01, 0.1, 0.1)];
        let mut fir_differs = false;
        for &(acc, c, s) in &fir {
            let separate = acc + c * s;
            let fused = c.mul_add(s, acc);
            fir_differs |= separate.to_bits() != fused.to_bits();
            let got = F2::new(acc, -acc).add(F2::new(c, c).mul(F2::new(s, -s)));
            assert_bits(got.lanes(), separate, -acc + c * -s);
        }
        assert!(fir_differs, "FIR test vectors must distinguish FMA from a separate mul and add");

        // (y, a, out). `0.1 - 0.1 * 0.1` likewise disagrees with a fused `y - a * out`.
        let stage: [(f64, f64, f64); 3] = [(0.1, 0.1, 0.1), (-0.1, 0.1, 0.1), (0.01, 0.1, 0.1)];
        let mut stage_differs = false;
        for &(y, a, out) in &stage {
            let separate = y - a * out;
            let fused = (-a).mul_add(out, y);
            stage_differs |= separate.to_bits() != fused.to_bits();
            let got = F2::new(y, y).sub(F2::new(a, -a).mul(F2::new(out, out)));
            assert_bits(got.lanes(), separate, y - -a * out);
        }
        assert!(stage_differs, "all-pass test vectors must distinguish FMA from a separate mul and sub");
    }
}
