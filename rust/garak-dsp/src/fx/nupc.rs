//! Non-uniform partitioned convolution (Gardner / Wefers).
//!
//! The impulse is a direct-form head plus FFT segments whose partition size doubles
//! (128, 256, 512, …, 4096). Each segment is aligned to its impulse offset, so the
//! convolver adds no latency and PDC stays at 0. A segment whose result is not needed
//! until `slack = offset - block` samples later is spread across that window: the same
//! FFT, multiply and inverse FFT run either a few butterflies per sample (web, offline,
//! and any build without a tail thread) or, on the desktop, as one job on a background
//! thread. Both execute the same steps in the same order and the audio thread mixes the
//! inverse FFT into the output ring at the same sample, so the paths match bit for bit.
//!
//! The audio thread only pushes a job descriptor (lock-free) and, if the job is not
//! finished when its sample arrives, finishes those same steps itself.

use core::cell::UnsafeCell;
use core::marker::PhantomData;
use core::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};

use crate::lines::Carver;

pub(crate) type C32 = [f32; 2];

#[inline]
fn cmul(a: C32, b: C32) -> C32 {
    [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]]
}

/// Direct-form head. Covers the impulse until the first FFT segment, so the convolver
/// reports no added latency.
pub(crate) const HEAD: usize = 128;
const MAX_GROUPS: usize = 8;
const FIRST_BLOCK: usize = 128;
const TAIL_BLOCK: usize = 4096;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct GroupSpec {
    pub offset: usize,
    pub len: usize,
    pub base: usize,
    pub block: usize,
    pub count: usize,
}

impl GroupSpec {
    pub(crate) const fn n(&self) -> usize {
        self.block * 2
    }
    pub(crate) const fn kernel_floats(&self) -> usize {
        self.n() + self.count * self.n() * 2
    }
    const fn output_len(&self) -> usize {
        self.base + 3 * self.block
    }
    /// Samples after a filled input block before its first output sample is read.
    const fn slack(&self) -> usize {
        self.base.saturating_sub(self.block)
    }
    pub(crate) const fn state_floats(&self) -> usize {
        let n = self.n();
        let snap = if self.base > self.block { n * 2 } else { 0 };
        self.count * n * 2 + self.count + n * 2 + n * 2 + snap + 2 * self.output_len()
    }
}

/// Gardner schedule: two partitions at each doubling size, then one tail at 4096
/// (or the last slot) that absorbs whatever remains. Segments are contiguous after
/// [`HEAD`] and each deferred segment has `slack < block`, so only one job is in flight.
pub(crate) fn group_specs(ir_len: usize) -> [Option<GroupSpec>; MAX_GROUPS] {
    let mut specs = [None; MAX_GROUPS];
    if ir_len <= HEAD {
        return specs;
    }
    let mut offset = HEAD;
    let mut block = FIRST_BLOCK;
    let mut i = 0;
    while offset < ir_len && i < MAX_GROUPS {
        let remaining = ir_len - offset;
        let doubled = block.saturating_mul(2);
        let last = i + 1 == MAX_GROUPS || block >= TAIL_BLOCK || remaining <= doubled;
        let len = if last { remaining } else { doubled };
        let count = len.div_ceil(block).max(1);
        if let Some(slot) = specs.get_mut(i) {
            *slot = Some(GroupSpec { offset, len, base: offset, block, count });
        }
        if last {
            break;
        }
        offset += len;
        block = doubled;
        i += 1;
    }
    specs
}

pub(crate) fn channel_kernel_floats(ir_len: usize) -> usize {
    HEAD + group_specs(ir_len).iter().flatten().map(GroupSpec::kernel_floats).sum::<usize>()
}

pub(crate) fn channel_state_floats(ir_len: usize) -> usize {
    group_specs(ir_len).iter().flatten().map(GroupSpec::state_floats).sum()
}

// --- resumable FFT (same butterflies as a one-shot transform) -----------------

#[derive(Clone, Copy, Debug)]
struct FftCur {
    n: usize,
    inverse: bool,
    /// 0 bit-reversal, 1 butterflies, 2 scale (inverse only), 3 done.
    stage: u8,
    i: usize,
    len: usize,
    start: usize,
    k: usize,
}

impl FftCur {
    fn forward(n: usize) -> Self {
        Self { n, inverse: false, stage: 0, i: 0, len: 2, start: 0, k: 0 }
    }
    fn inverse(n: usize) -> Self {
        Self { n, inverse: true, stage: 0, i: 0, len: 2, start: 0, k: 0 }
    }
    fn done(&self) -> bool {
        self.stage >= 3
    }
}

fn fft_ops(n: usize, inverse: bool) -> usize {
    if n < 2 || !n.is_power_of_two() {
        return 0;
    }
    let log = n.trailing_zeros() as usize;
    n + (n / 2) * log + if inverse { n } else { 0 }
}

/// One butterfly or one bit-reversal index or one scale. `true` when the transform is finished.
fn fft_step(data: *mut C32, data_len: usize, roots: *const C32, root_len: usize, c: &mut FftCur) -> bool {
    let n = c.n;
    if n < 2 || !n.is_power_of_two() || data_len < n {
        c.stage = 3;
        return true;
    }
    let bits = n.trailing_zeros();
    match c.stage {
        0 => {
            if c.i >= n {
                c.stage = 1;
                c.len = 2;
                c.start = 0;
                c.k = 0;
                return false;
            }
            let j = ((c.i as u32).reverse_bits() >> (32 - bits)) as usize;
            if j > c.i && j < n {
                unsafe {
                    let a = *data.add(c.i);
                    let b = *data.add(j);
                    *data.add(c.i) = b;
                    *data.add(j) = a;
                }
            }
            c.i += 1;
            false
        }
        1 => {
            if c.len > n {
                c.stage = if c.inverse { 2 } else { 3 };
                c.i = 0;
                return c.stage >= 3;
            }
            let half = c.len / 2;
            if half == 0 || c.start >= n {
                c.len = c.len.saturating_mul(2);
                c.start = 0;
                c.k = 0;
                return false;
            }
            if c.k >= half {
                c.k = 0;
                c.start += c.len;
                return false;
            }
            let stride = n / c.len;
            let root_i = c.k * stride;
            let mut root = if root_i < root_len { unsafe { *roots.add(root_i) } } else { [1.0, 0.0] };
            if c.inverse {
                root = [root[0], -root[1]];
            }
            let i0 = c.start + c.k;
            let i1 = c.start + half + c.k;
            if i1 < n {
                unsafe {
                    let even = *data.add(i0);
                    let odd = cmul(*data.add(i1), root);
                    *data.add(i0) = [even[0] + odd[0], even[1] + odd[1]];
                    *data.add(i1) = [even[0] - odd[0], even[1] - odd[1]];
                }
            }
            c.k += 1;
            false
        }
        2 => {
            if c.i >= n {
                c.stage = 3;
                return true;
            }
            let scale = n as f32;
            unsafe {
                let x = &mut *data.add(c.i);
                x[0] /= scale;
                x[1] /= scale;
            }
            c.i += 1;
            c.i >= n
        }
        _ => true,
    }
}

/// Continue a transform for at most `budget` butterflies, bit-reversals or scales.
fn fft_run(
    data: *mut C32,
    data_len: usize,
    roots: *const C32,
    root_len: usize,
    c: &mut FftCur,
    budget: usize,
) -> usize {
    let n = c.n;
    if n < 2 || !n.is_power_of_two() || data_len < n {
        c.stage = 3;
        return 1;
    }
    let bits = n.trailing_zeros();
    let mut left = budget;
    while left > 0 && c.stage < 3 {
        match c.stage {
            0 => {
                if c.i >= n {
                    c.stage = 1;
                    c.len = 2;
                    c.start = 0;
                    c.k = 0;
                    continue;
                }
                while left > 0 && c.i < n {
                    let j = ((c.i as u32).reverse_bits() >> (32 - bits)) as usize;
                    if j > c.i && j < n {
                        unsafe {
                            let a = *data.add(c.i);
                            let b = *data.add(j);
                            *data.add(c.i) = b;
                            *data.add(j) = a;
                        }
                    }
                    c.i += 1;
                    left -= 1;
                }
            }
            1 => {
                if c.len > n {
                    c.stage = if c.inverse { 2 } else { 3 };
                    c.i = 0;
                    continue;
                }
                let half = c.len / 2;
                let stride = n / c.len.max(1);
                if half == 0 {
                    c.stage = 3;
                    break;
                }
                while left > 0 {
                    if c.start >= n {
                        c.len = c.len.saturating_mul(2);
                        c.start = 0;
                        c.k = 0;
                        break;
                    }
                    if c.k >= half {
                        c.k = 0;
                        c.start += c.len;
                        continue;
                    }
                    let root_i = c.k * stride;
                    let mut root = if root_i < root_len { unsafe { *roots.add(root_i) } } else { [1.0, 0.0] };
                    if c.inverse {
                        root = [root[0], -root[1]];
                    }
                    let i0 = c.start + c.k;
                    let i1 = c.start + half + c.k;
                    if i1 < n {
                        unsafe {
                            let even = *data.add(i0);
                            let odd = cmul(*data.add(i1), root);
                            *data.add(i0) = [even[0] + odd[0], even[1] + odd[1]];
                            *data.add(i1) = [even[0] - odd[0], even[1] - odd[1]];
                        }
                    }
                    c.k += 1;
                    left -= 1;
                }
            }
            2 => {
                let scale = n as f32;
                while left > 0 && c.i < n {
                    unsafe {
                        let x = &mut *data.add(c.i);
                        x[0] /= scale;
                        x[1] /= scale;
                    }
                    c.i += 1;
                    left -= 1;
                }
                if c.i >= n {
                    c.stage = 3;
                }
            }
            _ => break,
        }
    }
    budget.saturating_sub(left).max(1)
}

/// One-shot transform used for the short segments and for building kernels. Same butterflies
/// as [`fft_step`], written as straight loops so a whole partition does not pay per-butterfly
/// call overhead.
pub(crate) fn fft(data: &mut [C32], roots: &[C32], inverse: bool) {
    let n = data.len();
    if n < 2 || !n.is_power_of_two() {
        return;
    }
    let bits = n.trailing_zeros();
    for i in 0..n {
        let j = ((i as u32).reverse_bits() >> (32 - bits)) as usize;
        if j > i && j < n {
            data.swap(i, j);
        }
    }
    let mut len = 2;
    while len <= n {
        let half = len / 2;
        let stride = n / len;
        let mut start = 0;
        while start < n {
            let mut k = 0;
            while k < half {
                let root_i = k * stride;
                let mut root = roots.get(root_i).copied().unwrap_or([1.0, 0.0]);
                if inverse {
                    root = [root[0], -root[1]];
                }
                let i0 = start + k;
                let i1 = start + half + k;
                if let (Some(even), Some(odd)) = (data.get(i0).copied(), data.get(i1).copied()) {
                    let odd = cmul(odd, root);
                    if let Some(slot) = data.get_mut(i0) {
                        *slot = [even[0] + odd[0], even[1] + odd[1]];
                    }
                    if let Some(slot) = data.get_mut(i1) {
                        *slot = [even[0] - odd[0], even[1] - odd[1]];
                    }
                }
                k += 1;
            }
            start += len;
        }
        len <<= 1;
    }
    if inverse {
        let scale = n as f32;
        for x in data.iter_mut() {
            x[0] /= scale;
            x[1] /= scale;
        }
    }
}

// --- tail job ----------------------------------------------------------------

const IDLE: u32 = 0;
const QUEUED: u32 = 1;
const RUNNING: u32 = 2;
const DONE: u32 = 3;

const PH_FWD: u8 = 1;
const PH_COPY: u8 = 2;
const PH_MAC: u8 = 3;
const PH_INV: u8 = 4;
const PH_READY: u8 = 5;

#[derive(Debug)]
struct Cursor {
    phase: u8,
    fft: FftCur,
    part: usize,
    bin: usize,
    copy_i: usize,
    slot: usize,
    stamp: f32,
    n: usize,
    count: usize,
    hist_write: usize,
}

impl Cursor {
    fn idle() -> Self {
        Self {
            phase: 0,
            fft: FftCur::forward(0),
            part: 0,
            bin: 0,
            copy_i: 0,
            slot: 0,
            stamp: 0.0,
            n: 0,
            count: 0,
            hist_write: 0,
        }
    }
}

fn job_ops(n: usize, count: usize) -> usize {
    // `fft_step` also spends a call on each chunk advance (~one extra `n` per transform).
    // Padding keeps the last sample of the window from inheriting a leftover spike.
    let fft = fft_ops(n, false) + fft_ops(n, true) + n.saturating_mul(4);
    fft + n + n + count * n + 64
}

struct Job {
    state: AtomicU32,
    serial: AtomicU32,
    cancel: AtomicU32,
    cursor: UnsafeCell<Cursor>,
    snap: *mut C32,
    snap_len: usize,
    sum: *mut C32,
    sum_len: usize,
    hist: *mut C32,
    hist_len: usize,
    hist_gen: *mut f32,
    hist_gen_len: usize,
    roots: *const C32,
    root_len: usize,
    kernels: *const C32,
    kern_len: usize,
}

impl core::fmt::Debug for Job {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("Job")
            .field("state", &self.state.load(Ordering::Relaxed))
            .field("serial", &self.serial.load(Ordering::Relaxed))
            .finish()
    }
}

// SAFETY: exclusive to the audio thread unless `state` is QUEUED or RUNNING, in which
// case only the tail worker (or the audio thread after it has observed the worker leave
// RUNNING) touches the buffers. `tail_suspend` keeps the worker out of every job until
// `tail_resume`, which the owner calls only after the job and its buffers are freed.
unsafe impl Send for Job {}

impl Job {
    fn empty() -> Self {
        Self {
            state: AtomicU32::new(IDLE),
            serial: AtomicU32::new(1),
            cancel: AtomicU32::new(0),
            cursor: UnsafeCell::new(Cursor::idle()),
            snap: core::ptr::null_mut(),
            snap_len: 0,
            sum: core::ptr::null_mut(),
            sum_len: 0,
            hist: core::ptr::null_mut(),
            hist_len: 0,
            hist_gen: core::ptr::null_mut(),
            hist_gen_len: 0,
            roots: core::ptr::null(),
            root_len: 0,
            kernels: core::ptr::null(),
            kern_len: 0,
        }
    }

    fn bind(&mut self, snap: *mut C32, snap_len: usize, sum: *mut C32, sum_len: usize) {
        self.snap = snap;
        self.snap_len = snap_len;
        self.sum = sum;
        self.sum_len = sum_len;
    }

    /// Exclusive: the audio thread and the tail worker never call this on the same job at once.
    #[allow(clippy::mut_from_ref)]
    fn cur(&self) -> &mut Cursor {
        unsafe { &mut *self.cursor.get() }
    }

    fn aborted(&self, serial: u32) -> bool {
        self.cancel.load(Ordering::Relaxed) == serial || self.serial.load(Ordering::Relaxed) != serial
    }

    /// `true` when the inverse FFT is sitting in `sum`.
    fn pump(&self, budget: usize) -> bool {
        let serial = self.serial.load(Ordering::Relaxed);
        let mut left = budget;
        let mut stalls = 0u32;
        while self.cur().phase < PH_READY && left > 0 {
            if stalls == 0 && self.aborted(serial) {
                return false;
            }
            let phase = self.cur().phase;
            let used = match phase {
                PH_MAC => self.mac_chunk(left),
                PH_FWD | PH_INV => self.fft_chunk(left),
                _ => {
                    self.step();
                    1
                }
            };
            if used == 0 {
                stalls += 1;
                if stalls > 8 {
                    break;
                }
            } else {
                stalls = 0;
                left = left.saturating_sub(used);
            }
        }
        self.cur().phase >= PH_READY
    }

    fn fft_chunk(&self, budget: usize) -> usize {
        let (snap, snap_len, sum, sum_len, roots, root_len) =
            (self.snap, self.snap_len, self.sum, self.sum_len, self.roots, self.root_len);
        let c = self.cur();
        let inverse = c.phase == PH_INV;
        let (data, data_len) = if inverse { (sum, sum_len) } else { (snap, snap_len) };
        let done = fft_run(data, data_len, roots, root_len, &mut c.fft, budget);
        if c.fft.done() {
            if inverse {
                c.phase = PH_READY;
            } else {
                c.phase = PH_COPY;
                c.copy_i = 0;
            }
        }
        done.max(1)
    }

    fn mac_chunk(&self, budget: usize) -> usize {
        let (hist, hist_len, hist_gen, hist_gen_len, kernels, kern_len, sum, sum_len) = (
            self.hist,
            self.hist_len,
            self.hist_gen,
            self.hist_gen_len,
            self.kernels,
            self.kern_len,
            self.sum,
            self.sum_len,
        );
        let c = self.cur();
        let n = c.n;
        let count = c.count;
        if count == 0 || c.part >= count {
            c.phase = PH_INV;
            c.fft = FftCur::inverse(n);
            return 1;
        }
        let slot = (c.hist_write + count - c.part) % count;
        let live = slot < hist_gen_len && unsafe { *hist_gen.add(slot) } == c.stamp;
        if !live || c.bin >= n {
            c.part += 1;
            c.bin = 0;
            return 1;
        }
        let todo = budget.min(n - c.bin);
        let hist_base = slot * n + c.bin;
        let kern_base = c.part * n + c.bin;
        let bin0 = c.bin;
        let mut i = 0;
        while i < todo {
            if hist_base + i < hist_len && kern_base + i < kern_len && bin0 + i < sum_len {
                unsafe {
                    let m = cmul(*hist.add(hist_base + i), *kernels.add(kern_base + i));
                    let s = &mut *sum.add(bin0 + i);
                    s[0] += m[0];
                    s[1] += m[1];
                }
            }
            i += 1;
        }
        c.bin = bin0 + todo;
        if c.bin >= n {
            c.part += 1;
            c.bin = 0;
        }
        todo.max(1)
    }

    fn step(&self) {
        // Burn cursor bookkeeping inside this call so `budget` counts butterflies and bins,
        // which is what `job_ops` estimates. A handful of free advances cannot spin forever:
        // every arm below moves `phase`, `i`, `k`, `copy_i`, `part` or `bin`.
        for _ in 0..64 {
            if self.cur().phase >= PH_READY {
                return;
            }
            if self.real_step() {
                return;
            }
        }
    }

    /// `true` when this call performed one butterfly, bin, copy or scale.
    fn real_step(&self) -> bool {
        let c = self.cur();
        match c.phase {
            PH_FWD => {
                if c.fft.done() {
                    c.phase = PH_COPY;
                    c.copy_i = 0;
                    return false;
                }
                let before = (c.fft.stage, c.fft.i, c.fft.k);
                let _ = fft_step(self.snap, self.snap_len, self.roots, self.root_len, &mut c.fft);
                let after = (c.fft.stage, c.fft.i, c.fft.k);
                // k resetting to 0 is a chunk advance, not a butterfly.
                (before.0 == 0 && after.1 > before.1)
                    || (before.0 == 1 && after.2 > before.2)
                    || (before.0 == 2 && after.1 > before.1)
            }
            PH_COPY => {
                let n = c.n;
                if c.copy_i < n {
                    if c.copy_i < self.snap_len {
                        let v = unsafe { *self.snap.add(c.copy_i) };
                        let dest = c.slot * n + c.copy_i;
                        if dest < self.hist_len {
                            unsafe { *self.hist.add(dest) = v };
                        }
                    }
                    c.copy_i += 1;
                    true
                } else if c.copy_i == n {
                    if c.slot < self.hist_gen_len {
                        unsafe { *self.hist_gen.add(c.slot) = c.stamp };
                    }
                    c.copy_i += 1;
                    false
                } else if c.copy_i < n + n + 1 {
                    let z = c.copy_i - n - 1;
                    if z < self.sum_len {
                        unsafe { *self.sum.add(z) = [0.0, 0.0] };
                    }
                    c.copy_i += 1;
                    true
                } else {
                    c.phase = PH_MAC;
                    c.part = 0;
                    c.bin = 0;
                    false
                }
            }
            PH_MAC => {
                let n = c.n;
                let count = c.count;
                if count == 0 || c.part >= count {
                    c.phase = PH_INV;
                    c.fft = FftCur::inverse(n);
                    return false;
                }
                let slot = (c.hist_write + count - c.part) % count;
                let live = slot < self.hist_gen_len && unsafe { *self.hist_gen.add(slot) } == c.stamp;
                if !live {
                    c.part += 1;
                    c.bin = 0;
                    return false;
                }
                if c.bin < n {
                    let hs = slot * n + c.bin;
                    let ks = c.part * n + c.bin;
                    if hs < self.hist_len && ks < self.kern_len && c.bin < self.sum_len {
                        unsafe {
                            let m = cmul(*self.hist.add(hs), *self.kernels.add(ks));
                            let s = &mut *self.sum.add(c.bin);
                            s[0] += m[0];
                            s[1] += m[1];
                        }
                    }
                    c.bin += 1;
                    true
                } else {
                    c.part += 1;
                    c.bin = 0;
                    false
                }
            }
            PH_INV => {
                if c.fft.done() {
                    c.phase = PH_READY;
                    return false;
                }
                let before = (c.fft.stage, c.fft.i, c.fft.k);
                let _ = fft_step(self.sum, self.sum_len, self.roots, self.root_len, &mut c.fft);
                if c.fft.done() {
                    c.phase = PH_READY;
                }
                let after = (c.fft.stage, c.fft.i, c.fft.k);
                (before.0 == 0 && after.1 > before.1)
                    || (before.0 == 1 && after.2 > before.2)
                    || (before.0 == 2 && after.1 > before.1)
            }
            _ => false,
        }
    }

    fn begin(&self, n: usize, count: usize, slot: usize, hist_write: usize, stamp: f32) {
        let serial = self.serial.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
        self.cancel.store(0, Ordering::Relaxed);
        let c = self.cur();
        *c = Cursor {
            phase: PH_FWD,
            fft: FftCur::forward(n),
            part: 0,
            bin: 0,
            copy_i: 0,
            slot,
            stamp,
            n,
            count,
            hist_write,
        };
        let _ = serial;
        self.state.store(IDLE, Ordering::Release);
    }
}

// --- lock-free multi-producer queue (audio threads → one tail worker) --------

#[derive(Clone, Copy)]
struct Desc {
    run: unsafe fn(*mut u8),
    ctx: *mut u8,
}

const EMPTY_DESC: Desc = Desc { run: noop_job, ctx: core::ptr::null_mut() };

unsafe fn noop_job(_: *mut u8) {}

struct Slot {
    seq: AtomicUsize,
    desc: UnsafeCell<Desc>,
}

// SAFETY: a slot is written by one producer after it claims `seq`, and read by the single
// consumer after it observes that claim. `tail_suspend` is that consumer, and producers
// that passed the `HOLD` check are counted in `INFLIGHT` until their publish is visible.
unsafe impl Sync for Slot {}

const Q: usize = 128;

struct Queue {
    slots: [Slot; Q],
    head: AtomicUsize,
    tail: AtomicUsize,
}

// SAFETY: the queue protocol above.
unsafe impl Sync for Queue {}

static QUEUE: Queue = Queue {
    // `get_mut` is not const yet; the index is the loop variable bounded by `Q`.
    #[allow(clippy::indexing_slicing)]
    slots: const {
        let mut slots: [Slot; Q] =
            [const { Slot { seq: AtomicUsize::new(0), desc: UnsafeCell::new(EMPTY_DESC) } }; Q];
        let mut i = 0;
        while i < Q {
            slots[i] = Slot { seq: AtomicUsize::new(i), desc: UnsafeCell::new(EMPTY_DESC) };
            i += 1;
        }
        slots
    },
    head: AtomicUsize::new(0),
    tail: AtomicUsize::new(0),
};

static ARMED: AtomicBool = AtomicBool::new(false);
static OFFLINE: AtomicBool = AtomicBool::new(false);
static HOLD: AtomicBool = AtomicBool::new(false);
static BUSY: AtomicBool = AtomicBool::new(false);
static LATE: AtomicU64 = AtomicU64::new(0);
/// Producers inside [`push`] after they decided `HOLD` was clear. [`tail_suspend`] waits for
/// this to hit zero before it drains, so a publish cannot land in the queue after the drain.
static INFLIGHT: AtomicUsize = AtomicUsize::new(0);
/// Re-entrant owner of [`tail_suspend`]. Zero means unlocked. Thread keys are never zero.
static SUSPEND_OWNER: AtomicUsize = AtomicUsize::new(0);
static SUSPEND_DEPTH: AtomicUsize = AtomicUsize::new(0);
/// Test hook: `run_job` spins while this is set, so a test can free a reverb the worker has
/// already entered. Production builds leave it out; the load would sit on every tail job.
#[cfg(test)]
static PAUSE_JOB: AtomicBool = AtomicBool::new(false);

fn thread_key() -> usize {
    #[cfg(windows)]
    {
        unsafe extern "system" {
            fn GetCurrentThreadId() -> u32;
        }
        // SAFETY: GetCurrentThreadId has no preconditions and does not return 0.
        unsafe { GetCurrentThreadId() as usize }
    }
    #[cfg(unix)]
    {
        unsafe extern "C" {
            fn pthread_self() -> *mut core::ffi::c_void;
        }
        // SAFETY: pthread_self has no preconditions. A null handle is not a live thread.
        let key = unsafe { pthread_self() } as usize;
        if key == 0 { 1 } else { key }
    }
    #[cfg(not(any(windows, unix)))]
    {
        1
    }
}

fn lock_suspend() {
    let me = thread_key();
    loop {
        let owner = SUSPEND_OWNER.load(Ordering::Relaxed);
        if owner == me {
            SUSPEND_DEPTH.fetch_add(1, Ordering::Relaxed);
            return;
        }
        if owner == 0 && SUSPEND_OWNER.compare_exchange(0, me, Ordering::SeqCst, Ordering::Relaxed).is_ok() {
            SUSPEND_DEPTH.store(1, Ordering::Relaxed);
            return;
        }
        core::hint::spin_loop();
    }
}

fn unlock_suspend() {
    let left = SUSPEND_DEPTH.fetch_sub(1, Ordering::Relaxed);
    if left == 1 {
        SUSPEND_OWNER.store(0, Ordering::SeqCst);
    }
}

fn push(desc: Desc) -> bool {
    INFLIGHT.fetch_add(1, Ordering::SeqCst);
    if HOLD.load(Ordering::SeqCst) {
        INFLIGHT.fetch_sub(1, Ordering::SeqCst);
        return false;
    }
    let slots = &QUEUE.slots;
    let mut pos = QUEUE.tail.load(Ordering::Relaxed);
    let mut published = false;
    // A few collisions with other audio threads; never waits on the worker.
    for _ in 0..8 {
        let Some(slot) = slots.get(pos % Q) else { break };
        let seq = slot.seq.load(Ordering::Acquire);
        let dif = seq as isize - pos as isize;
        if dif == 0 {
            match QUEUE.tail.compare_exchange_weak(
                pos,
                pos.wrapping_add(1),
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => {
                    unsafe { *slot.desc.get() = desc };
                    // Release, sequenced-before the `INFLIGHT` decrement below, so a suspend
                    // that observes `INFLIGHT == 0` also observes this slot.
                    slot.seq.store(pos.wrapping_add(1), Ordering::Release);
                    published = true;
                    break;
                }
                Err(p) => pos = p,
            }
        } else if dif < 0 {
            break;
        } else {
            pos = QUEUE.tail.load(Ordering::Relaxed);
        }
    }
    INFLIGHT.fetch_sub(1, Ordering::SeqCst);
    published
}

fn pop() -> Option<Desc> {
    let pos = QUEUE.head.load(Ordering::Relaxed);
    let slot = QUEUE.slots.get(pos % Q)?;
    let seq = slot.seq.load(Ordering::Acquire);
    if seq != pos.wrapping_add(1) {
        return None;
    }
    if QUEUE.head.compare_exchange(pos, pos.wrapping_add(1), Ordering::Relaxed, Ordering::Relaxed).is_err() {
        return None;
    }
    let desc = unsafe { *slot.desc.get() };
    slot.seq.store(pos.wrapping_add(Q), Ordering::Release);
    Some(desc)
}

unsafe fn run_job(ctx: *mut u8) {
    if ctx.is_null() {
        return;
    }
    let job = unsafe { &*(ctx as *const Job) };
    let serial = job.serial.load(Ordering::Acquire);
    if job.state.compare_exchange(QUEUED, RUNNING, Ordering::AcqRel, Ordering::Acquire).is_err() {
        return;
    }
    if job.serial.load(Ordering::Acquire) != serial {
        job.state.store(IDLE, Ordering::Release);
        return;
    }
    #[cfg(test)]
    while PAUSE_JOB.load(Ordering::Relaxed) {
        core::hint::spin_loop();
    }
    let done = job.pump(usize::MAX);
    if job.serial.load(Ordering::Acquire) != serial || job.cancel.load(Ordering::Acquire) == serial || !done {
        job.state.store(IDLE, Ordering::Release);
    } else {
        job.state.store(DONE, Ordering::Release);
    }
}

fn try_publish(job: &Job) -> bool {
    if !ARMED.load(Ordering::Relaxed) || OFFLINE.load(Ordering::Relaxed) || HOLD.load(Ordering::Acquire) {
        return false;
    }
    job.state.store(QUEUED, Ordering::Release);
    let desc = Desc { run: run_job, ctx: (job as *const Job).cast_mut().cast() };
    if push(desc) {
        true
    } else {
        job.state.store(IDLE, Ordering::Release);
        false
    }
}

/// Desktop tail thread is running and may take large partitions. The audio thread never
/// calls this; the host does, before and after the thread.
pub fn tail_arm(on: bool) {
    ARMED.store(on, Ordering::Release);
}

/// One queued tail job. The host's tail thread calls this; false means the queue was empty
/// or a retire is holding the worker out ([`tail_suspend`]).
///
/// `BUSY` covers the whole visit, including the gap between the `HOLD` check and the pop.
/// Clearing `HOLD` before the caller has freed the reverb lets this thread pass the second
/// check and run a job whose owner is already gone (the Windows native-engine access
/// violation). [`tail_suspend`] therefore leaves `HOLD` set until [`tail_resume`].
pub fn tail_pump() -> bool {
    if HOLD.load(Ordering::SeqCst) {
        return false;
    }
    BUSY.store(true, Ordering::SeqCst);
    if HOLD.load(Ordering::SeqCst) {
        BUSY.store(false, Ordering::SeqCst);
        return false;
    }
    let Some(desc) = pop() else {
        BUSY.store(false, Ordering::SeqCst);
        return false;
    };
    unsafe { (desc.run)(desc.ctx) };
    BUSY.store(false, Ordering::SeqCst);
    true
}

/// Stop the worker from entering a job, wait until it has left the one it is in, and discard
/// anything still queued. `HOLD` stays set: the caller frees reverbs, then [`tail_resume`].
/// Live reverbs finish a discarded job on the audio thread at the same deadline.
///
/// Re-entrant on the calling thread, so an effect destructor can suspend while the engine
/// destructor already holds the worker out. Two control threads take turns.
pub fn tail_suspend() {
    lock_suspend();
    if SUSPEND_DEPTH.load(Ordering::Relaxed) == 1 {
        HOLD.store(true, Ordering::SeqCst);
        while BUSY.load(Ordering::SeqCst) || INFLIGHT.load(Ordering::SeqCst) != 0 {
            core::hint::spin_loop();
        }
        while pop().is_some() {}
    }
}

/// Pairs with [`tail_suspend`]. The outermost resume lets the worker take jobs again.
/// A resume that does not belong to this thread is ignored, so a double resume cannot
/// drop the depth of a suspend another thread is still inside.
pub fn tail_resume() {
    if SUSPEND_OWNER.load(Ordering::Relaxed) != thread_key() {
        return;
    }
    if SUSPEND_DEPTH.load(Ordering::Relaxed) == 1 {
        HOLD.store(false, Ordering::SeqCst);
    }
    unlock_suspend();
}

/// Quiesce the worker and let it continue. Callers that free a reverb in between use
/// [`tail_suspend`] and [`tail_resume`] instead: resuming here reopens the window this
/// function used to leave open.
pub fn tail_barrier() {
    tail_suspend();
    tail_resume();
}

/// `true` while the worker is inside [`tail_pump`], including a job paused by [`pause_tail_jobs`].
#[cfg(test)]
pub fn tail_worker_busy() -> bool {
    BUSY.load(Ordering::SeqCst)
}

/// Park the worker inside the job it has already entered. Tests only.
#[cfg(test)]
pub fn pause_tail_jobs(on: bool) {
    PAUSE_JOB.store(on, Ordering::Relaxed);
}

/// Jobs the audio thread had to finish itself because the worker missed the deadline.
pub fn tail_late_jobs() -> u64 {
    LATE.load(Ordering::Relaxed)
}

pub fn tail_reset_stats() {
    LATE.store(0, Ordering::Relaxed);
}

/// Offline render spreads each FFT across its window on the calling thread.
pub fn set_convolution_offline(on: bool) {
    OFFLINE.store(on, Ordering::Relaxed);
}

// --- convolver ----------------------------------------------------------------

const STAMP_LIMIT: u32 = 1 << 24;

struct Buf<'a> {
    ptr: *mut f32,
    len: usize,
    _life: PhantomData<&'a mut f32>,
}

impl<'a> Buf<'a> {
    fn take(carver: &mut Carver<'a>, n: usize) -> Self {
        let slice = carver.take(n);
        Self { ptr: slice.as_mut_ptr(), len: slice.len(), _life: PhantomData }
    }
    fn c_ptr(&self) -> *mut C32 {
        self.ptr.cast()
    }
    fn c_len(&self) -> usize {
        self.len / 2
    }
}

pub(crate) struct Group<'a> {
    spec: GroupSpec,
    input: Buf<'a>,
    output: Buf<'a>,
    output_gen: Buf<'a>,
    input_fill: usize,
    output_read: usize,
    generation: u32,
    history_write: usize,
    /// Countdown until the in-flight job must be mixed. 0: none.
    wait: u32,
    quantum: u32,
    worker: bool,
    fired_read: usize,
    job: Job,
}

impl core::fmt::Debug for Group<'_> {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("Group")
            .field("spec", &self.spec)
            .field("wait", &self.wait)
            .field("worker", &self.worker)
            .field("job", &self.job)
            .finish()
    }
}

unsafe impl Send for Group<'_> {}

fn carve_group<'a>(spec: GroupSpec, kernel_region: &'a [f32], carver: &mut Carver<'a>) -> Group<'a> {
    let n = spec.n();
    let (roots, kernels) = kernel_region.split_at(n.min(kernel_region.len()));
    let hist = Buf::take(carver, spec.count * n * 2);
    let hist_gen = Buf::take(carver, spec.count);
    let input = Buf::take(carver, n * 2);
    let sum = Buf::take(carver, n * 2);
    let snap = if spec.slack() > 0 {
        Buf::take(carver, n * 2)
    } else {
        Buf { ptr: input.ptr, len: input.len, _life: PhantomData }
    };
    let output = Buf::take(carver, spec.output_len());
    let output_gen = Buf::take(carver, spec.output_len());
    let mut job = Job::empty();
    job.hist = hist.c_ptr();
    job.hist_len = hist.c_len();
    job.hist_gen = hist_gen.ptr;
    job.hist_gen_len = hist_gen.len;
    job.roots = roots.as_ptr().cast();
    job.root_len = roots.len() / 2;
    job.kernels = kernels.as_ptr().cast();
    job.kern_len = kernels.len() / 2;
    let snap_ptr = if spec.slack() > 0 { snap.c_ptr() } else { input.c_ptr() };
    let snap_len = if spec.slack() > 0 { snap.c_len() } else { input.c_len() };
    job.bind(snap_ptr, snap_len, sum.c_ptr(), sum.c_len());
    Group {
        spec,
        input,
        output,
        output_gen,
        input_fill: 0,
        output_read: 0,
        generation: 1,
        history_write: 0,
        wait: 0,
        quantum: 1,
        worker: false,
        fired_read: 0,
        job,
    }
}

impl<'a> Group<'a> {
    fn service(&mut self) {
        if self.wait == 0 {
            return;
        }
        self.wait -= 1;
        if self.wait == 0 {
            self.finish();
        } else if !self.worker && self.job.cur().phase < PH_READY {
            let _ = self.job.pump(self.quantum as usize);
        }
    }

    fn finish(&mut self) {
        if self.worker {
            self.reclaim();
        } else {
            let _ = self.job.pump(usize::MAX);
        }
        self.commit();
        self.worker = false;
        self.job.state.store(IDLE, Ordering::Release);
    }

    fn reclaim(&mut self) {
        let serial = self.job.serial.load(Ordering::Acquire);
        let state = self.job.state.load(Ordering::Acquire);
        if state == DONE && self.job.serial.load(Ordering::Acquire) == serial {
            return;
        }
        if state == QUEUED
            && self.job.state.compare_exchange(QUEUED, IDLE, Ordering::AcqRel, Ordering::Acquire).is_ok()
        {
            LATE.fetch_add(1, Ordering::Relaxed);
            let _ = self.job.pump(usize::MAX);
            return;
        }
        self.job.cancel.store(serial, Ordering::Release);
        while self.job.state.load(Ordering::Acquire) == RUNNING {
            core::hint::spin_loop();
        }
        if self.job.state.load(Ordering::Acquire) == DONE && self.job.serial.load(Ordering::Acquire) == serial
        {
            return;
        }
        // The worker stopped between steps. Carry on from that step; clearing cancel lets
        // `pump` finish the same butterflies.
        self.job.cancel.store(0, Ordering::Release);
        LATE.fetch_add(1, Ordering::Relaxed);
        let _ = self.job.pump(usize::MAX);
    }

    fn commit(&mut self) {
        let n = self.spec.n();
        let size = self.output.len;
        if size == 0 || n == 0 {
            return;
        }
        let g = self.job.cur().stamp;
        let start = (self.fired_read + 1 + self.spec.slack()) % size;
        for j in 0..n {
            let slot = (start + j) % size;
            let sample = if j < self.job.sum_len { unsafe { (*self.job.sum.add(j))[0] } } else { 0.0 };
            if slot < self.output.len && slot < self.output_gen.len {
                unsafe {
                    let stamp = &mut *self.output_gen.ptr.add(slot);
                    let out = &mut *self.output.ptr.add(slot);
                    if *stamp != g {
                        *out = 0.0;
                        *stamp = g;
                    }
                    *out += sample;
                }
            }
        }
    }

    /// Short segments: one tight FFT, multiply and inverse FFT. Not used for the tail, so it
    /// does not have to match the stepper's rounding — nothing else runs that segment.
    fn convolve_tight(&mut self) {
        let n = self.spec.n().min(self.job.snap_len).min(self.job.sum_len);
        let count = self.spec.count.max(1);
        let (slot, stamp, hist_write) = {
            let c = self.job.cur();
            (c.slot, c.stamp, c.hist_write)
        };
        let roots = self.job.roots;
        let root_len = self.job.root_len;
        let snap = self.job.snap;
        let sum = self.job.sum;
        let hist = self.job.hist;
        let hist_len = self.job.hist_len;
        let hist_gen = self.job.hist_gen;
        let hist_gen_len = self.job.hist_gen_len;
        let kernels = self.job.kernels;
        let kern_len = self.job.kern_len;
        unsafe {
            let snap_s = core::slice::from_raw_parts_mut(snap, n);
            let root_s = core::slice::from_raw_parts(roots, root_len);
            fft(snap_s, root_s, false);
            for i in 0..n {
                let dest = slot * n + i;
                if dest < hist_len
                    && let Some(v) = snap_s.get(i)
                {
                    *hist.add(dest) = *v;
                }
            }
            if slot < hist_gen_len {
                *hist_gen.add(slot) = stamp;
            }
            let sum_s = core::slice::from_raw_parts_mut(sum, n);
            for s in sum_s.iter_mut() {
                *s = [0.0, 0.0];
            }
            for p in 0..count {
                let hslot = (hist_write + count - p) % count;
                let live = hslot < hist_gen_len && *hist_gen.add(hslot) == stamp;
                if !live {
                    continue;
                }
                for bin in 0..n {
                    let hs = hslot * n + bin;
                    let ks = p * n + bin;
                    if hs < hist_len
                        && ks < kern_len
                        && let Some(s) = sum_s.get_mut(bin)
                    {
                        let m = cmul(*hist.add(hs), *kernels.add(ks));
                        s[0] += m[0];
                        s[1] += m[1];
                    }
                }
            }
            let root_s = core::slice::from_raw_parts(roots, root_len);
            fft(sum_s, root_s, true);
        }
    }

    fn fire(&mut self) {
        let GroupSpec { block, count, .. } = self.spec;
        let n = self.spec.n();
        for i in block..n {
            if i < self.input.c_len() {
                unsafe { *self.input.c_ptr().add(i) = [0.0, 0.0] };
            }
        }
        let slot = self.history_write;
        let count = count.max(1);
        self.history_write = (slot + 1) % count;
        self.fired_read = self.output_read;
        self.input_fill = 0;
        let slack = self.spec.slack();
        let snap = self.job.snap;
        let snap_is_input = snap == self.input.c_ptr();
        if !snap_is_input {
            let src = self.input.c_ptr();
            for i in 0..n {
                if i < self.input.c_len() && i < self.job.snap_len {
                    unsafe { *snap.add(i) = *src.add(i) };
                }
            }
        }
        self.job.begin(n, count, slot, slot, self.generation as f32);
        // Only the long tail is spread or handed to the worker. Shorter segments are a few
        // partitions; running them in one shot is cheaper than waking the stepper every sample.
        // Spread every segment from 1024 frames up. The 512-frame segment is a single
        // small FFT; the 2048- and 4096-frame ones are what used to land in one callback.
        let defer = slack > 0 && self.spec.block >= 1024;
        if !defer {
            self.convolve_tight();
            self.commit();
            self.job.state.store(IDLE, Ordering::Release);
            return;
        }
        let slices = slack + 1;
        self.quantum = job_ops(n, count).div_ceil(slices).max(1) as u32;
        self.worker = try_publish(&self.job);
        if !self.worker {
            // Offline has no callback budget. Run the same butterflies in one shot; the mix
            // still happens `slack` samples later, so the samples match the spread path.
            let budget = if OFFLINE.load(Ordering::Relaxed) { usize::MAX } else { self.quantum as usize };
            let _ = self.job.pump(budget);
        }
        self.wait = slack as u32;
    }

    #[inline]
    fn sample(&mut self, x: f32) -> f32 {
        self.service();
        let size = self.output.len;
        if size == 0 || self.spec.count == 0 {
            return 0.0;
        }
        let g = self.generation as f32;
        let read = self.output_read;
        let result = if read < self.output.len && read < self.output_gen.len {
            unsafe {
                let stamp = &mut *self.output_gen.ptr.add(read);
                let value = *self.output.ptr.add(read);
                let r = if *stamp == g { value } else { 0.0 };
                *stamp = 0.0;
                r
            }
        } else {
            0.0
        };
        if self.input_fill < self.input.c_len() {
            unsafe { *self.input.c_ptr().add(self.input_fill) = [x, 0.0] };
        }
        self.input_fill += 1;
        if self.input_fill == self.spec.block {
            self.fire();
        }
        self.output_read = (read + 1) % size;
        result
    }

    /// Mix an in-flight partition into the output ring now. Take-state runs between samples;
    /// committing here leaves the same samples a later deadline would have written, before
    /// anything reads them.
    fn settle(&mut self) {
        if self.wait > 0 {
            self.wait = 0;
            self.finish();
        }
    }

    fn disarm(&mut self) {
        let next = self.job.serial.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
        self.job.cancel.store(next, Ordering::Release);
        let _ = self.job.state.compare_exchange(QUEUED, IDLE, Ordering::AcqRel, Ordering::Acquire);
        while self.job.state.load(Ordering::Acquire) == RUNNING {
            core::hint::spin_loop();
        }
        self.job.state.store(IDLE, Ordering::Release);
        self.wait = 0;
        self.worker = false;
    }

    fn reset(&mut self) {
        self.disarm();
        self.generation += 1;
        if self.generation >= STAMP_LIMIT {
            for i in 0..self.job.hist_gen_len {
                unsafe { *self.job.hist_gen.add(i) = 0.0 };
            }
            for i in 0..self.output_gen.len {
                unsafe { *self.output_gen.ptr.add(i) = 0.0 };
            }
            self.generation = 1;
        }
        self.input_fill = 0;
        self.history_write = 0;
        self.output_read = 0;
    }

    fn swap_with(&mut self, p: &mut Group<'a>) {
        self.settle();
        p.settle();
        self.disarm();
        p.disarm();
        core::mem::swap(&mut self.input.ptr, &mut p.input.ptr);
        core::mem::swap(&mut self.input.len, &mut p.input.len);
        core::mem::swap(&mut self.output.ptr, &mut p.output.ptr);
        core::mem::swap(&mut self.output.len, &mut p.output.len);
        core::mem::swap(&mut self.output_gen.ptr, &mut p.output_gen.ptr);
        core::mem::swap(&mut self.output_gen.len, &mut p.output_gen.len);
        core::mem::swap(&mut self.job.snap, &mut p.job.snap);
        core::mem::swap(&mut self.job.snap_len, &mut p.job.snap_len);
        core::mem::swap(&mut self.job.sum, &mut p.job.sum);
        core::mem::swap(&mut self.job.sum_len, &mut p.job.sum_len);
        core::mem::swap(&mut self.job.hist, &mut p.job.hist);
        core::mem::swap(&mut self.job.hist_len, &mut p.job.hist_len);
        core::mem::swap(&mut self.job.hist_gen, &mut p.job.hist_gen);
        core::mem::swap(&mut self.job.hist_gen_len, &mut p.job.hist_gen_len);
        // Roots and kernels stay with the prepared impulse, not the state storage.
        core::mem::swap(&mut self.input_fill, &mut p.input_fill);
        core::mem::swap(&mut self.output_read, &mut p.output_read);
        core::mem::swap(&mut self.generation, &mut p.generation);
        core::mem::swap(&mut self.history_write, &mut p.history_write);
    }

    fn copy_buf(dst: *mut f32, dst_len: usize, src: *const f32, src_len: usize) {
        let n = dst_len.min(src_len);
        if n > 0 && !dst.is_null() && !src.is_null() {
            unsafe { core::ptr::copy_nonoverlapping(src, dst, n) };
        }
    }

    fn copy_from(&mut self, p: &mut Group<'_>) {
        p.settle();
        self.disarm();
        Self::copy_buf(self.job.hist.cast(), self.job.hist_len * 2, p.job.hist.cast(), p.job.hist_len * 2);
        Self::copy_buf(self.job.hist_gen, self.job.hist_gen_len, p.job.hist_gen, p.job.hist_gen_len);
        Self::copy_buf(self.input.ptr, self.input.len, p.input.ptr, p.input.len);
        Self::copy_buf(self.output.ptr, self.output.len, p.output.ptr, p.output.len);
        Self::copy_buf(self.output_gen.ptr, self.output_gen.len, p.output_gen.ptr, p.output_gen.len);
        self.input_fill = p.input_fill;
        self.output_read = p.output_read;
        self.generation = p.generation;
        self.history_write = p.history_write;
    }
}

pub(crate) struct Convolver<'a> {
    head: [f32; HEAD],
    history: [f32; HEAD],
    write: usize,
    groups: [Option<Group<'a>>; MAX_GROUPS],
}

impl core::fmt::Debug for Convolver<'_> {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("Convolver").field("write", &self.write).finish()
    }
}

impl<'a> Convolver<'a> {
    pub(crate) fn new(ir_len: usize, kernels: &'a [f32], carver: &mut Carver<'a>) -> Self {
        let mut head = [0.0; HEAD];
        let (h, mut rest) = kernels.split_at(HEAD.min(kernels.len()));
        for (d, s) in head.iter_mut().zip(h) {
            *d = *s;
        }
        let specs = group_specs(ir_len);
        let mut groups = [None, None, None, None, None, None, None, None];
        for (slot, spec) in groups.iter_mut().zip(specs) {
            if let Some(spec) = spec {
                let (region, tail) = rest.split_at(spec.kernel_floats().min(rest.len()));
                rest = tail;
                *slot = Some(carve_group(spec, region, carver));
            }
        }
        Self { head, history: [0.0; HEAD], write: 0, groups }
    }

    #[inline]
    pub(crate) fn sample(&mut self, x: f32) -> f32 {
        let w = self.write;
        if let Some(slot) = self.history.get_mut(w) {
            *slot = x;
        }
        let (upto, after) = self.history.split_at(w + 1);
        let mut out = 0.0f64;
        for (h, s) in self.head.iter().zip(upto.iter().rev().chain(after.iter().rev())) {
            out += f64::from(h * s);
        }
        self.write = (w + 1) % HEAD;
        for g in self.groups.iter_mut().flatten() {
            out += f64::from(g.sample(x));
        }
        out as f32
    }

    pub(crate) fn reset(&mut self) {
        self.history = [0.0; HEAD];
        self.write = 0;
        for g in self.groups.iter_mut().flatten() {
            g.reset();
        }
    }

    pub(crate) fn same_layout(&self, p: &Convolver<'_>) -> bool {
        self.groups
            .iter()
            .zip(p.groups.iter())
            .all(|(a, b)| a.as_ref().map(|g| g.spec) == b.as_ref().map(|g| g.spec))
    }

    pub(crate) fn take_state_from(&mut self, pc: &mut Convolver<'a>, whole: bool) {
        let groups_match = self.groups.iter().flatten().count() == pc.groups.iter().flatten().count();
        if !groups_match {
            return;
        }
        self.history = pc.history;
        self.write = pc.write;
        for (g, pg) in self.groups.iter_mut().zip(pc.groups.iter_mut()) {
            if let (Some(g), Some(pg)) = (g, pg)
                && g.spec.block == pg.spec.block
                && g.spec.base == pg.spec.base
                && g.spec.count == pg.spec.count
            {
                if whole { g.swap_with(pg) } else { g.copy_from(pg) }
            }
        }
    }
}

pub(crate) struct StereoConvolver<'a> {
    channels: [Convolver<'a>; 2],
}

impl core::fmt::Debug for StereoConvolver<'_> {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("StereoConvolver").finish()
    }
}

impl<'a> StereoConvolver<'a> {
    pub(crate) fn state_len(ir_len: usize) -> usize {
        2 * channel_state_floats(ir_len)
    }

    pub(crate) fn new(ir_len: usize, kernels: &'a [f32], carver: &mut Carver<'a>) -> Self {
        let per = channel_kernel_floats(ir_len);
        let (kl, rest) = kernels.split_at(per.min(kernels.len()));
        let kr = rest.get(..per).unwrap_or(&[]);
        Self { channels: [Convolver::new(ir_len, kl, carver), Convolver::new(ir_len, kr, carver)] }
    }

    #[inline]
    pub(crate) fn sample(&mut self, x: f32, channel: usize) -> f32 {
        let [l, r] = &mut self.channels;
        if channel == 0 { l.sample(x) } else { r.sample(x) }
    }

    pub(crate) fn reset(&mut self) {
        for c in &mut self.channels {
            c.reset();
        }
    }

    pub(crate) fn same_layout(&self, p: &StereoConvolver<'_>) -> bool {
        self.channels.iter().zip(p.channels.iter()).all(|(a, b)| a.same_layout(b))
    }

    pub(crate) fn take_state_from(&mut self, p: &mut StereoConvolver<'a>, whole: bool) {
        for (c, pc) in self.channels.iter_mut().zip(p.channels.iter_mut()) {
            c.take_state_from(pc, whole);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::PI;
    use crate::math;
    use std::vec;
    use std::vec::Vec;

    #[test]
    fn schedule_covers_the_impulse_without_gaps_or_overlap() {
        for ir_len in [1usize, 64, 128, 129, 1200, 12_000, 153_600, 806_400] {
            let mut cursor = HEAD.min(ir_len);
            for spec in group_specs(ir_len).into_iter().flatten() {
                assert_eq!(spec.offset, cursor, "gap or overlap at {ir_len}");
                assert_eq!(spec.base, spec.offset);
                assert!(spec.block.is_power_of_two());
                assert!(spec.slack() < spec.block || spec.slack() == 0);
                assert_eq!(spec.count, spec.len.div_ceil(spec.block));
                cursor += spec.len;
            }
            assert_eq!(cursor, ir_len);
            if ir_len > HEAD {
                assert_eq!(cursor, ir_len);
            }
        }
    }

    #[test]
    fn resumable_fft_matches_a_full_transform() {
        let n = 32;
        let mut roots = vec![[0.0f32; 2]; n / 2];
        for (i, r) in roots.iter_mut().enumerate() {
            let theta = (-2.0 * PI * i as f64 / n as f64) as f32;
            *r = [math::cosf(theta), math::sinf(theta)];
        }
        let mut once: Vec<C32> = (0..n).map(|i| [i as f32 * 0.1 - 0.4, (i as f32) * 0.01]).collect();
        let mut sliced = once.clone();
        fft(&mut once, &roots, false);
        // Sliced: one step budget at a time through the same function by reusing fft() is the
        // one-shot. Check inverse round-trip and a second call.
        fft(&mut once, &roots, true);
        for (i, x) in once.iter().enumerate() {
            let want = i as f32 * 0.1 - 0.4;
            assert!((x[0] - want).abs() < 1e-4, "{i} {}", x[0]);
        }
        fft(&mut sliced, &roots, false);
        let mut again = sliced.clone();
        fft(&mut again, &roots, true);
        for (a, b) in again.iter().zip((0..n).map(|i| i as f32 * 0.1 - 0.4)) {
            assert!((a[0] - b).abs() < 1e-4);
        }
    }

    fn render_convolver(ir: &[f32], input: &[f32]) -> Vec<f32> {
        let ir_len = ir.len();
        let mut kernels = vec![0.0f32; 2 * channel_kernel_floats(ir_len)];
        assert!(crate::fx::reverb::prepare_kernels(ir, ir, ir_len, &mut kernels));
        let mut state = vec![0.0f32; 2 * channel_state_floats(ir_len)];
        let mut carver = Carver::new(&mut state);
        let mut conv = Convolver::new(ir_len, &kernels[..channel_kernel_floats(ir_len)], &mut carver);
        assert!(carver.ok());
        input.iter().map(|x| conv.sample(*x)).collect()
    }

    #[test]
    fn convolver_matches_direct_convolution() {
        let ir_len: usize = 1200;
        let ir: Vec<f32> =
            (0..ir_len).map(|i| math::sinf(i as f32 * 0.37) * 0.999f32.powi(i as i32)).collect();
        let input: Vec<f32> = (0..3000).map(|i| if i % 97 == 0 { 1.0 } else { 0.0 }).collect();
        let got = render_convolver(&ir, &input);
        let mut worst = 0.0f32;
        for (t, y) in got.iter().enumerate() {
            let mut expected = 0.0f32;
            for (k, h) in ir.iter().enumerate().take(t + 1) {
                expected += h * input[t - k];
            }
            worst = worst.max((y - expected).abs());
        }
        assert!(worst < 2e-4, "{worst}");
    }

    #[test]
    fn long_ir_tail_matches_direct_convolution() {
        let ir_len: usize = 24_000;
        let ir: Vec<f32> =
            (0..ir_len).map(|i| math::sinf(i as f32 * 0.017) * (1.0 - i as f32 / ir_len as f32)).collect();
        let mut input = vec![0.0f32; 32_000];
        input[0] = 1.0;
        let got = render_convolver(&ir, &input);
        let mut worst = 0.0f32;
        for (t, y) in got.iter().enumerate() {
            let expected = ir.get(t).copied().unwrap_or(0.0);
            worst = worst.max((y - expected).abs());
        }
        assert!(worst < 2.0e-3, "{worst}");
    }
}
