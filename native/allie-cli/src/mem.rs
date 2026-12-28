//! Memory backing: anonymous mmap on Unix/Android, read-only file-backed mmap for weights, Vec fallback on Windows host tests.

#![allow(clippy::missing_safety_doc)]

use std::marker::PhantomData;

#[cfg(unix)]
pub struct Mem<T> {
    p: *mut T,
    n: usize,
    _t: PhantomData<T>,
}

#[cfg(not(unix))]
pub struct Mem<T> {
    buf: Vec<T>,
    _t: PhantomData<T>,
}

unsafe impl<T> Send for Mem<T> {}
unsafe impl<T> Sync for Mem<T> {}

#[cfg(unix)]
impl<T: Copy> Mem<T> {
    pub fn new(n: usize, huge: bool) -> Mem<T> {
        if n == 0 {
            return Mem { p: std::ptr::null_mut(), n, _t: PhantomData };
        }
        unsafe {
            let bytes = n * size_of::<T>();
            let p = libc::mmap(
                std::ptr::null_mut(),
                bytes,
                libc::PROT_READ | libc::PROT_WRITE,
                libc::MAP_PRIVATE | libc::MAP_ANONYMOUS | libc::MAP_NORESERVE,
                -1,
                0,
            );
            assert!(p != libc::MAP_FAILED, "no memory: {bytes} bytes");
            #[cfg(any(target_os = "linux", target_os = "android"))]
            libc::madvise(p, bytes, if huge { libc::MADV_HUGEPAGE } else { libc::MADV_NOHUGEPAGE });
            let _ = huge;
            Mem { p: p as *mut T, n, _t: PhantomData }
        }
    }

    pub fn grow(&mut self, n: usize) {
        if n > self.n {
            *self = Mem::new(n.max(2 * self.n), n * size_of::<T>() > 1 << 22);
        }
    }

    #[inline(always)]
    pub fn at(&self, i: usize) -> *mut T {
        debug_assert!(i <= self.n);
        unsafe { self.p.add(i) }
    }
}

#[cfg(not(unix))]
impl<T: Copy + Default> Mem<T> {
    pub fn new(n: usize, _huge: bool) -> Mem<T> {
        Mem { buf: vec![T::default(); n], _t: PhantomData }
    }

    pub fn grow(&mut self, n: usize) {
        if n > self.buf.len() {
            let cap = n.max(2 * self.buf.len());
            self.buf = vec![T::default(); cap];
        }
    }

    #[inline(always)]
    pub fn at(&self, i: usize) -> *mut T {
        debug_assert!(i <= self.buf.len());
        unsafe { (self.buf.as_ptr() as *mut T).add(i) }
    }
}

#[cfg(unix)]
impl<T: Copy> Default for Mem<T> {
    fn default() -> Mem<T> {
        Mem::new(0, false)
    }
}

#[cfg(not(unix))]
impl<T: Copy + Default> Default for Mem<T> {
    fn default() -> Mem<T> {
        Mem::new(0, false)
    }
}

#[cfg(unix)]
impl<T> Drop for Mem<T> {
    fn drop(&mut self) {
        if self.n > 0 {
            unsafe { libc::munmap(self.p as *mut libc::c_void, self.n * size_of::<T>()) };
        }
    }
}

/// Read-only backing for safetensors weight files: zero-copy file mmap on Unix/Android, fallback buffer otherwise.
pub enum WeightBacking {
    #[cfg(unix)]
    FileMmap {
        base: *mut libc::c_void,
        len: usize,
        data_offset: usize,
    },
    Owned(Mem<u8>),
}

unsafe impl Send for WeightBacking {}
unsafe impl Sync for WeightBacking {}

impl WeightBacking {
    #[cfg(unix)]
    pub fn from_file_mmap(file: &std::fs::File, file_len: usize, data_offset: usize) -> Result<Self, String> {
        use std::os::unix::io::AsRawFd;
        unsafe {
            let base = libc::mmap(
                std::ptr::null_mut(),
                file_len,
                libc::PROT_READ,
                libc::MAP_PRIVATE,
                file.as_raw_fd(),
                0,
            );
            if base == libc::MAP_FAILED {
                return Err(format!("mmap failed for {file_len} bytes"));
            }
            #[cfg(any(target_os = "linux", target_os = "android"))]
            libc::madvise(base, file_len, libc::MADV_RANDOM);
            Ok(WeightBacking::FileMmap { base, len: file_len, data_offset })
        }
    }

    #[inline(always)]
    pub fn at(&self, offset: usize) -> *const u8 {
        match self {
            #[cfg(unix)]
            WeightBacking::FileMmap { base, data_offset, .. } => unsafe {
                (*base as *const u8).add(*data_offset + offset)
            },
            WeightBacking::Owned(mem) => mem.at(offset) as *const u8,
        }
    }
}

impl Drop for WeightBacking {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let WeightBacking::FileMmap { base, len, .. } = self {
            if *len > 0 && !base.is_null() {
                unsafe { libc::munmap(*base, *len) };
            }
        }
    }
}
