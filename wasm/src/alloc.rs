//! The model's allocator. The model makes and drops small lists all the
//! time: a list of free blocks for each small size hands one out in a few
//! instructions, where the standard allocator searches and joins blocks.
//! Larger blocks go to the standard one. A small block freed waits for the
//! next of its size: it is never joined to its neighbours or given back.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use std::ptr::null_mut;

/// Sizes go up in steps of this, which is also every block's alignment.
const STEP: usize = 16;
/// The largest block kept here: a list for larger ones too would hold back
/// memory that others need, for little time.
const LARGEST: usize = 128;
/// What is taken from the standard allocator at a time, to cut blocks from.
const CHUNK: usize = 64 * 1024;

pub struct SmallBlocks {
    /// By size in steps: the last block freed. Each free block starts with
    /// the address of the next.
    free: [Cell<*mut u8>; LARGEST / STEP + 1],
    /// What is left of the last chunk.
    rest: Cell<*mut u8>,
    left: Cell<usize>,
}

#[cfg(target_feature = "atomics")]
compile_error!("SmallBlocks serves one thread");
// SAFETY: the module is built without threads (above), so nothing shares it.
unsafe impl Sync for SmallBlocks {}

impl SmallBlocks {
    pub const fn new() -> SmallBlocks {
        SmallBlocks {
            free: [const { Cell::new(null_mut()) }; LARGEST / STEP + 1],
            rest: Cell::new(null_mut()),
            left: Cell::new(0),
        }
    }

    /// The size in steps, or None for a block of the standard allocator's.
    #[inline(always)]
    fn steps(size: usize, align: usize) -> Option<usize> {
        (size <= LARGEST && align <= STEP).then(|| size.div_ceil(STEP))
    }

    /// A new block of `size` bytes, a multiple of `STEP` up to `LARGEST`, or
    /// null with no memory left. The end of the chunk before is lost.
    fn cut(&self, size: usize) -> *mut u8 {
        if self.left.get() < size {
            // SAFETY: the layout's size isn't 0 and its alignment is a power of 2.
            let chunk = unsafe { System.alloc(Layout::from_size_align_unchecked(CHUNK, STEP)) };
            if chunk.is_null() {
                return chunk;
            }
            self.rest.set(chunk);
            self.left.set(CHUNK);
        }
        let block = self.rest.get();
        // SAFETY: `size` bytes of the chunk are left from `block` on.
        self.rest.set(unsafe { block.add(size) });
        self.left.set(self.left.get() - size);
        block
    }
}

// SAFETY: a block handed out is the caller's alone until they give it back:
// it is taken off its list, or cut from what no block has been cut from. It
// is as large as its size rounded up, and on a multiple of `STEP`, as chunks
// and sizes are. A layout names the same list when the block comes back.
unsafe impl GlobalAlloc for SmallBlocks {
    // Not inlined: a copy in every list's code makes the module a sixth larger.
    #[inline(never)]
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let Some(n) = Self::steps(layout.size(), layout.align()) else {
            // SAFETY: the caller's layout, passed on.
            return unsafe { System.alloc(layout) };
        };
        let block = self.free[n].get();
        if block.is_null() {
            return self.cut(n * STEP);
        }
        // SAFETY: a free block starts with the next one's address (`dealloc`).
        self.free[n].set(unsafe { block.cast::<*mut u8>().read() });
        block
    }

    #[inline(never)]
    unsafe fn dealloc(&self, block: *mut u8, layout: Layout) {
        let Some(n) = Self::steps(layout.size(), layout.align()) else {
            // SAFETY: a block of this layout came from `System` (`alloc`).
            return unsafe { System.dealloc(block, layout) };
        };
        // SAFETY: the block is the caller's no longer, holds at least `STEP`
        // bytes and is aligned to `STEP`: room for an address.
        unsafe { block.cast::<*mut u8>().write(self.free[n].get()) };
        self.free[n].set(block);
    }

    #[inline(never)]
    unsafe fn realloc(&self, block: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        match (Self::steps(layout.size(), layout.align()), Self::steps(size, layout.align())) {
            // SAFETY: both sizes are `System`'s, so the block is too.
            (None, None) => unsafe { System.realloc(block, layout, size) },
            (from, to) if from == to => block,
            _ => {
                // SAFETY: the caller answers for `size` with this alignment.
                let next =
                    unsafe { self.alloc(Layout::from_size_align_unchecked(size, layout.align())) };
                if !next.is_null() {
                    // SAFETY: two blocks, each at least as long as the copy;
                    // the old one is given back once.
                    unsafe {
                        block.copy_to_nonoverlapping(next, layout.size().min(size));
                        self.dealloc(block, layout);
                    }
                }
                next
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn layout(size: usize, align: usize) -> Layout {
        Layout::from_size_align(size, align).unwrap()
    }

    /// Blocks in use, each filled with its own byte.
    struct Held<'a> {
        from: &'a SmallBlocks,
        blocks: Vec<(*mut u8, Layout, u8)>,
        made: u8,
    }
    impl Held<'_> {
        fn fill(&mut self, block: *mut u8, layout: Layout) {
            assert!(!block.is_null() && block.addr().is_multiple_of(layout.align()));
            self.made = self.made.wrapping_add(1);
            unsafe { block.write_bytes(self.made, layout.size()) };
            self.blocks.push((block, layout, self.made));
        }
        fn take(&mut self, size: usize, align: usize) {
            let l = layout(size, align);
            let block = unsafe { self.from.alloc(l) };
            self.fill(block, l);
        }
        /// The block `i`, its bytes as they were written.
        fn whole(&mut self, i: usize) -> (*mut u8, Layout, u8) {
            let (block, l, byte) = self.blocks.swap_remove(i);
            let bytes = unsafe { std::slice::from_raw_parts(block, l.size()) };
            assert!(bytes.iter().all(|&b| b == byte), "a block of {} was written over", l.size());
            (block, l, byte)
        }
        fn free(&mut self, i: usize) {
            let (block, l, _) = self.whole(i);
            unsafe { self.from.dealloc(block, l) };
        }
        fn resize(&mut self, i: usize, size: usize) {
            let (block, l, byte) = self.whole(i);
            let next = unsafe { self.from.realloc(block, l, size) };
            let kept = unsafe { std::slice::from_raw_parts(next, l.size().min(size)) };
            assert!(kept.iter().all(|&b| b == byte), "{} to {size} lost its bytes", l.size());
            self.fill(next, layout(size, l.align()));
        }
        fn free_all(&mut self) {
            while !self.blocks.is_empty() {
                self.free(self.blocks.len() - 1);
            }
        }
    }

    #[test]
    fn blocks_of_every_size_and_alignment_are_apart() {
        let from = SmallBlocks::new();
        let mut held = Held { from: &from, blocks: Vec::new(), made: 0 };
        for size in 1..=LARGEST + 40 {
            for align in [1, 2, 4, 8, 16, 32, 128] {
                held.take(size, align);
            }
        }
        held.free_all();
    }

    #[test]
    fn a_freed_block_serves_the_next_of_its_size() {
        let from = SmallBlocks::new();
        unsafe {
            let (a, b) = (from.alloc(layout(40, 8)), from.alloc(layout(40, 8)));
            from.dealloc(a, layout(40, 8));
            from.dealloc(b, layout(40, 8));
            let other = from.alloc(layout(49, 8));
            assert!(other != a && other != b, "49 bytes don't fit where 40 were");
            // The last one freed first; 33 to 48 bytes are one size.
            assert_eq!(from.alloc(layout(48, 8)), b);
            assert_eq!(from.alloc(layout(33, 1)), a);
            for (block, size) in [(b, 48), (a, 33), (other, 49)] {
                from.dealloc(block, layout(size, 8));
            }
        }
    }

    #[test]
    fn a_block_keeps_its_bytes_as_its_size_changes() {
        let from = SmallBlocks::new();
        let mut held = Held { from: &from, blocks: Vec::new(), made: 0 };
        // On both sides of a step and of the largest.
        let sizes = [1, 15, 16, 17, 32, 33, 127, 128, 129, 300, 5000];
        for was in sizes {
            for size in sizes {
                held.take(was, 8);
                held.resize(held.blocks.len() - 1, size);
            }
        }
        held.free_all();
        unsafe {
            let block = from.alloc(layout(17, 8));
            assert_eq!(from.realloc(block, layout(17, 8), 32), block, "it has the room already");
            from.dealloc(block, layout(32, 8));
        }
    }

    #[test]
    fn no_block_is_written_over_in_a_long_mix() {
        let from = SmallBlocks::new();
        let mut held = Held { from: &from, blocks: Vec::new(), made: 0 };
        let mut seed = 1u32;
        let mut next = |below: usize| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (seed >> 8) as usize % below
        };
        for _ in 0..if cfg!(miri) { 2_000 } else { 100_000 } {
            let most = if next(8) == 0 { 2_000 } else { LARGEST };
            let (size, n) = (1 + next(most), held.blocks.len());
            match next(5) {
                0 | 1 if n > 0 => held.free(next(n)),
                2 if n > 0 => held.resize(next(n), size),
                _ => held.take(size, 1 << next(5)),
            }
        }
        held.free_all();
    }
}
