//! 网络源的内存缓存：按字节区间存，区间互不重叠，相邻的自动合并。
//! 定位会让下载从中间某处重新开始，所以缓存是稀疏的，不是一条从零开始的连续缓冲。

use std::collections::BTreeMap;

#[derive(Default)]
pub(crate) struct ByteCache {
    /// 区间起点 → 这一段的字节
    spans: BTreeMap<u64, Vec<u8>>,
}

impl ByteCache {
    /// 从 pos 开始能连续读到多少字节就拷多少进 buf，pos 不在缓存里返回 0
    pub(crate) fn read_at(&self, pos: u64, buf: &mut [u8]) -> usize {
        let Some((&start, bytes)) = self.spans.range(..=pos).next_back() else {
            return 0;
        };
        let offset = (pos - start) as usize;
        if offset >= bytes.len() {
            return 0;
        }
        let n = buf.len().min(bytes.len() - offset);
        buf[..n].copy_from_slice(&bytes[offset..offset + n]);
        n
    }

    pub(crate) fn contains(&self, pos: u64) -> bool {
        self.span_end_at(pos).is_some()
    }

    /// pos 所在缓存段的结尾（不含）
    fn span_end_at(&self, pos: u64) -> Option<u64> {
        let (&start, bytes) = self.spans.range(..=pos).next_back()?;
        let end = start + bytes.len() as u64;
        (pos < end).then_some(end)
    }

    /// [from, until) 里第一个没缓存的位置
    pub(crate) fn next_gap(&self, from: u64, until: u64) -> Option<u64> {
        let mut pos = from;
        while pos < until {
            match self.span_end_at(pos) {
                Some(end) => pos = end,
                None => return Some(pos),
            }
        }
        None
    }

    /// 写入 pos 起的一段，已经缓存过的部分跳过，与前后相邻的段合并。
    /// 返回（新增字节数，重复跳过字节数）
    pub(crate) fn insert(&mut self, pos: u64, data: &[u8]) -> (u64, u64) {
        let mut cursor = pos;
        let end = pos + data.len() as u64;
        let mut new_bytes = 0u64;
        while cursor < end {
            if let Some(span_end) = self.span_end_at(cursor) {
                cursor = span_end.min(end);
                continue;
            }
            // 从 cursor 到下一个已缓存段的起点（或数据结尾）这一截是新的
            let next_start = self.spans.range(cursor..).next().map(|(&s, _)| s).unwrap_or(u64::MAX);
            let piece_end = end.min(next_start);
            let piece = &data[(cursor - pos) as usize..(piece_end - pos) as usize];
            self.put(cursor, piece);
            new_bytes += piece.len() as u64;
            cursor = piece_end;
        }
        (new_bytes, data.len() as u64 - new_bytes)
    }

    fn put(&mut self, at: u64, piece: &[u8]) {
        // 接在前一段尾巴上就直接追加，否则另起一段
        let previous = self
            .spans
            .range(..at)
            .next_back()
            .filter(|(&start, bytes)| start + bytes.len() as u64 == at)
            .map(|(&start, _)| start);
        let start = match previous {
            Some(start) => {
                if let Some(bytes) = self.spans.get_mut(&start) {
                    bytes.extend_from_slice(piece);
                }
                start
            }
            None => {
                self.spans.insert(at, piece.to_vec());
                at
            }
        };
        // 后面紧挨着的段并进来
        let end = start + self.spans.get(&start).map_or(0, |b| b.len() as u64);
        if let Some(following) = self.spans.remove(&end) {
            if let Some(bytes) = self.spans.get_mut(&start) {
                bytes.extend_from_slice(&following);
            }
        }
    }

    /// 已缓存的区间 [起, 止)，给前端画缓冲条
    pub(crate) fn ranges(&self) -> Vec<(u64, u64)> {
        self.spans.iter().map(|(&s, b)| (s, s + b.len() as u64)).collect()
    }

    pub(crate) fn total_bytes(&self) -> u64 {
        self.spans.values().map(|b| b.len() as u64).sum()
    }

    /// 删掉 [start, end) 里的字节，返回实际删掉的字节数。跨段时切段：左边留头部、右边留尾部
    pub(crate) fn trim_range(&mut self, start: u64, end: u64) -> u64 {
        if start >= end {
            return 0;
        }
        let keys: Vec<u64> = self
            .spans
            .range(..end)
            .filter(|(&span_start, bytes)| span_start + bytes.len() as u64 > start)
            .map(|(&span_start, _)| span_start)
            .collect();
        let mut removed = 0u64;
        for key in keys {
            let Some(bytes) = self.spans.remove(&key) else { continue };
            let span_end = key + bytes.len() as u64;
            let cut_start = start.max(key);
            let cut_end = end.min(span_end);
            if cut_start >= cut_end {
                self.spans.insert(key, bytes);
                continue;
            }
            removed += cut_end - cut_start;
            if key < cut_start {
                self.spans.insert(key, bytes[..(cut_start - key) as usize].to_vec());
            }
            if cut_end < span_end {
                self.spans.insert(cut_end, bytes[(cut_end - key) as usize..].to_vec());
            }
        }
        removed
    }

    /// 按离 playhead 最远优先淘汰，跳过保护区，直到总字节不超过 target 或只剩受保护数据。
    /// 每轮从最远那一段的远端切掉还差的量（调用方用 target = cap - 4 MiB 保证一次至少腾出 4 MiB）
    pub(crate) fn evict_farthest(&mut self, playhead: u64, protected: &[(u64, u64)], target_bytes: u64) -> u64 {
        let mut removed_total = 0u64;
        loop {
            let total = self.total_bytes();
            if total <= target_bytes {
                break;
            }
            let need = total - target_bytes;
            let mut best: Option<(u64, u64, u64, u64, bool)> = None; // (far_distance, len, start, end, far_end_high)
            for (&span_start, bytes) in &self.spans {
                let span_end = span_start + bytes.len() as u64;
                for (a, b) in unprotected_parts(span_start, span_end, protected) {
                    let (distance, far_high) = if b <= playhead {
                        (playhead - a, false)
                    } else if a >= playhead {
                        (b - playhead, true)
                    } else {
                        (0, true)
                    };
                    let len = b - a;
                    let better = match best {
                        None => true,
                        Some((best_distance, best_len, _, _, _)) => {
                            distance > best_distance || (distance == best_distance && len > best_len)
                        }
                    };
                    if better {
                        best = Some((distance, len, a, b, far_high));
                    }
                }
            }
            let Some((_, len, a, b, far_high)) = best else { break };
            let removal = need.min(len);
            let (cut_start, cut_end) = if far_high { (b - removal, b) } else { (a, a + removal) };
            let removed = self.trim_range(cut_start, cut_end);
            removed_total += removed;
            if removed == 0 {
                break;
            }
        }
        removed_total
    }
}

/// 把区间 [start, end) 扣掉所有保护区交集，返回剩下的若干段
fn unprotected_parts(start: u64, end: u64, protected: &[(u64, u64)]) -> Vec<(u64, u64)> {
    let mut parts = vec![(start, end)];
    for &(pa, pb) in protected {
        if pb <= pa {
            continue;
        }
        let mut next = Vec::new();
        for (a, b) in parts {
            if pb <= a || pa >= b {
                next.push((a, b));
                continue;
            }
            if a < pa {
                next.push((a, pa.min(b)));
            }
            if pb < b {
                next.push((pb.max(a), b));
            }
        }
        parts = next;
    }
    parts.retain(|(a, b)| a < b);
    parts
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bytes(range: std::ops::Range<u64>) -> Vec<u8> {
        range.map(|i| (i % 251) as u8).collect()
    }

    #[test]
    fn sequential_inserts_merge_into_one_span() {
        let mut c = ByteCache::default();
        c.insert(0, &bytes(0..10));
        c.insert(10, &bytes(10..25));
        assert_eq!(c.ranges(), vec![(0, 25)]);
        let mut buf = [0u8; 30];
        assert_eq!(c.read_at(5, &mut buf), 20);
        assert_eq!(&buf[..20], &bytes(5..25)[..]);
    }

    #[test]
    fn gaps_and_overlaps_keep_spans_disjoint_and_data_correct() {
        let mut c = ByteCache::default();
        c.insert(100, &bytes(100..150));
        c.insert(0, &bytes(0..40));
        assert_eq!(c.ranges(), vec![(0, 40), (100, 150)]);
        assert_eq!(c.next_gap(0, 200), Some(40));
        assert_eq!(c.next_gap(100, 150), None);
        // 跨过已有段的一大块：只补空缺，并把三段连成一段
        c.insert(30, &bytes(30..160));
        assert_eq!(c.ranges(), vec![(0, 160)]);
        let mut buf = vec![0u8; 160];
        assert_eq!(c.read_at(0, &mut buf), 160);
        assert_eq!(buf, bytes(0..160));
        assert_eq!(c.total_bytes(), 160);
    }

    #[test]
    fn read_outside_cache_returns_zero() {
        let mut c = ByteCache::default();
        c.insert(10, &bytes(10..20));
        let mut buf = [0u8; 4];
        assert_eq!(c.read_at(0, &mut buf), 0);
        assert_eq!(c.read_at(20, &mut buf), 0);
        assert!(c.contains(19));
        assert!(!c.contains(20));
    }

    #[test]
    fn insert_that_fills_a_hole_exactly_merges_both_sides() {
        let mut c = ByteCache::default();
        c.insert(0, &bytes(0..10));
        c.insert(20, &bytes(20..30));
        c.insert(10, &bytes(10..20));
        assert_eq!(c.ranges(), vec![(0, 30)]);
    }

    #[test]
    fn insert_reports_new_and_duplicate_bytes() {
        let mut c = ByteCache::default();
        assert_eq!(c.insert(10, &bytes(10..30)), (20, 0));
        // 覆盖 20..30 已缓存、30..40 是新的：新 10、重复 10
        assert_eq!(c.insert(20, &bytes(20..40)), (10, 10));
        // 0..10 是新的、10..15 已缓存：新 10、重复 5
        assert_eq!(c.insert(0, &bytes(0..15)), (10, 5));
        assert_eq!(c.ranges(), vec![(0, 40)]);
    }

    #[test]
    fn trim_range_splits_span_and_preserves_data() {
        let mut c = ByteCache::default();
        c.insert(0, &bytes(0..100));
        assert_eq!(c.trim_range(20, 70), 50);
        assert_eq!(c.total_bytes(), 50);
        assert_eq!(c.ranges(), vec![(0, 20), (70, 100)]);
        assert!(!c.contains(20));
        assert!(!c.contains(69));
        assert!(c.contains(19));
        assert!(c.contains(70));
        let mut buf = vec![0u8; 30];
        assert_eq!(c.read_at(70, &mut buf), 30);
        assert_eq!(buf, bytes(70..100));
        assert_eq!(c.trim_range(0, 25), 20);
        assert_eq!(c.ranges(), vec![(70, 100)]);
    }

    #[test]
    fn evict_farthest_removes_far_data_and_respects_protected_ranges() {
        let mut c = ByteCache::default();
        c.insert(0, &bytes(0..100));
        c.insert(300, &bytes(300..400));
        c.insert(1_000, &bytes(1_000..1_100));
        // 保护头部 [0,50) 与尾部 [900,1100)：只允许淘汰 [50,100) 与 [300,400)
        let protected = [(0, 50), (900, 1_100)];
        let removed = c.evict_farthest(150, &protected, 200);
        assert_eq!(removed, 100);
        assert_eq!(c.total_bytes(), 200);
        assert!(c.contains(0) && c.contains(49), "头保护区不动");
        assert!(!c.contains(300) && !c.contains(399), "离播放头最远的 300..400 先被淘汰");
        assert!(c.contains(50) && c.contains(99), "较近的那段还留着");
        assert!(c.contains(1_000) && c.contains(1_099), "尾保护区不动");
    }

    #[test]
    fn evict_keeps_over_cap_when_everything_is_protected() {
        let mut c = ByteCache::default();
        c.insert(0, &bytes(0..100));
        c.insert(500, &bytes(500..600));
        let protected = [(0, 100), (500, 600)];
        assert_eq!(c.evict_farthest(50, &protected, 0), 0);
        assert_eq!(c.total_bytes(), 200);
        assert_eq!(c.ranges(), vec![(0, 100), (500, 600)]);
    }
}
