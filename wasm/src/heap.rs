//! Bump allocator over the module's linear memory.
//!
//! The generator's allocation pattern is "build everything, let JS copy the results out, start over", so
//! a bump pointer is all it needs: `free` only rewinds the most recent block, the most recent block grows
//! in place, and [`reset_to`] (called at the start of every build) reclaims everything at once. Memory
//! grows in 64 KiB pages and never shrinks (WebAssembly cannot give pages back).

use core::alloc::{GlobalAlloc, Layout};
use core::arch::wasm32;
use core::ptr;

extern "C" {
    /// First free byte after the data segment and the stack (defined by wasm-ld).
    static __heap_base: u8;
}

/// Current bump pointer (0 = not initialised yet, i.e. `__heap_base`).
static mut TOP: usize = 0;

#[inline]
pub fn heap_base() -> usize {
    ptr::addr_of!(__heap_base) as usize
}

#[inline]
fn top() -> usize {
    let t = unsafe { TOP };
    if t == 0 {
        heap_base()
    } else {
        t
    }
}

/// Bytes currently reserved above `__heap_base` (diagnostics).
pub fn used() -> usize {
    top() - heap_base()
}

/// Grows linear memory so that `[0, end)` is addressable.
fn ensure(end: usize) -> bool {
    let have = wasm32::memory_size(0) * 65536;
    if end <= have {
        return true;
    }
    let pages = (end - have).div_ceil(65536);
    wasm32::memory_grow(0, pages) != usize::MAX
}

pub fn alloc_bytes(size: usize, align: usize) -> *mut u8 {
    let align = if align == 0 { 1 } else { align };
    let start = match top().checked_add(align - 1) {
        Some(v) => v & !(align - 1),
        None => return ptr::null_mut(),
    };
    let end = match start.checked_add(size) {
        Some(e) => e,
        None => return ptr::null_mut(),
    };
    if !ensure(end) {
        return ptr::null_mut();
    }
    unsafe { TOP = end };
    start as *mut u8
}

/// Releases a block; only the most recent block actually returns its bytes.
pub fn free_bytes(p: *mut u8, size: usize) {
    if !p.is_null() && (p as usize).wrapping_add(size) == top() {
        unsafe { TOP = p as usize };
    }
}

/// Moves the bump pointer (everything above `addr` is considered free). Callers must make sure nothing
/// allocated above `addr` is used (or dropped) afterwards.
pub unsafe fn reset_to(addr: usize) {
    TOP = addr;
}

pub struct Bump;

unsafe impl GlobalAlloc for Bump {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        alloc_bytes(l.size(), l.align())
    }

    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        free_bytes(p, l.size())
    }

    unsafe fn realloc(&self, p: *mut u8, l: Layout, new_size: usize) -> *mut u8 {
        let old = l.size();
        if (p as usize).wrapping_add(old) == top() {
            // most recent block: grow / shrink in place
            return match (p as usize).checked_add(new_size) {
                Some(end) if ensure(end) => {
                    TOP = end;
                    p
                }
                _ => ptr::null_mut(),
            };
        }
        let q = alloc_bytes(new_size, l.align());
        if !q.is_null() {
            ptr::copy_nonoverlapping(p, q, if old < new_size { old } else { new_size });
        }
        q
    }
}
