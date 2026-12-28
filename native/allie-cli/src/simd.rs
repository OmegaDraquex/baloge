//! Eight FP32 numbers across AVX2/FMA (x86-64-v3), ARM64 NEON (aarch64), and portable fallback.

#![allow(clippy::missing_safety_doc)]

use std::ops::{Add, Div, Mul, Sub};

pub const VL: usize = 8;

/// FP32 of BF16 bits
#[inline(always)]
pub fn bf(v: u16) -> f32 {
    f32::from_bits((v as u32) << 16)
}

#[inline(always)]
pub fn sigmoid(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

// ============================================================================
// Backend 1: x86_64 AVX2 + FMA (upstream allie-fast)
// ============================================================================
#[cfg(all(target_arch = "x86_64", target_feature = "avx2", target_feature = "fma"))]
mod arch {
    use super::*;
    use std::arch::x86_64::*;

    #[derive(Clone, Copy)]
    pub struct V(pub __m256);

    impl Add for V {
        type Output = V;
        #[inline(always)]
        fn add(self, b: V) -> V {
            V(unsafe { _mm256_add_ps(self.0, b.0) })
        }
    }

    impl Sub for V {
        type Output = V;
        #[inline(always)]
        fn sub(self, b: V) -> V {
            V(unsafe { _mm256_sub_ps(self.0, b.0) })
        }
    }

    impl Mul for V {
        type Output = V;
        #[inline(always)]
        fn mul(self, b: V) -> V {
            V(unsafe { _mm256_mul_ps(self.0, b.0) })
        }
    }

    impl Div for V {
        type Output = V;
        #[inline(always)]
        fn div(self, b: V) -> V {
            V(unsafe { _mm256_div_ps(self.0, b.0) })
        }
    }

    impl V {
        #[inline(always)]
        pub fn zero() -> V {
            V(unsafe { _mm256_setzero_ps() })
        }

        #[inline(always)]
        pub fn set(a: f32) -> V {
            V(unsafe { _mm256_set1_ps(a) })
        }

        #[inline(always)]
        pub fn fma(self, a: V, b: V) -> V {
            V(unsafe { _mm256_fmadd_ps(self.0, a.0, b.0) })
        }

        #[inline(always)]
        pub unsafe fn st(self, p: *mut f32) {
            _mm256_storeu_ps(p, self.0)
        }

        #[inline(always)]
        pub unsafe fn st_bf16(self, p: *mut u16) {
            let u = _mm256_castps_si256(self.0);
            let odd = _mm256_and_si256(_mm256_srli_epi32::<16>(u), _mm256_set1_epi32(1));
            let r = _mm256_srli_epi32::<16>(_mm256_add_epi32(_mm256_add_epi32(u, odd), _mm256_set1_epi32(0x7fff)));
            let r = _mm256_permute4x64_epi64::<0b1000>(_mm256_packus_epi32(r, r));
            _mm_storeu_si128(p as *mut __m128i, _mm256_castsi256_si128(r))
        }

        #[inline(always)]
        pub fn sum(self) -> f32 {
            unsafe {
                let s = _mm_add_ps(_mm256_castps256_ps128(self.0), _mm256_extractf128_ps::<1>(self.0));
                let s = _mm_add_ps(s, _mm_movehl_ps(s, s));
                _mm_cvtss_f32(_mm_add_ss(s, _mm_movehdup_ps(s)))
            }
        }

        #[inline(always)]
        pub fn max(self) -> f32 {
            unsafe {
                let s = _mm_max_ps(_mm256_castps256_ps128(self.0), _mm256_extractf128_ps::<1>(self.0));
                let s = _mm_max_ps(s, _mm_movehl_ps(s, s));
                _mm_cvtss_f32(_mm_max_ss(s, _mm_movehdup_ps(s)))
            }
        }

        #[inline(always)]
        pub fn or(self, b: V) -> V {
            V(unsafe { _mm256_max_ps(self.0, b.0) })
        }

        #[inline(always)]
        pub fn exp(self) -> V {
            unsafe {
                let x = _mm256_min_ps(_mm256_max_ps(self.0, _mm256_set1_ps(-87.3)), _mm256_set1_ps(88.0));
                let n = _mm256_round_ps::<{ _MM_FROUND_TO_NEAREST_INT | _MM_FROUND_NO_EXC }>(
                    _mm256_mul_ps(x, _mm256_set1_ps(std::f32::consts::LOG2_E)),
                );
                let x = _mm256_fnmadd_ps(n, _mm256_set1_ps(0.693_359_4), x);
                let x = V(_mm256_fnmadd_ps(n, _mm256_set1_ps(-2.121_944_4e-4), x));
                let mut y = V::set(1.987_569_1e-4);
                for c in [1.398_199_9e-3, 8.333_452e-3, 4.166_579_6e-2, 1.666_666_5e-1, 0.5] {
                    y = y.fma(x, V::set(c));
                }
                y = y.fma(x * x, x + V::set(1.0));
                let p = _mm256_slli_epi32::<23>(_mm256_add_epi32(_mm256_cvtps_epi32(n), _mm256_set1_epi32(127)));
                y * V(_mm256_castsi256_ps(p))
            }
        }
    }

    #[inline(always)]
    pub unsafe fn ld_u16(p: *const u16) -> V {
        V(_mm256_castsi256_ps(_mm256_slli_epi32::<16>(_mm256_cvtepu16_epi32(
            _mm_loadu_si128(p as *const __m128i),
        ))))
    }

    #[inline(always)]
    pub unsafe fn ld_f32(p: *const f32) -> V {
        V(_mm256_loadu_ps(p))
    }

    pub unsafe fn fix_row(f: *const f32, n: usize, q: *mut i16) -> f32 {
        let (sign, mut top, mut sum) = (_mm256_set1_ps(-0.0), _mm256_setzero_ps(), V::zero());
        for i in (0..n).step_by(VL) {
            let a = _mm256_andnot_ps(sign, ld_f32(f.add(i)).0);
            top = _mm256_max_ps(top, a);
            sum = sum + V(a);
        }
        let by = (V(top).max() / 32767.0)
            .max(sum.sum() * (128.0 / 2147483648.0))
            .max(f32::MIN_POSITIVE);
        let r = V::set(by.recip());
        let whole = |i: usize| _mm256_cvtps_epi32((ld_f32(f.add(i)) * r).0);
        let pack = |a, b| _mm256_permute4x64_epi64::<0b11011000>(_mm256_packs_epi32(a, b));
        for i in (0..n / (2 * VL) * 2 * VL).step_by(2 * VL) {
            _mm256_storeu_si256(q.add(i) as *mut __m256i, pack(whole(i), whole(i + VL)));
        }
        if n % (2 * VL) != 0 {
            let a = whole(n - VL);
            _mm_storeu_si128(q.add(n - VL) as *mut __m128i, _mm256_castsi256_si128(pack(a, a)));
        }
        by
    }

    impl super::Weight for i8 {
        const N: usize = 16;
        type W = __m256i;
        type X = __m256i;
        type Acc = __m256i;
        #[inline(always)]
        unsafe fn zero() -> __m256i {
            _mm256_setzero_si256()
        }
        #[inline(always)]
        unsafe fn row(p: *const i8) -> __m256i {
            _mm256_cvtepi8_epi16(_mm_loadu_si128(p as *const __m128i))
        }
        #[inline(always)]
        unsafe fn x(x: &super::In, i: usize) -> __m256i {
            _mm256_loadu_si256(x.q.add(i) as *const __m256i)
        }
        #[inline(always)]
        unsafe fn row_end(p: *const i8) -> __m256i {
            _mm256_cvtepi8_epi16(_mm_loadl_epi64(p as *const __m128i))
        }
        #[inline(always)]
        unsafe fn x_end(x: &super::In, i: usize) -> __m256i {
            _mm256_zextsi128_si256(_mm_loadu_si128(x.q.add(i) as *const __m128i))
        }
        #[inline(always)]
        unsafe fn acc(w: __m256i, x: __m256i, a: __m256i) -> __m256i {
            _mm256_add_epi32(a, _mm256_madd_epi16(w, x))
        }
        #[inline(always)]
        unsafe fn sum(a: &[__m256i]) -> f32 {
            V(_mm256_cvtepi32_ps(
                a.iter().fold(Self::zero(), |a, b| _mm256_add_epi32(a, *b)),
            ))
            .sum()
        }
    }
}

// ============================================================================
// Backend 2: ARM64 NEON (aarch64-linux-android, Pixel 11 Pro / Tensor G6)
// ============================================================================
#[cfg(target_arch = "aarch64")]
mod arch {
    use super::*;
    use std::arch::aarch64::*;

    #[derive(Clone, Copy)]
    pub struct V(pub [float32x4_t; 2]);

    impl Add for V {
        type Output = V;
        #[inline(always)]
        fn add(self, b: V) -> V {
            unsafe { V([vaddq_f32(self.0[0], b.0[0]), vaddq_f32(self.0[1], b.0[1])]) }
        }
    }

    impl Sub for V {
        type Output = V;
        #[inline(always)]
        fn sub(self, b: V) -> V {
            unsafe { V([vsubq_f32(self.0[0], b.0[0]), vsubq_f32(self.0[1], b.0[1])]) }
        }
    }

    impl Mul for V {
        type Output = V;
        #[inline(always)]
        fn mul(self, b: V) -> V {
            unsafe { V([vmulq_f32(self.0[0], b.0[0]), vmulq_f32(self.0[1], b.0[1])]) }
        }
    }

    impl Div for V {
        type Output = V;
        #[inline(always)]
        fn div(self, b: V) -> V {
            unsafe { V([vdivq_f32(self.0[0], b.0[0]), vdivq_f32(self.0[1], b.0[1])]) }
        }
    }

    impl V {
        #[inline(always)]
        pub fn zero() -> V {
            unsafe {
                let z = vdupq_n_f32(0.0);
                V([z, z])
            }
        }

        #[inline(always)]
        pub fn set(a: f32) -> V {
            unsafe {
                let v = vdupq_n_f32(a);
                V([v, v])
            }
        }

        /// self * a + b
        #[inline(always)]
        pub fn fma(self, a: V, b: V) -> V {
            unsafe {
                V([
                    vfmaq_f32(b.0[0], self.0[0], a.0[0]),
                    vfmaq_f32(b.0[1], self.0[1], a.0[1]),
                ])
            }
        }

        #[inline(always)]
        pub unsafe fn st(self, p: *mut f32) {
            vst1q_f32(p, self.0[0]);
            vst1q_f32(p.add(4), self.0[1]);
        }

        #[inline(always)]
        pub unsafe fn st_bf16(self, p: *mut u16) {
            let one = vdupq_n_u32(1);
            let bias = vdupq_n_u32(0x7fff);
            let cvt = |v: float32x4_t| -> uint16x4_t {
                let u = vreinterpretq_u32_f32(v);
                let odd = vandq_u32(vshrq_n_u32::<16>(u), one);
                let r = vshrq_n_u32::<16>(vaddq_u32(vaddq_u32(u, odd), bias));
                vmovn_u32(r)
            };
            vst1q_u16(p, vcombine_u16(cvt(self.0[0]), cvt(self.0[1])));
        }

        #[inline(always)]
        pub fn sum(self) -> f32 {
            unsafe { vaddvq_f32(vaddq_f32(self.0[0], self.0[1])) }
        }

        #[inline(always)]
        pub fn max(self) -> f32 {
            unsafe { vmaxvq_f32(vmaxq_f32(self.0[0], self.0[1])) }
        }

        #[inline(always)]
        pub fn or(self, b: V) -> V {
            unsafe { V([vmaxq_f32(self.0[0], b.0[0]), vmaxq_f32(self.0[1], b.0[1])]) }
        }

        /// Cephes' expf, within 2 ulp.
        #[inline(always)]
        pub fn exp(self) -> V {
            unsafe {
                let lo = vdupq_n_f32(-87.3);
                let hi = vdupq_n_f32(88.0);
                let l2e = vdupq_n_f32(std::f32::consts::LOG2_E);
                let c1 = vdupq_n_f32(0.693_359_4);
                let c2 = vdupq_n_f32(-2.121_944_4e-4);
                let i127 = vdupq_n_s32(127);

                let x0 = vminq_f32(vmaxq_f32(self.0[0], lo), hi);
                let x1 = vminq_f32(vmaxq_f32(self.0[1], lo), hi);
                let n0 = vrndnq_f32(vmulq_f32(x0, l2e));
                let n1 = vrndnq_f32(vmulq_f32(x1, l2e));

                let r0 = vfmsq_f32(vfmsq_f32(x0, n0, c1), n0, c2);
                let r1 = vfmsq_f32(vfmsq_f32(x1, n1, c1), n1, c2);
                let x = V([r0, r1]);

                let mut y = V::set(1.987_569_1e-4);
                for c in [1.398_199_9e-3, 8.333_452e-3, 4.166_579_6e-2, 1.666_666_5e-1, 0.5] {
                    y = y.fma(x, V::set(c));
                }
                y = y.fma(x * x, x + V::set(1.0));
                let p0 = vreinterpretq_f32_s32(vshlq_n_s32::<23>(vaddq_s32(vcvtnq_s32_f32(n0), i127)));
                let p1 = vreinterpretq_f32_s32(vshlq_n_s32::<23>(vaddq_s32(vcvtnq_s32_f32(n1), i127)));
                y * V([p0, p1])
            }
        }
    }

    #[inline(always)]
    pub unsafe fn ld_u16(p: *const u16) -> V {
        let v = vld1q_u16(p);
        let lo = vshlq_n_u32::<16>(vmovl_u16(vget_low_u16(v)));
        let hi = vshlq_n_u32::<16>(vmovl_u16(vget_high_u16(v)));
        V([vreinterpretq_f32_u32(lo), vreinterpretq_f32_u32(hi)])
    }

    #[inline(always)]
    pub unsafe fn ld_f32(p: *const f32) -> V {
        V([vld1q_f32(p), vld1q_f32(p.add(4))])
    }

    pub unsafe fn fix_row(f: *const f32, n: usize, q: *mut i16) -> f32 {
        let mut top0 = vdupq_n_f32(0.0);
        let mut top1 = vdupq_n_f32(0.0);
        let mut sum0 = vdupq_n_f32(0.0);
        let mut sum1 = vdupq_n_f32(0.0);
        for i in (0..n).step_by(VL) {
            let v = ld_f32(f.add(i));
            let a0 = vabsq_f32(v.0[0]);
            let a1 = vabsq_f32(v.0[1]);
            top0 = vmaxq_f32(top0, a0);
            top1 = vmaxq_f32(top1, a1);
            sum0 = vaddq_f32(sum0, a0);
            sum1 = vaddq_f32(sum1, a1);
        }
        let top = V([top0, top1]).max();
        let sum = V([sum0, sum1]).sum();
        let by = (top / 32767.0)
            .max(sum * (128.0 / 2147483648.0))
            .max(f32::MIN_POSITIVE);
        let r = vdupq_n_f32(by.recip());
        for i in (0..n).step_by(VL) {
            let v = ld_f32(f.add(i));
            let i0 = vqmovn_s32(vcvtnq_s32_f32(vmulq_f32(v.0[0], r)));
            let i1 = vqmovn_s32(vcvtnq_s32_f32(vmulq_f32(v.0[1], r)));
            vst1q_s16(q.add(i), vcombine_s16(i0, i1));
        }
        by
    }

    impl super::Weight for i8 {
        const N: usize = 16;
        type W = [int16x8_t; 2];
        type X = [int16x8_t; 2];
        type Acc = [int32x4_t; 4];

        #[inline(always)]
        unsafe fn zero() -> Self::Acc {
            let z = vdupq_n_s32(0);
            [z, z, z, z]
        }

        #[inline(always)]
        unsafe fn row(p: *const i8) -> Self::W {
            let v = vld1q_s8(p);
            [vmovl_s8(vget_low_s8(v)), vmovl_s8(vget_high_s8(v))]
        }

        #[inline(always)]
        unsafe fn x(x: &super::In, i: usize) -> Self::X {
            [vld1q_s16(x.q.add(i)), vld1q_s16(x.q.add(i + 8))]
        }

        #[inline(always)]
        unsafe fn row_end(p: *const i8) -> Self::W {
            let v = vld1_s8(p);
            [vmovl_s8(v), vdupq_n_s16(0)]
        }

        #[inline(always)]
        unsafe fn x_end(x: &super::In, i: usize) -> Self::X {
            [vld1q_s16(x.q.add(i)), vdupq_n_s16(0)]
        }

        #[inline(always)]
        unsafe fn acc(w: Self::W, x: Self::X, a: Self::Acc) -> Self::Acc {
            [
                vmlal_s16(a[0], vget_low_s16(w[0]), vget_low_s16(x[0])),
                vmlal_high_s16(a[1], w[0], x[0]),
                vmlal_s16(a[2], vget_low_s16(w[1]), vget_low_s16(x[1])),
                vmlal_high_s16(a[3], w[1], x[1]),
            ]
        }

        #[inline(always)]
        unsafe fn sum(a: &[Self::Acc]) -> f32 {
            let mut s0 = vdupq_n_s32(0);
            let mut s1 = vdupq_n_s32(0);
            for acc in a {
                s0 = vaddq_s32(s0, vaddq_s32(acc[0], acc[1]));
                s1 = vaddq_s32(s1, vaddq_s32(acc[2], acc[3]));
            }
            V([vcvtq_f32_s32(s0), vcvtq_f32_s32(s1)]).sum()
        }
    }
}

// ============================================================================
// Backend 3: WebAssembly SIMD128 (iPhone/iPad Safari 16.4+, Chrome, Firefox)
// ============================================================================
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod arch {
    use super::*;
    use std::arch::wasm32::*;

    #[derive(Clone, Copy)]
    pub struct V(pub [v128; 2]);

    impl Add for V {
        type Output = V;
        #[inline(always)]
        fn add(self, b: V) -> V {
            V([f32x4_add(self.0[0], b.0[0]), f32x4_add(self.0[1], b.0[1])])
        }
    }

    impl Sub for V {
        type Output = V;
        #[inline(always)]
        fn sub(self, b: V) -> V {
            V([f32x4_sub(self.0[0], b.0[0]), f32x4_sub(self.0[1], b.0[1])])
        }
    }

    impl Mul for V {
        type Output = V;
        #[inline(always)]
        fn mul(self, b: V) -> V {
            V([f32x4_mul(self.0[0], b.0[0]), f32x4_mul(self.0[1], b.0[1])])
        }
    }

    impl Div for V {
        type Output = V;
        #[inline(always)]
        fn div(self, b: V) -> V {
            V([f32x4_div(self.0[0], b.0[0]), f32x4_div(self.0[1], b.0[1])])
        }
    }

    impl V {
        #[inline(always)]
        pub fn zero() -> V {
            let z = f32x4_splat(0.0);
            V([z, z])
        }

        #[inline(always)]
        pub fn set(a: f32) -> V {
            let v = f32x4_splat(a);
            V([v, v])
        }

        #[inline(always)]
        pub fn fma(self, a: V, b: V) -> V {
            V([
                f32x4_add(f32x4_mul(self.0[0], a.0[0]), b.0[0]),
                f32x4_add(f32x4_mul(self.0[1], a.0[1]), b.0[1]),
            ])
        }

        #[inline(always)]
        pub unsafe fn st(self, p: *mut f32) {
            v128_store(p as *mut v128, self.0[0]);
            v128_store(p.add(4) as *mut v128, self.0[1]);
        }

        #[inline(always)]
        pub unsafe fn st_bf16(self, p: *mut u16) {
            let one = u32x4_splat(1);
            let bias = u32x4_splat(0x7fff);
            let round = |v: v128| {
                let odd = v128_and(u32x4_shr(v, 16), one);
                u32x4_shr(u32x4_add(u32x4_add(v, odd), bias), 16)
            };
            let packed = u16x8_narrow_i32x4(round(self.0[0]), round(self.0[1]));
            v128_store(p as *mut v128, packed);
        }

        #[inline(always)]
        pub fn sum(self) -> f32 {
            let s = f32x4_add(self.0[0], self.0[1]);
            (f32x4_extract_lane::<0>(s) + f32x4_extract_lane::<2>(s))
                + (f32x4_extract_lane::<1>(s) + f32x4_extract_lane::<3>(s))
        }

        #[inline(always)]
        pub fn max(self) -> f32 {
            let s = f32x4_pmax(self.0[0], self.0[1]);
            f32x4_extract_lane::<0>(s)
                .max(f32x4_extract_lane::<1>(s))
                .max(f32x4_extract_lane::<2>(s))
                .max(f32x4_extract_lane::<3>(s))
        }

        #[inline(always)]
        pub fn or(self, b: V) -> V {
            V([f32x4_pmax(self.0[0], b.0[0]), f32x4_pmax(self.0[1], b.0[1])])
        }

        #[inline(always)]
        pub fn exp(self) -> V {
            let lo = f32x4_splat(-87.3);
            let hi = f32x4_splat(88.0);
            let l2e = f32x4_splat(std::f32::consts::LOG2_E);
            let c1 = f32x4_splat(0.693_359_4);
            let c2 = f32x4_splat(-2.121_944_4e-4);
            let i127 = i32x4_splat(127);

            let x0 = f32x4_pmin(f32x4_pmax(self.0[0], lo), hi);
            let x1 = f32x4_pmin(f32x4_pmax(self.0[1], lo), hi);
            let n0 = f32x4_nearest(f32x4_mul(x0, l2e));
            let n1 = f32x4_nearest(f32x4_mul(x1, l2e));

            let r0 = f32x4_sub(f32x4_sub(x0, f32x4_mul(n0, c1)), f32x4_mul(n0, c2));
            let r1 = f32x4_sub(f32x4_sub(x1, f32x4_mul(n1, c1)), f32x4_mul(n1, c2));
            let x = V([r0, r1]);

            let mut y = V::set(1.987_569_1e-4);
            for c in [1.398_199_9e-3, 8.333_452e-3, 4.166_579_6e-2, 1.666_666_5e-1, 0.5] {
                y = y.fma(x, V::set(c));
            }
            y = y.fma(x * x, x + V::set(1.0));
            let p0 = i32x4_shl(i32x4_add(i32x4_trunc_sat_f32x4(n0), i127), 23);
            let p1 = i32x4_shl(i32x4_add(i32x4_trunc_sat_f32x4(n1), i127), 23);
            y * V([p0, p1])
        }
    }

    #[inline(always)]
    pub unsafe fn ld_u16(p: *const u16) -> V {
        let v = v128_load(p as *const v128);
        V([
            u32x4_shl(u32x4_extend_low_u16x8(v), 16),
            u32x4_shl(u32x4_extend_high_u16x8(v), 16),
        ])
    }

    #[inline(always)]
    pub unsafe fn ld_f32(p: *const f32) -> V {
        V([v128_load(p as *const v128), v128_load(p.add(4) as *const v128)])
    }

    pub unsafe fn fix_row(f: *const f32, n: usize, q: *mut i16) -> f32 {
        let mut top0 = f32x4_splat(0.0);
        let mut top1 = f32x4_splat(0.0);
        let mut sum0 = f32x4_splat(0.0);
        let mut sum1 = f32x4_splat(0.0);
        for i in (0..n).step_by(VL) {
            let v = ld_f32(f.add(i));
            let a0 = f32x4_abs(v.0[0]);
            let a1 = f32x4_abs(v.0[1]);
            top0 = f32x4_pmax(top0, a0);
            top1 = f32x4_pmax(top1, a1);
            sum0 = f32x4_add(sum0, a0);
            sum1 = f32x4_add(sum1, a1);
        }
        let by = (V([top0, top1]).max() / 32767.0)
            .max(V([sum0, sum1]).sum() * (128.0 / 2147483648.0))
            .max(f32::MIN_POSITIVE);
        let r = f32x4_splat(by.recip());
        for i in (0..n).step_by(VL) {
            let v = ld_f32(f.add(i));
            let q0 = i32x4_trunc_sat_f32x4(f32x4_nearest(f32x4_mul(v.0[0], r)));
            let q1 = i32x4_trunc_sat_f32x4(f32x4_nearest(f32x4_mul(v.0[1], r)));
            v128_store(q.add(i) as *mut v128, i16x8_narrow_i32x4(q0, q1));
        }
        by
    }

    impl super::Weight for i8 {
        const N: usize = 16;
        type W = [v128; 2];
        type X = [v128; 2];
        type Acc = [v128; 2];

        #[inline(always)]
        unsafe fn zero() -> [v128; 2] {
            let z = i32x4_splat(0);
            [z, z]
        }

        #[inline(always)]
        unsafe fn row(p: *const i8) -> [v128; 2] {
            let v = v128_load(p as *const v128);
            [i16x8_extend_low_i8x16(v), i16x8_extend_high_i8x16(v)]
        }

        #[inline(always)]
        unsafe fn x(x: &super::In, i: usize) -> [v128; 2] {
            [
                v128_load(x.q.add(i) as *const v128),
                v128_load(x.q.add(i + 8) as *const v128),
            ]
        }

        #[inline(always)]
        unsafe fn row_end(p: *const i8) -> [v128; 2] {
            let v = v128_load64_zero(p as *const u64);
            [i16x8_extend_low_i8x16(v), i16x8_splat(0)]
        }

        #[inline(always)]
        unsafe fn x_end(x: &super::In, i: usize) -> [v128; 2] {
            [v128_load(x.q.add(i) as *const v128), i16x8_splat(0)]
        }

        #[inline(always)]
        unsafe fn acc(w: [v128; 2], x: [v128; 2], a: [v128; 2]) -> [v128; 2] {
            [
                i32x4_add(a[0], i32x4_dot_i16x8(w[0], x[0])),
                i32x4_add(a[1], i32x4_dot_i16x8(w[1], x[1])),
            ]
        }

        #[inline(always)]
        unsafe fn sum(a: &[[v128; 2]]) -> f32 {
            let mut s0 = i32x4_splat(0);
            let mut s1 = i32x4_splat(0);
            for acc in a {
                s0 = i32x4_add(s0, acc[0]);
                s1 = i32x4_add(s1, acc[1]);
            }
            V([f32x4_convert_i32x4(s0), f32x4_convert_i32x4(s1)]).sum()
        }
    }
}

// ============================================================================
// Backend 4: Portable scalar/auto-vectorized fallback (Android x86_64 emu, host)
// ============================================================================
#[cfg(not(any(
    target_arch = "aarch64",
    all(target_arch = "x86_64", target_feature = "avx2", target_feature = "fma"),
    all(target_arch = "wasm32", target_feature = "simd128")
)))]
mod arch {
    use super::*;

    #[derive(Clone, Copy)]
    pub struct V(pub [f32; 8]);

    impl Add for V {
        type Output = V;
        #[inline(always)]
        fn add(self, b: V) -> V {
            V(std::array::from_fn(|i| self.0[i] + b.0[i]))
        }
    }

    impl Sub for V {
        type Output = V;
        #[inline(always)]
        fn sub(self, b: V) -> V {
            V(std::array::from_fn(|i| self.0[i] - b.0[i]))
        }
    }

    impl Mul for V {
        type Output = V;
        #[inline(always)]
        fn mul(self, b: V) -> V {
            V(std::array::from_fn(|i| self.0[i] * b.0[i]))
        }
    }

    impl Div for V {
        type Output = V;
        #[inline(always)]
        fn div(self, b: V) -> V {
            V(std::array::from_fn(|i| self.0[i] / b.0[i]))
        }
    }

    impl V {
        #[inline(always)]
        pub fn zero() -> V {
            V([0.0; 8])
        }

        #[inline(always)]
        pub fn set(a: f32) -> V {
            V([a; 8])
        }

        #[inline(always)]
        pub fn fma(self, a: V, b: V) -> V {
            V(std::array::from_fn(|i| self.0[i].mul_add(a.0[i], b.0[i])))
        }

        #[inline(always)]
        pub unsafe fn st(self, p: *mut f32) {
            std::ptr::copy_nonoverlapping(self.0.as_ptr(), p, 8);
        }

        #[inline(always)]
        pub unsafe fn st_bf16(self, p: *mut u16) {
            for i in 0..8 {
                let u = self.0[i].to_bits();
                let odd = (u >> 16) & 1;
                let r = ((u.wrapping_add(odd).wrapping_add(0x7fff)) >> 16) as u16;
                *p.add(i) = r;
            }
        }

        #[inline(always)]
        pub fn sum(self) -> f32 {
            (self.0[0] + self.0[4])
                + (self.0[1] + self.0[5])
                + (self.0[2] + self.0[6])
                + (self.0[3] + self.0[7])
        }

        #[inline(always)]
        pub fn max(self) -> f32 {
            self.0.into_iter().fold(f32::NEG_INFINITY, f32::max)
        }

        #[inline(always)]
        pub fn or(self, b: V) -> V {
            V(std::array::from_fn(|i| self.0[i].max(b.0[i])))
        }

        #[inline(always)]
        pub fn exp(self) -> V {
            V(std::array::from_fn(|i| self.0[i].clamp(-87.3, 88.0).exp()))
        }
    }

    #[inline(always)]
    pub unsafe fn ld_u16(p: *const u16) -> V {
        V(std::array::from_fn(|i| bf(*p.add(i))))
    }

    #[inline(always)]
    pub unsafe fn ld_f32(p: *const f32) -> V {
        let mut out = [0.0f32; 8];
        std::ptr::copy_nonoverlapping(p, out.as_mut_ptr(), 8);
        V(out)
    }

    pub unsafe fn fix_row(f: *const f32, n: usize, q: *mut i16) -> f32 {
        let mut top = 0.0f32;
        let mut sum = 0.0f32;
        for i in 0..n {
            let a = (*f.add(i)).abs();
            if a > top {
                top = a;
            }
            sum += a;
        }
        let by = (top / 32767.0)
            .max(sum * (128.0 / 2147483648.0))
            .max(f32::MIN_POSITIVE);
        let r = by.recip();
        for i in 0..n {
            let v = ((*f.add(i)) * r).round_ties_even().clamp(-32768.0, 32767.0);
            *q.add(i) = v as i16;
        }
        by
    }

    impl super::Weight for i8 {
        const N: usize = 16;
        type W = [i16; 16];
        type X = [i16; 16];
        type Acc = [i32; 8];

        #[inline(always)]
        unsafe fn zero() -> [i32; 8] {
            [0; 8]
        }

        #[inline(always)]
        unsafe fn row(p: *const i8) -> [i16; 16] {
            std::array::from_fn(|i| *p.add(i) as i16)
        }

        #[inline(always)]
        unsafe fn x(x: &super::In, i: usize) -> [i16; 16] {
            let mut out = [0i16; 16];
            std::ptr::copy_nonoverlapping(x.q.add(i), out.as_mut_ptr(), 16);
            out
        }

        #[inline(always)]
        unsafe fn row_end(p: *const i8) -> [i16; 16] {
            std::array::from_fn(|i| if i < 8 { *p.add(i) as i16 } else { 0 })
        }

        #[inline(always)]
        unsafe fn x_end(x: &super::In, i: usize) -> [i16; 16] {
            std::array::from_fn(|k| if k < 8 { *x.q.add(i + k) } else { 0 })
        }

        #[inline(always)]
        unsafe fn acc(w: [i16; 16], x: [i16; 16], mut a: [i32; 8]) -> [i32; 8] {
            for k in 0..8 {
                a[k] = a[k]
                    .wrapping_add((w[2 * k] as i32) * (x[2 * k] as i32))
                    .wrapping_add((w[2 * k + 1] as i32) * (x[2 * k + 1] as i32));
            }
            a
        }

        #[inline(always)]
        unsafe fn sum(a: &[[i32; 8]]) -> f32 {
            let mut s = [0i32; 8];
            for acc in a {
                for k in 0..8 {
                    s[k] = s[k].wrapping_add(acc[k]);
                }
            }
            s.into_iter().map(|v| v as f32).sum()
        }
    }
}

pub use arch::V;

impl V {
    #[inline(always)]
    pub fn sigmoid(self) -> V {
        V::set(1.0) / (V::set(1.0) + (V::zero() - self).exp())
    }

    #[inline(always)]
    pub fn silu(self) -> V {
        self * self.sigmoid()
    }

    /// gelu, the tanh approximation: x (1 + tanh u) / 2 = x sigmoid(2 u)
    #[inline(always)]
    pub fn gelu(self) -> V {
        let c = V::set(2.0 * 0.797_884_6);
        let u = (self * self * self).fma(V::set(0.044_715), self);
        self * (c * u).sigmoid()
    }

    /// gelu: max(x, 0) - |x| erfc(|x| / sqrt 2) / 2, erfc within 1.5e-7 (Abramowitz and Stegun, 7.1.26)
    #[inline(always)]
    pub fn gelu_exact(self) -> V {
        let a = self.or(V::zero() - self);
        let t = V::set(1.0) / a.fma(V::set(0.327_591_1 * std::f32::consts::FRAC_1_SQRT_2), V::set(1.0));
        let mut y = V::set(1.061_405_4);
        for c in [-1.453_152, 1.421_413_7, -0.284_496_74, 0.254_829_6] {
            y = y.fma(t, V::set(c));
        }
        self.or(V::zero()) - a * y * t * (a * a * V::set(-0.5)).exp() * V::set(0.5)
    }
}

/// Numbers that are read as FP32.
pub trait Number: Copy + 'static {
    unsafe fn ld(p: *const Self) -> V;
}

impl Number for u16 {
    #[inline(always)]
    unsafe fn ld(p: *const u16) -> V {
        arch::ld_u16(p)
    }
}

impl Number for f32 {
    #[inline(always)]
    unsafe fn ld(p: *const f32) -> V {
        arch::ld_f32(p)
    }
}

/// A token's numbers as a matrix takes them: FP32, and for int8 rows integers of 16 bits times `by`, of each half of the stream.
#[derive(Clone, Copy)]
pub struct In {
    pub f: *const f32,
    pub q: *const i16,
    pub by: [f32; 2],
}

impl In {
    pub fn new(f: *const f32) -> In {
        In { f, q: std::ptr::null(), by: [1.0; 2] }
    }

    /// With the integers, made in q, of two halves of n numbers: as large as fit, and so that no row's sum of int8 products overflows 32 bits.
    pub unsafe fn fixed(f: *const f32, n: usize, q: *mut i16) -> In {
        In {
            f,
            q,
            by: [0, n].map(|o| arch::fix_row(f.add(o), n, q.add(o))),
        }
    }
}

/// What a matrix's rows are made of, N of them to a register, and how sums of their products with a token's numbers are made.
pub trait Weight: Copy + 'static {
    const N: usize;
    type W: Copy;
    type X: Copy;
    type Acc: Copy;
    unsafe fn zero() -> Self::Acc;
    unsafe fn row(p: *const Self) -> Self::W;
    unsafe fn x(x: &In, i: usize) -> Self::X;
    unsafe fn row_end(p: *const Self) -> Self::W {
        Self::row(p)
    }
    unsafe fn x_end(x: &In, i: usize) -> Self::X {
        Self::x(x, i)
    }
    unsafe fn acc(w: Self::W, x: Self::X, a: Self::Acc) -> Self::Acc;
    unsafe fn sum(a: &[Self::Acc]) -> f32;
}

impl<T: Number> Weight for T {
    const N: usize = VL;
    type W = V;
    type X = V;
    type Acc = V;
    #[inline(always)]
    unsafe fn zero() -> V {
        V::zero()
    }
    #[inline(always)]
    unsafe fn row(p: *const T) -> V {
        T::ld(p)
    }
    #[inline(always)]
    unsafe fn x(x: &In, i: usize) -> V {
        f32::ld(x.f.add(i))
    }
    #[inline(always)]
    unsafe fn acc(w: V, x: V, a: V) -> V {
        w.fma(x, a)
    }
    #[inline(always)]
    unsafe fn sum(a: &[V]) -> f32 {
        a.iter().fold(V::zero(), |a, b| a + *b).sum()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn map(f: impl Fn(V) -> V, x: [f32; 8]) -> [f32; 8] {
        let mut y = [0.0; 8];
        unsafe { f(f32::ld(x.as_ptr())).st(y.as_mut_ptr()) };
        y
    }

    #[test]
    fn functions() {
        for i in -2000..2000 {
            let x: [f32; 8] = std::array::from_fn(|j| i as f32 * 0.043 + j as f32 * 0.003);
            let off = |got: [f32; 8], want: &dyn Fn(f64) -> f64, by: f64| {
                for (x, y) in x.iter().zip(got) {
                    let w = want(*x as f64);
                    assert!((y as f64 - w).abs() <= by * w.abs() + 1e-30, "{x}: {y} and {w}");
                }
            };
            off(map(V::exp, x), &|x| x.exp(), 3e-7);
            off(map(V::sigmoid, x), &|x| 1.0 / (1.0 + (-x).exp()), 5e-7);
            off(map(V::silu, x), &|x| x / (1.0 + (-x).exp()), 5e-7);
            let g = |x: f64| {
                x / (1.0 + (-2.0 * (2.0 / std::f64::consts::PI).sqrt() * (x + 0.044715 * x * x * x)).exp())
            };
            if x[0] > -5.0 {
                off(map(V::gelu, x), &g, 1e-5);
            }
        }
        let x = [-3.0, -1.0, -0.1, 0.0, 0.2, 1.0, 2.5, 6.0];
        let want = [-0.004_049_694, -0.158_655_25, -0.046_017_216, 0.0, 0.115_851_94, 0.841_344_75, 2.484_475_8, 6.0];
        map(V::gelu_exact, x)
            .iter()
            .zip(want)
            .for_each(|(a, b)| assert!((a - b).abs() < 5e-7, "{a} and {b}"));
    }

    #[test]
    fn bf16() {
        let x = [1.0, 1.0 + 2.0f32.powi(-8), 1.0 + 3.0 * 2.0f32.powi(-8), -0.3, 1e-20, 0.0, -7.77, 3e9];
        let mut y = [0u16; 8];
        unsafe { f32::ld(x.as_ptr()).st_bf16(y.as_mut_ptr()) };
        assert_eq!((bf(y[1]), bf(y[2])), (1.0, 1.0 + 2.0f32.powi(-6)));
        for (a, b) in x.iter().zip(y) {
            assert!((a - bf(b)).abs() <= a.abs() / 256.0);
        }
        assert_eq!(map(|_| unsafe { u16::ld(y.as_ptr()) }, x), y.map(bf));
        assert_eq!(V::set(2.0).sum(), 16.0);
        assert_eq!(unsafe { f32::ld(x.as_ptr()) }.max(), 3e9);
    }

    #[test]
    fn i8_dot_exact() {
        let n = 40usize; // 2*16 + 8 tail
        let w: Vec<i8> = (0..n).map(|i| ((i as i32 * 7 - 20) % 127) as i8).collect();
        let f: Vec<f32> = (0..2 * n).map(|i| (i as f32) * 0.13 - 2.7).collect();
        let mut q = vec![0i16; 2 * n];
        unsafe {
            let inp = In::fixed(f.as_ptr(), n, q.as_mut_ptr());
            let got = crate::kernels::dot(w.as_ptr(), &inp, 0, n) * inp.by[0];
            let want_exact_q: f32 = (0..n).map(|i| (w[i] as i32 * q[i] as i32) as f32).sum::<f32>() * inp.by[0];
            let want_f32: f32 = (0..n).map(|i| w[i] as f32 * f[i]).sum();
            assert!((got - want_exact_q).abs() < 1e-3, "got={got}, want_exact_q={want_exact_q}");
            assert!((got - want_f32).abs() < 0.05, "got={got}, want_f32={want_f32}");
        }
    }
}
